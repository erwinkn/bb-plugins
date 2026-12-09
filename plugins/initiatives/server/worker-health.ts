import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { input, type Lifecycle } from "./lifecycle";

/**
 * T182: a worker that stops without calling initiative_report. Workers run with parent
 * notifications off, so nobody hears of it unless this module says so. Three ways in:
 * - `agy` (Antigravity) catches executor errors, appends `\n⚠ <error>\n` as assistant text and
 *   ends the turn "completed": no `turn.failed`, just `thread.idle`. A mid-stream HTTP 400
 *   (gemini-4-neon on initiative_report) is retried with a prompt; any other banner (quota,
 *   503) goes straight to the coordinator, since a retry would only burn turns.
 * - `turn.failed` / `thread.failed`: after a short grace (BB's own retry may revive it), a
 *   thread still in error is reported once.
 * - A silent idle: after the grace, a worker still idle with nothing pending (no queued
 *   message, child thread, bgjob or PR watch) is reported once.
 * A reported stop moves the assignment to `idle_no_report`; the worker's next turn moves it
 * back to `running`.
 */
export const IDLE_GRACE_MS = 20_000;
export const INVALID_RETRIES = 2;

// agy's banner is the last line of the turn's last message: "⚠ INVALID_ARGUMENT (code 400): …",
// "⚠ Individual quota reached. …". Anchoring to it keeps quoted banners and prose out.
const BANNER = /^⚠ (?:[A-Z][A-Z_]+ \(code \d{3}\)|[\w -]*[Qq]uota reached)/u;
export type Banner = { line: string; invalid: boolean };

/** agy's executor-error banner when it ends the assistant text, or null. */
export function agyBanner(text: string): Banner | null {
  const line = text.trimEnd().split("\n").at(-1)!.trim();
  return BANNER.test(line) ? { line, invalid: line.startsWith("⚠ INVALID_ARGUMENT (code 400)") } : null;
}

export const retryPrompt = (line: string) =>
  `Your last turn stopped mid-tool-call: Antigravity returned HTTP 400 (${line}). Do not batch MCP tool calls. ` +
  "If your PR record still needs it, call initiative_pr on its own first and wait for its result. Then call " +
  "initiative_report on its own, with a concise summary and report.";

// The thread's latest assignment, when it is in `state` and in scope.
const OPEN = `select a.project_id as projectId,a.num,w.num as worker,p.coordinator_thread_id as lead from assignments a
  join workers w on w.project_id=a.project_id and w.num=a.worker_num and w.thread_id=a.thread_id
  join projects p on p.id=a.project_id
  where a.thread_id=@id and a.state=@state and a.brief_delivered=1 and a.cancel_requested=0 and w.state='active'
  and w.user_stopped=0 and p.archived_at is null and p.paused=0
  and a.num=(select max(num) from assignments x where x.project_id=a.project_id and x.thread_id=@id) limit 1`;
type Open = { projectId: string; num: number; worker: number; lead: string | null };

