import { randomUUID, createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import * as a from "../shared/actions";
import { canonicalWorkerKind, WORKER_KIND_PROFILE, type Profile, type Report } from "../shared/types";
import { Store } from "./db";
import { Reads } from "./read";
import { settings } from "./settings";
import { formatReviewerGuidance, isTargetHostLocal, routeProfile, type HostCandidate } from "./reviewer";

const fxStatusSchema = z.object({
  installed: z.boolean(),
  accounts: z.array(z.object({ enabled: z.boolean(), signedIn: z.boolean(), cooldownUntil: z.number().nullable().optional() })),
});

type Sdk = BbPluginApi["sdk"];
export const num = (ref: string | undefined, prefix: string) => {
  if (!ref || !new RegExp("^" + prefix + "[1-9]\\d*$", "i").test(ref))
    throw Error("Expected a " + prefix + " reference");
  return Number(ref.slice(1));
};
export const input = (text: string) => [{ type: "text" as const, text, mentions: [] }];
export function advanceTasks(
  store: Store, id: string, assignment: number, status: "in_progress" | "blocked" | "done",
  result: string | null = null, reported = false,
) {
  return store.statement(`update tasks set status=@status, updated_at=@now,
    accepted_assignment=case when @status='done' then @assignment else accepted_assignment end,
    result=case when @status='done' then @result else result end,
    progress=coalesce(@result,progress)
    where project_id=@id and status_set_at is null and
    ((status in ('planned','blocked','in_progress') and status!=@status)
      or (@reported and status='done' and accepted_assignment=@assignment))
    and num in (select value from assignments,json_each(task_nums) where project_id=@id and num=@assignment)
    and (@status!='done' or not exists (select 1 from assignments a,json_each(a.task_nums) t
      where a.project_id=@id and a.num!=@assignment and a.state in ('dispatching','running','queued','idle_no_report') and t.value=tasks.num))`)
    .run({ id, assignment, status, result, reported: Number(reported), now: Date.now() }).changes;
}
export class Lifecycle {
  constructor(
    readonly sdk: Sdk,
    readonly store: Store,
    readonly reads: Reads,
    readonly defaults: ReturnType<typeof settings>,
    readonly warn: (error: unknown) => void = console.warn,
    readonly schedule?: (id: string) => void,
  ) {}
  readonly outages = new Map<string, number>();
  readonly pendingCoordinators = new Set<string>();
  private fxPoolAvailable = false;
  private fxModelOutages = new Set<string>();
  private hosts: readonly HostCandidate[] = [];
  isOut = (p: { providerId: string; model: string }) => (this.outages.get(p.providerId + "/" + p.model) ?? 0) > Date.now();
  fxPoolReady = () => this.fxPoolAvailable;
  fxAvailable = (model = "gemini-4-neon") => this.fxPoolAvailable && !this.isOut({ providerId: "acp-fx", model });
  isHostLocal = (hostId?: string) => isTargetHostLocal(this.hosts, hostId);
  markModelUnavailable(key: string) { this.fxModelOutages.add(key); }
  clearOutage(key: string) { this.outages.delete(key); this.fxModelOutages.delete(key); }
  workerModel(threadId: string) {
    const r = this.q("select provider_id,model from workers where thread_id=? order by num desc limit 1").get(threadId) as
      | { provider_id: string | null; model: string | null }
      | undefined;
    return r?.provider_id && r?.model ? { providerId: r.provider_id, model: r.model } : null;
  }
  async refreshHosts() {
    try { this.hosts = (await this.sdk.hosts.list()) as readonly HostCandidate[]; } catch {}
    return this.hosts;
  }
  async refreshFxAvailability() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await Promise.race([
        this.sdk.plugins.callRpc({ pluginId: "provider-fx", method: "status", input: {}, outputSchema: fxStatusSchema }),
        new Promise<null>((r) => { timer = setTimeout(() => r(null), 1500); timer.unref?.(); }),
      ]);
      const p = fxStatusSchema.safeParse(raw), now = Date.now();
      this.fxPoolAvailable = p.success && p.data.installed && p.data.accounts.some((a) => a.enabled && a.signedIn && (!a.cooldownUntil || a.cooldownUntil <= now));
      for (const key of [...this.fxModelOutages]) if ((this.outages.get(key) ?? 0) <= now) this.fxModelOutages.delete(key);
      if (this.fxPoolAvailable) for (const key of [...this.outages.keys()]) if (key.startsWith("acp-fx/") && !this.fxModelOutages.has(key)) this.outages.delete(key);
    } catch { this.fxPoolAvailable = false; } finally { if (timer) clearTimeout(timer); }
    return this.fxPoolAvailable;
  }
  private q = (sql: string) => this.store.statement(sql);
  member(thread: string) {
    return this.q(
      `select id as projectId,null as worker from projects where coordinator_thread_id=? and archived_at is null
      union all select w.project_id,'W'||w.num from workers w join projects p on p.id=w.project_id where w.thread_id=? and w.state='active' and w.user_stopped=0 and p.archived_at is null limit 1`,
    ).get(thread, thread) as { projectId: string; worker: string | null } | undefined;
  }
  private open(id: string) {
    const p = this.reads.project(id);
    if (p.archived_at !== null) throw Error("Initiative archived");
    return p;
  }
  private async newThread(
    projectId: string,
    title: string,
    profile: Profile,
    environment: Parameters<Sdk["threads"]["spawn"]>[0]["environment"],
    prompt: string,
    pluginMetadata: Record<string, string>,
    parentThreadId?: string,
    permissionMode?: "auto" | "full" | "accept-edits",
  ) {
    return this.sdk.threads.spawn({
      projectId,
      title,
      ...profile,
      environment,
      parentThreadId,
      permissionMode: permissionMode ?? "full",
      prompt: prompt.trim() || title,
      pluginMetadata,
      parentNotifications: "off",
    });
  }
  private send(threadId: string, text: string, senderThreadId?: string) {
    return this.sdk.threads.send({ threadId, senderThreadId, input: input(text), mode: "steer-if-active" });
  }
  async create(c: z.infer<typeof a.create>, key?: string) {
    const id =
      "prj_" +
      (key ? createHash("sha256").update(key).digest("hex") : randomUUID().replaceAll("-", "")).slice(0, 16);
    const previous = this.q("select coordinator_thread_id from projects where id=?").pluck().get(id);
    if (previous !== undefined) {
      if (!previous) throw Error("Coordinator creation is pending for " + id);
      return { project: { id, coordinatorThreadId: previous } };
    }
    await this.defaults.ready;
    const coord = c.coordinator;
    const projectId = (coord.kind === "new" && coord.bbProjectId) || c.memberProjectIds[0];
    if (!c.memberProjectIds.includes(projectId)) throw Error("Coordinator project must be a member");
    const profile = (coord.kind === "new" && coord.profile) || this.defaults.profiles("{}").coordinator;
    const environment =
      coord.kind === "new" && coord.environment?.type === "reuse"
        ? coord.environment
        : { type: "project-default" as const };
    if (coord.kind === "adopt" && this.member(coord.threadId)) throw Error("Coordinator thread already claimed");
    let thread;
    if (coord.kind === "adopt") {
      thread = await this.sdk.threads.get({ threadId: coord.threadId });
    } else {
      this.pendingCoordinators.add(id);
      try {
        thread = await this.newThread(
          projectId,
          c.name + " · coordinator",
          profile,
          environment,
          c.objective,
          { role: "coordinator", projectId: id },
        );
      } finally {
        this.pendingCoordinators.delete(id);
      }
    }
    try {
      const winner = this.q("select coordinator_thread_id from projects where id=?").pluck().get(id);
      if (typeof winner === "string") {
        if (coord.kind === "new") await this.sdk.threads.archive({ threadId: thread.id });
        return { project: { id, coordinatorThreadId: winner } };
      }
      if (this.member(thread.id) || !c.memberProjectIds.includes(thread.projectId))
        throw Error("Coordinator thread already claimed or outside the member projects");
      this.store.atomic(true, () => {
        const now = Date.now();
        this.q(
          "insert into projects(id,name,objective,member_project_ids,policy,created_at,updated_at) values(?,?,?,?,?,?,?)",
        ).run(id, c.name, c.objective, JSON.stringify(c.memberProjectIds), "{}", now, now);
        this.installCoordinator(id, thread.id, null);
      });
    } catch (error) {
      if (coord.kind === "new") await this.sdk.threads.archive({ threadId: thread.id }).catch(this.warn);
      throw error;
    }
    return { project: { id, coordinatorThreadId: thread.id } };
  }
  private installCoordinator(id: string, thread: string, old: string | null) {
    this.store.atomic(true, () => {
      const now = Date.now();
      if (
        !this.q(
          "update projects set coordinator_thread_id=?,coordinator_generation=coordinator_generation+1,updated_at=? where id=? and coordinator_thread_id is ? and archived_at is null",
        ).run(thread, now, id, old).changes
      )
        throw Error("Coordinator changed during replacement");
      this.q(
        "update generations set ended_at=?,end_reason='replaced' where project_id=? and worker_num=0 and ended_at is null",
      ).run(now, id);
      this.q(
        "insert into generations(project_id,worker_num,generation,thread_id,started_at) select id,0,coordinator_generation,?,? from projects where id=?",
      ).run(thread, now, id);
    });
  }
  async spawn(id: string, c: z.infer<typeof a.spawn>, lead: string) {
    const p = this.open(id);
    if (p.paused) throw Error("Initiative paused");
    const memberIds: string[] = JSON.parse(p.member_project_ids),
      project = c.project ?? memberIds[0];
    if (!memberIds.includes(project)) throw Error("Choose a member project");
    await Promise.all([this.defaults.ready, this.refreshFxAvailability(), this.refreshHosts()]);
    const kind = canonicalWorkerKind(c.kind ?? "worker"),
      profiles = this.defaults.profiles(p.policy);
    const tasks = this.tasks(id, c.tasks);
    const handoffs = (c.handoffs ?? []).map((ref) => {
      const column = ref.startsWith("W") ? "worker_num" : "num";
      const r = this.q(
        `select report from assignments where project_id=? and ${column}=? and report is not null order by num desc limit 1`,
      )
        .pluck()
        .get(id, num(ref, column === "num" ? "A" : "W"));
      if (typeof r !== "string") throw Error("Missing handoff " + ref);
      return ref + " handoff\n" + r;
    });
    const host = c.host && this.hosts.find((h) => h.id === c.host || h.name === c.host);
    if (c.host && !host) throw Error("Unknown host " + c.host);
    const wantsWorktree = Boolean(c.worktree || c.environment?.type === "worktree");
    let projectInfo: Awaited<ReturnType<Sdk["projects"]["get"]>> | undefined;
    const getProject = async () => (projectInfo ??= await this.sdk.projects.get({ projectId: project }));
    const defaultHostId = async () => {
      const info = await getProject().catch(() => null);
      return (info?.sources.find((s) => s.isDefault) ?? info?.sources[0])?.hostId;
    };
    const worktreeHostId = wantsWorktree ? (host ? host.id : await defaultHostId()) : undefined;
    let env: Parameters<Sdk["threads"]["spawn"]>[0]["environment"] =
      c.environment?.type === "reuse"
        ? c.environment
        : wantsWorktree
          ? {
              type: "host",
              hostId: worktreeHostId,
              workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
            }
          : { type: "project-default" };
    if (host && env.type === "project-default") {
      const sources = (await getProject()).sources.filter((source) => source.hostId === host.id);
      const source = sources.find((s) => s.isDefault) ?? (sources.length === 1 ? sources[0] : null);
      if (!source?.path) throw Error("No default checkout on " + host.name);
      env = { type: "host", hostId: host.id, workspace: { type: "unmanaged", path: source.path } };
    }
    const targetHostId =
      env.type === "host"
        ? env.hostId
        : env.type === "reuse"
          ? await this.sdk.environments?.get?.({ environmentId: env.environmentId }).then((e) => e.hostId).catch(() => undefined)
          : await defaultHostId();
    const local = this.isHostLocal(targetHostId), fxOk = (model: string) => local && this.fxAvailable(model);
    let profile = routeProfile(c.profile ?? profiles[WORKER_KIND_PROFILE[kind]], fxOk);
    const makeBrief = (wp: Profile, allowFx: (m: string) => boolean) =>
      [c.text, ...handoffs, formatReviewerGuidance(wp, profiles, { fxAvailable: allowFx, isOut: this.isOut })].join("\n\n");
    let brief = makeBrief(profile, fxOk);
    const op = randomUUID();
    const spawnWorker = () =>
      this.newThread(project, c.label, profile, env, brief + "\n\n[initiatives:" + op + "]", { role: "worker", projectId: id }, lead, c.permissionMode);
    let thread;
    try {
      thread = await spawnWorker();
    } catch (error) {
      if (profile.providerId !== "acp-fx") throw error;
      this.warn(error);
      const prevFx = this.fxPoolAvailable;
      this.fxPoolAvailable = false;
      profile = { ...profile, providerId: "acp-antigravity" };
      brief = makeBrief(profile, () => false);
      try { thread = await spawnWorker(); } catch (retryError) { this.fxPoolAvailable = prevFx; throw retryError; }
    }
    let assigned;
    try {
      assigned = this.store.atomic(true, () => {
        const current = this.open(id);
        if (current.paused || current.coordinator_thread_id !== lead) throw Error("Initiative changed during spawn");
        const w = this.store.next(id, "workers"), now = Date.now();
        this.q(
          `insert into workers(project_id,num,role,label,area,kind,thread_id,generation,bb_project_id,environment_id,provider_id,model,reasoning_level,state,native_parent,created_at,updated_at)
        values(?,?,'work',?,?,?,?,1,?,?,?,?,?,'active',1,?,?)`,
        ).run(id, w, c.label, c.purpose, kind, thread.id, project, thread.environmentId, profile.providerId, profile.model, profile.reasoningLevel, now, now);
        this.q("insert into generations(project_id,worker_num,generation,thread_id,started_at) values(?,?,1,?,?)").run(id, w, thread.id, now);
        return { w, n: this.assignment(id, w, thread.id, project, profile, tasks, brief, "fresh", lead, op, true) };
      });
    } catch (error) {
      await this.sdk.threads.archive({ threadId: thread.id }).catch(this.warn);
      throw error;
    }
    const { w, n } = assigned;
    return { worker: "W" + w, assignment: "A" + n, threadId: thread.id };
  }
  private tasks(id: string, refs: string[] = []) {
    return refs.map((ref) => {
      const n = num(ref, "T");
      const status = this.q("select status from tasks where project_id=? and num=?").pluck().get(id, n);
      if (!status || status === "cancelled") throw Error("Task unavailable " + ref);
      return n;
    });
  }
  private assignment(
    id: string, w: number, thread: string, project: string, profile: Profile, tasks: number[], brief: string, route: string, lead: string, opId: string = randomUUID(), delivered = false,
  ) {
    const n = this.store.next(id, "assignments"), now = Date.now();
    this.q(
      `insert into assignments(project_id,num,worker_num,task_nums,route,role,thread_id,generation,bb_project_id,profile,state,op_id,op_state,brief_text,brief_delivered,reply_to,created_at,updated_at)
      select ?,?,?,?, ?,role,?,generation,?, ?,?,?,?,?,?,?,?,? from workers where project_id=? and num=?`,
    ).run(id, n, w, JSON.stringify(tasks), route, thread, project, JSON.stringify(profile), delivered ? "running" : "dispatching", opId, delivered ? "done" : "pending", brief, delivered ? 1 : 0, lead, now, now, id, w);
    if (delivered) advanceTasks(this.store, id, n, "in_progress");
    return n;
  }
  private async deliver(id: string, n: number, thread: string, text: string, lead: string) {
    let result;
    try {
      const op = this.q("select op_id from assignments where project_id=? and num=?").pluck().get(id, n);
      result = await this.send(thread, text + "\n\n[initiatives:" + op + "]", lead);
    } catch (error) {
      this.store.atomic(true, () =>
        this.q(
          "update assignments set state='cancelled',cancel_requested=1,op_state='failed',stop_reason=?,updated_at=? where project_id=? and num=? and state='dispatching'",
        ).run(String(error), Date.now(), id, n),
      );
      throw error;
    }
    this.store.atomic(true, () => {
      const sent = this.q(
        "update assignments set state=?,op_state='done',brief_delivered=1,queued_message_id=? where project_id=? and num=? and state='dispatching'",
      ).run(
        result.delivery === "queued" ? "queued" : "running",
        result.delivery === "queued" ? result.queuedMessage.id : null,
        id,
        n,
      );
      if (sent.changes) advanceTasks(this.store, id, n, "in_progress");
    });
  }
  async reconcileDeliveries() {
    const rows = this.q(
      `select project_id,num,thread_id,op_id,state,queued_message_id,brief_text,created_at from assignments
      where state in ('queued','dispatching') and updated_at<? order by updated_at limit 30`,
    ).all(Date.now() - 120000) as {
      project_id: string;
      num: number;
      thread_id: string;
      op_id: string;
      state: string;
      queued_message_id: string | null;
      brief_text: string;
      created_at: number;
    }[];
    for (const row of rows)
      try {
        const marker = "[initiatives:" + row.op_id + "]";
        const contains = (parts: unknown) =>
          Array.isArray(parts) &&
          parts.some(
            (p) =>
              p?.type === "text" &&
              typeof p.text === "string" &&
              (p.text.includes(marker) || p.text.trim() === row.brief_text.trim()),
          );
        const threadId = row.thread_id;
        const queue = await this.sdk.threads.queuedMessages.list({ threadId });
        const queued = queue.find((item) => item.id === row.queued_message_id || contains(item.content));
        if (queued && row.state === "queued") continue;
        const history = queued
          ? []
          : await this.sdk.threads.events.list({
              threadId,
              types: ["client/turn/requested"],
              order: "desc",
              limit: "100",
            });
        const sent = history.some(
          (event) => event.createdAt >= row.created_at && contains((event.data as { input?: unknown }).input),
        );
        if (!queued && !sent && history.length === 100 && history.at(-1)!.createdAt > row.created_at) continue;
        const state = queued ? "queued" : sent ? "running" : "cancelled";
        this.store.atomic(true, () => {
          const recovered = this.q(
            `update assignments set state=?,queued_message_id=?,brief_delivered=?,op_state=?,cancel_requested=?,updated_at=?
          where project_id=? and num=? and state=?`,
          ).run(
            state,
            queued?.id ?? null,
            Number(!!queued || sent),
            state === "cancelled" ? "failed" : "done",
            Number(state === "cancelled"),
            Date.now(),
            row.project_id,
            row.num,
            row.state,
          );
          if (recovered.changes && state !== "cancelled") advanceTasks(this.store, row.project_id, row.num, "in_progress");
        });
      } catch (error) {
        this.warn(error);
      }
  }
  private recentMessages: { sender: string; target: string; text: string; at: number }[] = [];
  private pruneMessages() {
    this.recentMessages = this.recentMessages.filter((m) => Date.now() - m.at <= 60_000);
  }
  alreadyAsked(sender: string, target: string, titles: string[]) {
    this.pruneMessages();
    const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}_]+|[^\s]/gu)?.join(" ") ?? "";
    const messages = this.recentMessages.filter((m) => m.sender === sender && m.target === target);
    return titles.every((title) => {
      const phrase = words(title.trim().replace(/[?？]$/, ""));
      return phrase.length > 0 && messages.some((m) => (" " + words(m.text) + " ").includes(" " + phrase + " "));
    });
  }
  async message(id: string, c: z.infer<typeof a.message>, sender: string) {
    const p = this.open(id);
    if (["coordinator", "lead"].includes(c.to)) {
      if (!p.coordinator_thread_id) throw Error("Coordinator unavailable");
      let target = p.coordinator_thread_id;
      if (c.to === "lead") {
        const reply = this.q(
          "select reply_to from assignments where project_id=? and thread_id=? order by num desc limit 1",
        )
          .pluck()
          .get(id, sender);
        if (typeof reply === "string" && reply.startsWith("thr_") && this.member(reply)?.projectId === id)
          target = reply;
      }
      const delivery = await this.send(target, c.text, sender);
      if (target === p.coordinator_thread_id && this.member(sender)?.worker) {
        this.pruneMessages();
        this.recentMessages.push({ sender, target, text: c.text, at: Date.now() });
      }
      return delivery;
    }
    const w = num(c.to, "W");
    const row = this.q(
      "select * from workers where project_id=? and num=? and state='active' and user_stopped=0",
    ).get(id, w) as
      | {
          thread_id: string;
          bb_project_id: string;
          provider_id: string;
          model: string;
          reasoning_level: Profile["reasoningLevel"];
        }
      | undefined;
    if (!row?.thread_id) throw Error("Worker unavailable");
    if (!c.work && !c.tasks?.length) return this.send(row.thread_id, c.text, sender);
    if (sender !== p.coordinator_thread_id || p.paused) throw Error("Giving work requires an active coordinator");
    const n = this.store.atomic(true, () => {
      if (
        this.q(
          "select 1 from assignments where project_id=? and worker_num=? and state in ('running','queued','dispatching','idle_no_report')",
        ).get(id, w)
      )
        throw Error("Worker has open work");
      return this.assignment(
        id,
        w,
        row.thread_id,
        row.bb_project_id,
        { providerId: row.provider_id, model: row.model, reasoningLevel: row.reasoning_level },
        this.tasks(id, c.tasks),
        c.text,
        "continue",
        sender,
      );
    });
    await this.deliver(id, n, row.thread_id, c.text, sender);
    return { assignment: "A" + n };
  }
  async report(id: string, r: Report, thread: string) {
    const p = this.open(id);
    const n = this.q(
      "select num from assignments where project_id=? and thread_id=? and state in ('running','queued','dispatching','idle_no_report') order by num desc limit 1",
    )
      .pluck()
      .get(id, thread);
    if (typeof n !== "number" || !p.coordinator_thread_id) throw Error("No running assignment or coordinator");
    const now = Date.now(),
      cycle = randomUUID();
    const stored = {
      outcome: r.outcome === "done" ? "succeeded" : r.outcome,
      summary: r.summary.slice(0, 2000),
      finalMessage: r.report,
      handoff: { summary: r.summary, workspaceRevision: "See report" },
      ...(r.outcome === "blocked"
        ? { blocker: { question: r.question ?? r.summary.slice(0, 1000), context: r.summary.slice(0, 2000) } }
        : {}),
    };
    this.store.atomic(true, () => {
      this.q(
        `update assignments set state='reported',stop_reason=null,queued_message_id=null,report=?,report_seq=report_seq+1,reported_at=?,updated_at=?,blocked_on_lead=case when ? then report_seq+1 else null end,blocker_options=? where project_id=? and num=?`,
      ).run(
        JSON.stringify(stored),
        now,
        now,
        Number(r.outcome === "blocked" && !r.question),
        JSON.stringify({ options: r.options, recommendation: r.recommendation }),
        id,
        n,
      );
      if (r.outcome === "done") advanceTasks(this.store, id, n, "done", r.summary, true);
      if (r.outcome === "blocked") advanceTasks(this.store, id, n, "blocked", r.summary);
      this.q(
        "insert or replace into report_notices(project_id,assignment_num,cycle,hash,lead_thread_id,attempts,started_at,sent_at,open) values(?,?,?,?,?,0,?,0,1)",
      ).run(
        id,
        n,
        cycle,
        createHash("sha256").update(JSON.stringify(stored)).digest("hex").slice(0, 16),
        p.coordinator_thread_id,
        now,
      );
    });
    if (r.outcome === "done") this.schedule?.(id);
    await this.flushReports();
    const notice = this.q("select sent_at from report_notices where cycle=?").pluck().get(cycle)
      ? "sent"
      : "pending";
    return { notice, assignment: "A" + n, outcome: r.outcome };
  }
  private sending = new Set<string>();
  async flushReports() {
    const rows = this.q(
      `select n.*,a.report,a.thread_id from report_notices n join assignments a on a.project_id=n.project_id and a.num=n.assignment_num
      where n.open=1 and n.sent_at=0 order by n.started_at limit 40`,
    ).all() as {
      cycle: string;
      project_id: string;
      assignment_num: number;
      lead_thread_id: string;
      thread_id: string;
      report: string;
    }[];
    for (const n of rows) {
      if (this.sending.has(n.cycle)) continue;
      this.sending.add(n.cycle);
      try {
        const r = JSON.parse(n.report);
        const project = this.reads.project(n.project_id);
        if (project.archived_at !== null || !project.coordinator_thread_id) {
          this.q("update report_notices set open=0 where cycle=?").run(n.cycle);
          continue;
        }
        const to =
          this.member(n.lead_thread_id)?.projectId === project.id
            ? n.lead_thread_id
            : project.coordinator_thread_id;
        const sent = await this.send(to, `A${n.assignment_num} reported ${r.outcome}. ${r.summary}`, n.thread_id);
        this.q("update report_notices set open=0,attempts=attempts+1,sent_at=?,queued_id=? where cycle=?").run(
          Date.now(),
          sent.delivery === "queued" ? sent.queuedMessage.id : null,
          n.cycle,
        );
      } catch (error) {
        this.warn(error);
        this.q("update report_notices set attempts=attempts+1,open=(attempts+1 < 5) where cycle=?").run(n.cycle);
      } finally {
        this.sending.delete(n.cycle);
      }
    }
  }
  task(id: string, c: z.infer<typeof a.task>) {
    this.open(id);
    return this.store.atomic(true, () => {
      const now = Date.now();
      if (c.action === "create") {
        if (!c.title) throw Error("Give the task a title");
        const n = this.store.next(id, "tasks");
        this.q(
          `insert into tasks(project_id,num,title,summary,status,priority,depends_on,work_kind,created_at,updated_at)
          values(?,?,?,?,'planned',0,'[]','implementation',?,?)`,
        ).run(id, n, c.title, c.text ?? c.title, now, now);
        return { task: "T" + n };
      }
      const n = num(c.task, "T"),
        status = c.action === "close" ? "done" : c.action === "reopen" ? "planned" : c.status;
      if (c.action === "status" && !status) throw Error("Choose a status");
      if (
        !this.q(
          `update tasks set title=coalesce(?,title),summary=coalesce(?,summary),progress=coalesce(?,progress),status=coalesce(?,status),
        status_set_at=case when ?='auto' then null when ? is not null then ? else status_set_at end,updated_at=? where project_id=? and num=?`,
        ).run(
          c.title ?? null,
          c.text ?? null,
          c.note ?? null,
          status === "auto" ? "planned" : (status ?? null),
          status ?? null,
          status ?? null,
          now,
          now,
          id,
          n,
        ).changes
      )
        throw Error("Unknown task");
      return { task: "T" + n };
    });
  }
  question(id: string, c: z.infer<typeof a.question>, thread: string | null) {
    this.open(id);
    const now = Date.now(),
      provenance = { author: thread ? "coordinator" : "user", threadId: thread, assignment: null };
    return this.store.atomic(true, () => {
      if (c.answered || c.withdraw) {
        const n = num(c.answered ?? c.withdraw, "D");
        const raw = this.q(
          "select body from knowledge where project_id=? and num=? and status='active' and human_attention='needs-opinion'",
        )
          .pluck()
          .get(id, n);
        if (typeof raw !== "string") throw Error("Question is no longer open");
        const body = JSON.parse(raw);
        if (c.answered) {
          if (!c.text && !c.choice) throw Error("Give an answer");
          if (c.choice && !body.options?.some((o: { label: string }) => o.label === c.choice))
            throw Error("Unknown answer choice");
          body.answer = {
            choice: c.choice ?? null,
            note: c.text ?? c.choice,
            at: now,
            ...(thread ? { recordedBy: provenance } : {}),
          };
        } else {
          if (!c.reason) throw Error("Give a reason");
          body.resolution = { note: c.reason, at: now, ...(thread ? { withdrawnBy: provenance } : {}) };
        }
        this.q(
          "update knowledge set status=?,decision_owner=?,body=?,updated_at=? where project_id=? and num=?",
        ).run(
          c.answered ? "answered" : thread ? "withdrawn" : "closed",
          c.answered ? "user" : null,
          JSON.stringify(body),
          now,
          id,
          n,
        );
        return { ref: "D" + n };
      }
      if (!c.question || !c.context) throw Error("Give a question and its context");
      const n = this.store.next(id, "knowledge"),
        title = c.question.slice(0, 200);
      const body = {
        title,
        humanAttention: "needs-opinion",
        question: c.question,
        context: c.context,
        options: c.options ?? [],
        recommendation: c.recommendation,
      };
      this.q(
        `insert into knowledge(project_id,num,topic,version,kind,status,scope,title,body,human_attention,blocks,provenance,created_at,updated_at)
        values(?,?,?,1,'decision','active','project',?,?,'needs-opinion','[]',?,?,?)`,
      ).run(id, n, "question-" + n, title, JSON.stringify(body), JSON.stringify(provenance), now, now);
      return { ref: "D" + n };
    });
  }
  update(id: string, c: z.infer<typeof a.update>, thread: string | null) {
    this.open(id);
    const body = c.body ?? c.text ?? c.summary;
    if (!body) throw Error("Give an update");
    return this.store.atomic(false, () => {
      const n = this.store.next(id, "updates");
      this.q("insert into updates(project_id,num,summary,body,thread_id,created_at) values(?,?,?,?,?,?)").run(
        id,
        n,
        c.summary ?? body.slice(0, 1000),
        body,
        thread,
        Date.now(),
      );
      return { ref: "U" + n };
    });
  }
  queueChanged(messageId: string, dispatched: boolean) {
    if (!this.q("select 1 from assignments where queued_message_id=?").get(messageId)) return;
    this.store.atomic(true, () =>
      this.q(
        "update assignments set state=?,queued_message_id=null,cancel_requested=?,updated_at=? where queued_message_id=? and state='queued'",
      ).run(dispatched ? "running" : "cancelled", Number(!dispatched), Date.now(), messageId),
    );
  }
  retire(id: string, n: number, thread: string | null, reason: string) {
    return this.store.atomic(true, () => {
      const now = Date.now();
      this.q("update workers set state='retired',updated_at=? where project_id=? and num=? and thread_id is ?").run(
        now,
        id,
        n,
        thread,
      );
      this.q(
        "update assignments set state='cancelled',cancel_requested=1,queued_message_id=null,stop_reason=?,updated_at=? where project_id=? and worker_num=? and thread_id is ? and state in ('running','queued','dispatching','idle_no_report')",
      ).run(reason, now, id, n, thread);
      this.q(
        "update generations set ended_at=?,end_reason=? where project_id=? and worker_num=? and thread_id is ? and ended_at is null",
      ).run(now, reason, id, n, thread);
      return { worker: "W" + n, action: "retire" };
    });
  }
  async worker(id: string, c: z.infer<typeof a.worker>) {
    this.open(id);
    const n = num(c.worker, "W");
    const w = this.q("select state,thread_id,user_stopped from workers where project_id=? and num=?").get(id, n) as
      | { state: string; thread_id: string; user_stopped: number }
      | undefined;
    if (!w) throw Error("Unknown worker");
    if (c.action === "inspect") return w;
    if (c.action === "retire") {
      if (w.thread_id && w.state !== "retired")
        try {
          await this.sdk.threads.archive({ threadId: w.thread_id });
        } catch (error) {
          if (!/not found|already archived|deleted|404/i.test(String(error))) throw error;
        }
      return this.retire(id, n, w.thread_id, c.reason ?? "retired");
    }
    if (c.action === "stop") await this.sdk.threads.stop({ threadId: w.thread_id });
    if (c.action === "reopen" && w.state === "retired") await this.sdk.threads.unarchive({ threadId: w.thread_id });
    return this.store.atomic(true, () => {
      const now = Date.now();
      this.q(
        "update workers set state=?,user_stopped=?,updated_at=? where project_id=? and num=? and thread_id=?",
      ).run("active", Number(c.action === "stop"), now, id, n, w.thread_id);
      if (c.action === "reopen" && w.state === "retired")
        this.q(
          "update generations set ended_at=null,end_reason=null where project_id=? and worker_num=? and thread_id=? and generation=(select generation from workers where project_id=? and num=?)",
        ).run(id, n, w.thread_id, id, n);
      if (c.action !== "reopen")
        this.q(
          "update assignments set state='cancelled',cancel_requested=1,stop_reason=?,updated_at=? where project_id=? and worker_num=? and thread_id=? and state in ('running','queued','dispatching','idle_no_report')",
        ).run(c.reason ?? c.action, now, id, n, w.thread_id);
      return { worker: c.worker, action: c.action };
    });
  }
  async manage(id: string, c: z.infer<typeof a.manage>) {
    const p = this.open(id);
    if (c.action === "handover") {
      await this.defaults.ready;
      const members: string[] = JSON.parse(p.member_project_ids);
      this.pendingCoordinators.add(id);
      let thread;
      try {
        thread = await this.newThread(
          members[0],
          p.name + " · coordinator",
          c.profile ?? this.defaults.profiles(p.policy).coordinator,
          { type: "project-default" },
          [p.objective, c.reason, c.note].filter(Boolean).join("\n\n"),
          { role: "coordinator", projectId: id },
        );
      } finally {
        this.pendingCoordinators.delete(id);
      }
      try {
        this.installCoordinator(id, thread.id, p.coordinator_thread_id);
      } catch (error) {
        await this.sdk.threads.archive({ threadId: thread.id }).catch(this.warn);
        throw error;
      }
      return { threadId: thread.id };
    }
    if (c.action === "stop-work") {
      const active = this.q("select num from workers where project_id=? and state='active' and user_stopped=0")
        .pluck()
        .all(id);
      for (const n of active) await this.worker(id, { worker: "W" + n, action: "stop", reason: c.reason });
      return { stopped: active.length };
    }
    return this.store.atomic(true, () => {
      const now = Date.now();
      if (c.action === "archive")
        this.q("update projects set archived_at=?,updated_at=? where id=?").run(now, now, id);
      if (c.action === "pause" || c.action === "resume")
        this.q("update projects set paused=?,updated_at=? where id=?").run(Number(c.action === "pause"), now, id);
      if (c.action === "edit")
        this.q(
          "update projects set name=coalesce(?,name),objective=coalesce(?,objective),member_project_ids=coalesce(?,member_project_ids),policy=coalesce(?,policy),updated_at=? where id=?",
        ).run(
          c.name ?? null,
          c.objective ?? null,
          c.memberProjectIds ? JSON.stringify(c.memberProjectIds) : null,
          c.profiles || c.housekeeper !== undefined ? JSON.stringify({ ...JSON.parse(p.policy),
            ...(c.profiles && { profiles: c.profiles }), ...(c.housekeeper !== undefined && { housekeeper: c.housekeeper }) }) : null,
          now,
          id,
        );
      if (c.action === "appearance")
        this.q("update projects set appearance=?,updated_at=? where id=?").run(
          JSON.stringify({
            ...JSON.parse(p.appearance ?? '{"icon":null,"color":null}'),
            ...("icon" in c ? { icon: c.icon } : {}),
            ...("color" in c ? { color: c.color } : {}),
          }),
          now,
          id,
        );
      return { id };
    });
  }
}
