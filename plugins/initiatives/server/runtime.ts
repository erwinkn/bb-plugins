import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { syncQuestionTools } from "./question-tools";
import { Lifecycle, input } from "./lifecycle";
import { GithubPrs } from "./prs";
import { runningBgjobs } from "./bgjobs";
import { classifyReviewerFailure, modelFamily, outageResetAt, runtimeFallbackTarget, type FailureHint } from "./reviewer";
import { failureText, workerHealth } from "./worker-health";
type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
export function holdWake(initiator: string, member: boolean, job: boolean) {
  return initiator === "system" && member && job
    ? { action: "wait" as const, reason: "Background job running", sendAt: Date.now() + 60_000 }
    : { action: "proceed" as const };
}
export function runtime(
  bb: BbPluginApi,
  life: Lifecycle,
  prs: GithubPrs,
  changed: () => void,
  scanJobs = runningBgjobs,
  graceMs?: number,
) {
  const threads = bb.sdk.threads,
    childPages = new Map<
      string,
      {
        rows: { id: string; title: string; status: string }[];
        next: number | null;
        at: number;
        loading: boolean;
        error?: string;
      }
    >();
  let jobs: ReadonlyMap<string, number> = new Map(),
    stopped = false,
    sweeping = false;
  const publishRoles = syncQuestionTools(life);
  const attempts = new Set<string>(),
    outages = life.outages;
  const claimed = new Set<string>();
  let scan: ReturnType<typeof runningBgjobs> | undefined;
  const activeJobs = () =>
    (scan ??= scanJobs().finally(() => {
      scan = undefined;
    }));
  const warn = (e: unknown) => bb.log.warn(String(e));
  const health = workerHealth({ threads, life, jobs: activeJobs, warn, graceMs });
  const childPage = (id: string, parent: string, offset: number) => {
    // Any thread the Threads tab lists: the coordinator, a worker in any state, a discussion, a nested child.
    const owned = life.store
      .statement(`select 1 from projects where id=$id and coordinator_thread_id=$t
        union all select 1 from workers where project_id=$id and thread_id=$t
        union all select 1 from project_threads where project_id=$id and thread_id=$t and state!='failed'
        union all select 1 from project_nested_threads where project_id=$id and thread_id=$t limit 1`)
      .get({ id, t: parent });
    if (!owned) throw Error("Thread outside Initiative");
    const key = parent + "/" + offset;
    let page = childPages.get(key);
    if (!page) {
      page = { rows: [], next: null, at: 0, loading: false };
      childPages.set(key, page);
    }
    if (!page.loading && Date.now() - page.at > 60000) {
      page.loading = true;
      const entry = page;
      void threads
        .list({ parentThreadId: parent, limit: 51, offset })
        .then((rows) => {
          if (stopped) return;
          entry.rows = rows
            .slice(0, 50)
            .map((t) => ({ id: t.id, title: t.title ?? t.titleFallback ?? t.id, status: t.status }));
          entry.next = rows.length > 50 ? offset + 50 : null;
          entry.error = undefined;
        })
        .catch((e) => {
          entry.error = String(e);
        })
        .finally(() => {
          entry.at = Date.now();
          entry.loading = false;
          if (!stopped) changed();
        });
    }
    return page;
  };
  async function fallback(t: Thread, h: FailureHint) {
    if (!t.parentThreadId || t.archivedAt != null || attempts.has(t.id) || claimed.has(t.id)) return;
    const owner = life.member(t.parentThreadId);
    if (!owner?.worker) return;
    await life.defaults.ready;
    const profiles = life.defaults.profiles(life.reads.project(owner.projectId).policy);
    const worker = life.workerModel(t.parentThreadId) ?? profiles.implementation, family = modelFamily(worker.providerId, worker.model);
    const cfg = profiles.reviewer;
    const ok = family === "gemini" || family === "codex"
      ? t.providerId === "acp-fx" || t.providerId === "acp-antigravity"
      : t.providerId === cfg.providerId || (cfg.providerId === "acp-fx" && t.providerId === "acp-antigravity");
    if (!ok || attempts.has(t.id) || claimed.has(t.id)) return;
    attempts.add(t.id);
    try {
      const current = await threads.defaultExecutionOptions({ threadId: t.id });
      const secondary = current && runtimeFallbackTarget(worker, { providerId: t.providerId, model: current.model }, profiles, life.fxAvailable, life.isOut);
      const envHost = secondary?.providerId === "acp-fx" && t.environmentId
        ? await life.sdk.environments?.get?.({ environmentId: t.environmentId }).then((e) => e.hostId).catch(() => undefined)
        : undefined;
      if (!current || !secondary || (secondary.providerId === "acp-fx" && !life.isHostLocal(envHost))) return;
      const key = t.providerId + "/" + current.model;
      if (h.error !== undefined || h.errorInfo || h.rateLimitBlocked) {
        const [request] = await threads.events.list({
          threadId: t.id,
          types: ["client/turn/requested"],
          order: "desc",
          limit: "1",
        });
        const events = await threads.events.list({
          threadId: t.id,
          types: ["provider/error"],
          order: "desc",
          limit: "10",
        });
        const event = events.find(
          (e) => !(e.data as { willRetry?: boolean }).willRetry && (!request || e.seq > request.seq),
        );
        const data = event?.data as
          | { detail?: string; message?: string; errorInfo?: FailureHint["errorInfo"] }
          | undefined;
        h = { ...h, error: data?.detail ?? data?.message ?? h.error, errorInfo: data?.errorInfo ?? h.errorInfo };
      }
      const why = classifyReviewerFailure(h.errorInfo ?? null, h.error ?? null, h.rateLimitBlocked);
      if (t.providerId === "acp-fx" && h.fromTurnFailed && life.fxPoolReady() && why && why.reason !== "unavailable") return;
      if (!why && (outages.get(key) ?? 0) <= Date.now()) return;
      const completed = async () =>
        (
          await threads.events.list({ threadId: t.id, types: ["turn/completed"], order: "desc", limit: "100" })
        ).some((row) => (row.data as { status?: string }).status === "completed");
      if (await completed()) return;
      const [first] = await threads.events.list({
        threadId: t.id,
        types: ["client/turn/requested"],
        order: "asc",
        limit: "1",
      });
      const prompt = (first?.data as { input?: Parameters<typeof threads.send>[0]["input"] })?.input;
      if (!prompt?.length) return;
      const until = why ? outageResetAt(h.error ?? null, h.resetsAtMs) : outages.get(key)!;
      if (t.providerId !== "acp-fx" || !life.fxPoolReady() || why?.reason === "unavailable") {
        outages.set(key, until);
        if (t.providerId === "acp-fx" && why?.reason === "unavailable") life.markModelUnavailable(key);
      }
      claimed.add(t.id);
      await threads.stop({ threadId: t.id });
      if (await completed()) return;
      await threads.archive({ threadId: t.id });
      const replacement = await threads.spawn({
        projectId: t.projectId,
        environment: t.environmentId
          ? { type: "reuse", environmentId: t.environmentId }
          : { type: "project-default" },
        parentThreadId: t.parentThreadId,
        lifecycleOwnerThreadId: t.parentThreadId,
        title: t.title + " (fallback)",
        ...secondary,
        permissionMode: current.permissionMode ?? undefined,
        input: prompt,
      });
      await threads.send({
        threadId: t.parentThreadId,
        mode: "steer-if-active",
        input: input(
          `Reviewer ${t.id} rerun on ${secondary.providerId}/${secondary.model} in ${replacement.id}. Use the fallback until ${new Date(until).toISOString()}.`,
        ),
      });
    } catch (e) {
      warn(e);
      await threads
        .send({
          threadId: t.parentThreadId,
          mode: "queue-if-active",
          input: input("Reviewer fallback needs attention: " + String(e)),
        })
        .catch(warn);
    } finally {
      attempts.delete(t.id);
    }
  }
  async function observe(t: Thread, status: string) {
    const parent = t.parentThreadId && life.member(t.parentThreadId);
    if (
      !parent &&
      !life.member(t.id) &&
      !life.store.statement("select 1 from workers where thread_id=? and state='active'").get(t.id)
    )
      return;
    if (parent && !life.member(t.id)) {
      const ended =
        status === "archived" || status === "deleted"
          ? JSON.stringify({ status, archived: status === "archived" })
          : null;
      if (parent.worker && t.parentThreadId) {
        if (status === "active")
          life.reads.runningChildren.set(t.id, {
            parent: t.parentThreadId,
            since: life.reads.runningChildren.get(t.id)?.since ?? Date.now(),
            title: t.title ?? t.titleFallback ?? t.id,
          });
        else life.reads.runningChildren.delete(t.id);
      }
      const same = life.store
        .statement("select label,ended from project_nested_threads where thread_id=?")
        .get(t.id) as { label: string; ended: string | null } | undefined;
      const label = t.title ?? t.titleFallback ?? t.id;
      if (!same || same.label !== label || same.ended !== ended)
        life.store.atomic(true, () =>
          life.store
            .statement(
              `insert into project_nested_threads(project_id,thread_id,label,bb_project_id,created_at,ended)
        values(?,?,?,?,?,?) on conflict(thread_id) do update set label=excluded.label,ended=excluded.ended`,
            )
            .run(parent.projectId, t.id, label, t.projectId, t.createdAt, ended),
        );
    }
    if (status === "archived" || status === "deleted") {
      const w = life.store
        .statement("select project_id,num from workers where thread_id=? and state!='retired'")
        .get(t.id) as { project_id: string; num: number } | undefined;
      if (w) life.retire(w.project_id, w.num, t.id, status);
    }
    life.reads.runtime.set(t.id, status);
    changed();
  }
  for (const name of [
    "thread.active",
    "thread.idle",
    "thread.failed",
    "thread.archived",
    "thread.deleted",
  ] as const) {
    bb.events.on(name, async (e) => {
      if (name === "thread.idle") {
        const member = life.member(e.thread.id);
        if (member && !member.worker) life.schedule?.(member.projectId);
      }
      if (name === "thread.idle") void health.idle(e.thread.id);
      else if (name === "thread.active") health.active(e.thread.id);
      else if (name === "thread.failed") health.failed(e.thread.id, "error" in e ? e.error : null);
      else health.forget(e.thread.id);
      await observe(e.thread, name.slice(7));
      if (name === "thread.failed") await fallback(e.thread, { error: "error" in e ? e.error : null });
      if (name === "thread.active" && outages.size) await fallback(e.thread, {});
      if (
        name === "thread.idle" &&
        !claimed.has(e.thread.id) &&
        outages.size &&
        e.thread.parentThreadId &&
        life.member(e.thread.parentThreadId)?.worker
      ) {
        const model = await threads.defaultExecutionOptions({ threadId: e.thread.id });
        if (model) life.clearOutage(e.thread.providerId + "/" + model.model);
      }
    });
  }
  bb.events.on("turn.failed", async (e) => {
    health.failed(e.threadId, failureText(e.errorInfo));
    const t = await threads.get({ threadId: e.threadId }), rateLimitBlocked = e.rateLimits?.status === "blocked";
    const fxErr = rateLimitBlocked || ["rate-limit", "unauthorized", "billing", "budget-exceeded"].includes(e.errorInfo?.category ?? "") || e.errorInfo?.httpStatusCode === 429 || e.errorInfo?.httpStatusCode === 401;
    if ((t.providerId === "acp-fx" || e.rateLimits?.providerId === "acp-fx") && fxErr) await life.refreshFxAvailability();
    await fallback(t, {
      error: null, errorInfo: e.errorInfo, rateLimitBlocked, fromTurnFailed: true,
      resetsAtMs: Math.max(0, ...(e.rateLimits?.windows ?? []).filter((w) => w.status === "blocked").map((w) => w.resetsAtMs ?? 0)),
    });
  });
  for (const name of ["message.dispatched", "message.cancelled"] as const)
    bb.events.on(name, ({ entry }) => life.queueChanged(entry.id, name === "message.dispatched"));
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    if (ctx.initiator !== "system" || !life.member(ctx.thread.id) || !ctx.queuedMessages.length)
      return { action: "proceed" };
    const children: string[] = [];
    for (const row of ctx.queuedMessages) {
      const notice = row.systemNotice,
        subject = notice?.subject;
      if (notice?.kind === "child-completed" && subject?.kind === "thread") children.push(subject.threadId);
      else if (
        notice?.kind === "child-outcome-batch" &&
        subject?.kind === "thread-batch" &&
        subject.outcomes?.length &&
        subject.outcomes.every((item) => item.status === "completed")
      )
        children.push(...subject.outcomes.map((item) => item.threadId));
      else return { action: "proceed" };
    }
    try {
      jobs = await activeJobs();
      return holdWake(
        ctx.initiator,
        true,
        children.every((id) => jobs.has(id)),
      );
    } catch (error) {
      warn(error);
      return { action: "proceed" };
    }
  });
  async function sweep() {
    if (stopped || sweeping) return;
    sweeping = true;
    try {
      await Promise.all([
        activeJobs()
          .then(async (result) => {
            const cleared = [...jobs.keys()].some((id) => !result.has(id));
            jobs = result;
            if (cleared && !stopped) await bb.experimental_hooks.recheck("message.dispatch");
          })
          .catch(() => {
            jobs = new Map();
          }),
        publishRoles().catch(warn),
        life.flushReports().catch(warn),
        life.reconcileDeliveries().catch(warn),
        life.refreshFxAvailability().catch(warn),
        life.refreshHosts().catch(warn),
        prs.poll().catch(warn),
      ]);
    } finally {
      sweeping = false;
    }
  }
  const timer = setInterval(() => void sweep(), 60_000);
  return {
    publishRoles,
    childPage,
    sweep,
    dispose() {
      stopped = true;
      clearInterval(timer);
      health.dispose();
      childPages.clear();
      prs.dispose();
    },
  };
}