export function workerHealth(o: {
  threads: BbPluginApi["sdk"]["threads"];
  life: Lifecycle;
  jobs: () => Promise<ReadonlyMap<string, number>>;
  warn: (e: unknown) => void;
  graceMs?: number;
}) {
  const { threads, life, warn } = o,
    q = (sql: string) => life.store.statement(sql);
  const chains = new Map<string, Promise<void>>(),
    timers = new Map<string, ReturnType<typeof setTimeout>>(),
    epochs = new Map<string, number>(),
    failures = new Map<string, string>(),
    seen = new Map<string, number>(),
    retries = new Map<string, { key: string; n: number }>();
  let stopped = false;
  const open = (id: string, state = "running") => q(OPEN).get({ id, state }) as Open | undefined;

  /** Runs one thread's steps in order, so racing events never double-retry or double-alert. */
  function run(id: string, step: () => Promise<void> | void) {
    const next = (chains.get(id) ?? Promise.resolve()).then(() => (stopped ? undefined : step())).catch(warn);
    chains.set(id, next);
    void next.then(() => chains.get(id) === next && chains.delete(id));
    return next;
  }
  /** Each event supersedes the thread's pending timer and in-flight checks: they see a newer epoch. */
  function bump(id: string) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    const epoch = (epochs.get(id) ?? 0) + 1;
    epochs.set(id, epoch);
    return epoch;
  }
  const live = (id: string, epoch: number) => !stopped && epochs.get(id) === epoch;
  function later(id: string, epoch: number, step: () => Promise<void>) {
    if (!live(id, epoch)) return;
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id);
        void run(id, () => (live(id, epoch) ? step() : undefined));
      }, o.graceMs ?? IDLE_GRACE_MS),
    );
  }

  /** Marks the assignment idle_no_report and tells the coordinator, unless a newer event came first. */
  async function halt(id: string, epoch: number, a: Open, reason: string, text: string) {
    const now = open(id);
    if (!live(id, epoch) || now?.num !== a.num) return;
    const moved = life.store.atomic(
      true,
      () =>
        q(
          "update assignments set state='idle_no_report',stop_reason=?,updated_at=? where project_id=? and num=? and state='running'",
        ).run(reason.slice(0, 500), Date.now(), a.projectId, a.num).changes,
    );
    if (moved && now.lead)
      await threads.send({
        threadId: now.lead,
        senderThreadId: id,
        mode: "steer-if-active",
        input: input(`W${a.worker} (A${a.num}, @thread:${id}) ${text}`),
      });
  }

  /** The banner ending the current turn's last message (after its `client/turn/requested`). */
  async function turnBanner(id: string) {
    const [request] = await threads.events.list({
      threadId: id,
      types: ["client/turn/requested"],
      order: "desc",
      limit: "1",
    });
    const items = await threads.events.list({ threadId: id, types: ["item/completed"], order: "desc", limit: "10" });
    for (const e of items) {
      if (request && e.seq <= request.seq) break;
      const item = (e.data as { item?: { type?: string; text?: string } }).item;
      if (item?.type !== "agentMessage" || !item.text?.trim()) continue;
      const banner = agyBanner(item.text);
      return banner && { ...banner, seq: e.seq };
    }
    return null;
  }

  async function stuck(id: string, epoch: number) {
    const a = open(id),
      t = a && (await threads.get({ threadId: id }));
    if (!a || !t || t.status !== "idle" || t.activeBackgroundAgentCount) return;
    const watching = q(
      "select 1 from pr_watches where watcher_thread_id=? and muted=0 and json_extract(state,'$.ended') is null",
    ).get(id);
    if (watching || [...life.reads.runningChildren.values()].some((c) => c.parent === id)) return;
    if ((await threads.queuedMessages.list({ threadId: id })).length) return;
    const children = await threads.list({ parentThreadId: id, archived: false, includeHidden: true, limit: 50 });
    if (children.some((c) => c.status !== "idle" && c.status !== "error")) return;
    if ((await o.jobs().catch(() => new Map<string, number>())).has(id)) return;
    await halt(id, epoch, a, "Went idle without calling initiative_report", "went idle without calling initiative_report.");
  }

  return {
    idle(id: string) {
      if (stopped || (!epochs.has(id) && !open(id))) return Promise.resolve();
      const epoch = bump(id);
      failures.delete(id);
      return run(id, async () => {
        const a = open(id);
        if (!a) return;
        const banner = await turnBanner(id);
        if (!live(id, epoch) || open(id)?.num !== a.num) return;
        if (!banner) {
          retries.delete(id);
          return later(id, epoch, () => stuck(id, epoch));
        }
        if (banner.seq <= (seen.get(id) ?? 0)) return;
        seen.set(id, banner.seq);
        const stop = (text: string) => halt(id, epoch, a, banner.line, `${text}:\n${banner.line}`);
        if (!banner.invalid)
          return stop("stopped on an Antigravity error without calling initiative_report. Not retried automatically");
        const key = a.projectId + "/" + a.num,
          n = retries.get(id)?.key === key ? retries.get(id)!.n : 0;
        if (n >= INVALID_RETRIES)
          return stop(
            `hit Antigravity HTTP 400 again after ${INVALID_RETRIES} automatic retries and stopped without calling initiative_report`,
          );
        retries.set(id, { key, n: n + 1 });
        await threads.send({ threadId: id, mode: "queue-if-active", input: input(retryPrompt(banner.line)) }).then(
          () => {},
          (e) => {
            warn(e);
            return stop("hit Antigravity HTTP 400 and its automatic retry could not be sent (" + String(e) + ")");
          },
        );
      });
    },
    /** `turn.failed` and `thread.failed` of one failure share the grace timer: one alert. */
    failed(id: string, error: string | null) {
      if (stopped || !open(id)) return;
      if (error || !failures.has(id)) failures.set(id, error || "Thread failed");
      const epoch = bump(id);
      later(id, epoch, async () => {
        const why = failures.get(id) ?? "Thread failed",
          a = open(id);
        failures.delete(id);
        if (a && (await threads.get({ threadId: id })).status === "error")
          await halt(id, epoch, a, why, `failed without calling initiative_report: ${why}`);
      });
    },
    /** Synchronous, so a failure right after the turn starts already finds the assignment running. */
    active(id: string) {
      const a = stopped ? undefined : open(id, "idle_no_report");
      if (stopped || (!epochs.has(id) && !a)) return;
      bump(id);
      failures.delete(id);
      if (a)
        life.store.atomic(true, () =>
          q(
            "update assignments set state='running',stop_reason=null,updated_at=? where project_id=? and num=? and state='idle_no_report'",
          ).run(Date.now(), a.projectId, a.num),
        );
    },
    /** An archived or deleted thread: drop its state. */
    forget(id: string) {
      bump(id);
      for (const map of [epochs, failures, seen, retries]) map.delete(id);
    },
    settle: (id: string) => chains.get(id) ?? Promise.resolve(),
    dispose() {
      stopped = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}

/** A `turn.failed` error in one line: "rate-limit 429 RESOURCE_EXHAUSTED". */
export const failureText = (info: { category: string; httpStatusCode: number | null; providerCode: string | null } | null) =>
  info ? [info.category, info.httpStatusCode, info.providerCode].filter((v) => v != null).join(" ") : null;
