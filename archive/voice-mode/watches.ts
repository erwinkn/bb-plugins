import { isHistoricalAgentThread } from "./history-boundary.ts";
import { randomUUID } from "node:crypto";
import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { critical, LiveStore, type InboxKind, type InboxRow, type OfferOutcome, type OfferRow, type OperationRow, type WatchRow } from "./live-store.ts";
import { Operations } from "./operations.ts";
import { describeInteraction, type InteractionSpec } from "./interaction-answers.ts";

export type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
export type Interaction = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["interactions"]["get"]>>;
type StoredEvent = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>[number];
export const threadName = (thread: Pick<Thread, "title" | "titleFallback">) => thread.title ?? thread.titleFallback ?? "Untitled thread";
export const tail = (text: string | null, limit = 6000) => ({ text: text === null ? null : limit === 0 ? "" : text.slice(-limit), truncated: (text?.length ?? 0) > limit });
export function interactionData(interaction: Interaction) {
  return { id: interaction.id, kind: interaction.payload.kind, status: interaction.status,
    createdAt: interaction.createdAt, payload: interaction.payload };
}
const EVENT_PAGE = 100;
const UNKNOWN_DELIVERY_WINDOW = 200;
export class Watches {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly watchedIds = new Set<string>();
  private readonly activeRoots = new Set<string>();
  private readonly subtree = new Map<string, string>();
  private readonly archivedIds = new Set<string>();
  constructor(readonly bb: BbPluginApi, readonly store: LiveStore, readonly operations: Operations) {
    this.reloadWatchedIds();
  }
  reloadWatchedIds() {
    this.watchedIds.clear();
    this.archivedIds.clear();
    this.activeRoots.clear();
    for (const w of this.store.watches()) {
      if (w.state === "active") {
        this.watchedIds.add(w.thread_id);
        this.activeRoots.add(w.root_thread_id);
        this.subtree.set(w.thread_id, w.root_thread_id);
      } else if (w.last_status === "archived") this.archivedIds.add(w.thread_id);
    }
    for (const [id, root] of this.subtree) if (!this.activeRoots.has(root)) this.subtree.delete(id);
  }
  // Serialize cursor and delivery writes only against other work on the same thread.
  serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(id) ?? Promise.resolve()).then(work, work);
    this.chains.set(id, next);
    return next.finally(() => {
      if (this.chains.get(id) === next) this.chains.delete(id);
    });
  }
  async root(thread: Thread): Promise<string> {
    const seen = new Set<string>();
    while (thread.parentThreadId) {
      if (seen.has(thread.id) || seen.size >= 100) throw new Error("Thread parent chain is cyclic or too deep");
      seen.add(thread.id);
      const parent = await this.bb.sdk.threads.get({ threadId: thread.parentThreadId });
      if (isHistoricalAgentThread(this.store.db, parent.id) || (parent.title ?? parent.titleFallback ?? "").startsWith("Voice coordinator ")) break;
      thread = parent;
    }
    return thread.id;
  }
  async watch(conversationId: string, threadId: string, explicit = false) {
    const thread = await this.bb.sdk.threads.get({ threadId });
    const root = await this.root(thread);
    const newTree = !this.activeRoots.has(root);
    const previous = this.store.watches(conversationId).find(w => w.thread_id === threadId);
    // Preserve pending evidence before the next send boundary.
    if (previous?.state === "active") await this.serial(threadId, () => this.reconcileThread(thread));
    const [event] = await this.bb.sdk.threads.events.list({ threadId, order: "desc", limit: "1" });
    const at = this.store.now();
    const disabled = this.store.watches(conversationId).some(w => w.root_thread_id === root && w.state === "disabled" && w.last_status !== "archived");
    this.store.db.prepare(`INSERT INTO voice_watches (conversation_id, thread_id, root_thread_id, state, cursor_seq, last_status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(conversation_id, thread_id) DO UPDATE SET updated_at = excluded.updated_at`).run(conversationId, threadId, root, disabled ? "disabled" : "active", event?.seq ?? 0, thread.status, at, at);
    if (thread.archivedAt !== null || thread.deletedAt !== null) {
      this.archive(threadId);
    } else if (previous?.last_status === "archived") {
      this.store.db.prepare("UPDATE voice_watches SET state = ?, last_status = ? WHERE conversation_id = ? AND thread_id = ?")
        .run(disabled ? "disabled" : "active", thread.status, conversationId, threadId);
    }
    if (explicit) this.store.db.prepare("UPDATE voice_watches SET state = 'active', updated_at = ? WHERE conversation_id = ? AND root_thread_id = ? AND last_status IS NOT 'archived'").run(at, conversationId, root);
    if (previous?.state === "disabled" && !explicit) this.store.db.prepare("UPDATE voice_watches SET cursor_seq = ? WHERE conversation_id = ? AND thread_id = ?").run(event?.seq ?? 0, conversationId, threadId);
    this.reloadWatchedIds();
    if (newTree && this.activeRoots.has(root)) {
      for (const child of await this.descendants(root)) {
        if (this.activeRoots.has(root) && child.archivedAt === null && child.deletedAt === null) this.subtree.set(child.id, root);
      }
    }
    return { ...this.store.watches(conversationId).find(w => w.thread_id === threadId)!, title: threadName(thread) };
  }
  async unsubscribe(conversationId: string, threadId: string) {
    const watch = await this.watch(conversationId, threadId);
    this.store.db.transaction(() => {
      this.store.db.prepare("UPDATE voice_watches SET state = 'disabled', last_status = NULL, updated_at = ? WHERE conversation_id = ? AND root_thread_id = ?").run(this.store.now(), conversationId, watch.root_thread_id);
      this.store.db.prepare("DELETE FROM voice_inbox WHERE conversation_id = ? AND root_thread_id = ? AND status IN ('queued','deferred')").run(conversationId, watch.root_thread_id);
    })();
    this.reloadWatchedIds();
  }
  reserveTask(opId: string, conversationId: string, kind: "worker" | "thread", title: string, profile: string | null) {
    const at = this.store.now();
    this.store.db.transaction(() => {
      this.store.db.prepare("INSERT INTO voice_tasks (op_id, conversation_id, kind, title, profile, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'spawning', ?, ?)").run(opId, conversationId, kind, title, profile, at, at);
      this.store.db.prepare("INSERT INTO voice_watches (conversation_id, thread_id, root_thread_id, state, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)").run(conversationId, `spawn:${opId}`, `spawn:${opId}`, at, at);
    })();
  }
  async spawned(opId: string, thread: Thread) {
    this.store.db.transaction(() => {
      this.store.db.prepare("UPDATE voice_tasks SET thread_id = ?, status = 'running', updated_at = ? WHERE op_id = ?").run(thread.id, this.store.now(), opId);
      this.store.db.prepare("UPDATE voice_watches SET thread_id = ?, root_thread_id = ? WHERE thread_id = ?").run(thread.id, thread.id, `spawn:${opId}`);
    })();
    this.reloadWatchedIds();
    // The spawn response is launch evidence. This one fresh read closes the fast finish race.
    const fresh = await this.bb.sdk.threads.get({ threadId: thread.id });
    await this.serial(thread.id, () => this.reconcileThread(fresh));
  }
  private add(watch: WatchRow, thread: Thread, kind: InboxKind, detail: unknown, key: string, interactionId: string | null = null) {
    const at = this.store.now();
    const text = typeof detail === "string" ? detail : JSON.stringify(detail);
    const id = randomUUID();
    const inserted = this.store.db.prepare(`INSERT OR IGNORE INTO voice_inbox (id, conversation_id, thread_id, root_thread_id, kind,
      interaction_id, summary, detail, status, event_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`).run(
      id, watch.conversation_id, thread.id, watch.root_thread_id, kind, interactionId, `${threadName(thread)}: ${text.slice(-600)}`, text, key, at, at);
    if (!inserted.changes) return;
    this.trigger(watch.conversation_id, "event", watch.root_thread_id, id);
    if (kind === "result") this.store.db.prepare("UPDATE voice_inbox SET status = 'resolved', eligible = 0, updated_at = ? WHERE conversation_id = ? AND root_thread_id = ? AND kind = 'failed' AND id != ?").run(at, watch.conversation_id, watch.root_thread_id, id);
  }
  private canDeliver(watches: WatchRow[], item: InboxRow) {
    return watches.some(w => w.root_thread_id === item.root_thread_id && (w.state === "active" ||
      (w.thread_id === item.thread_id && item.kind === "archived" && w.last_status === "archived")));
  }
  trigger(conversationId: string, reason: "event" | "exchange" | "resume" | "ask", root?: string, except?: string) {
    const watches = this.store.watches(conversationId);
    for (const item of this.store.inbox(conversationId)) {
      if (item.id === except || item.status === "resolved" || item.status === "spoken" || (root && item.root_thread_id !== root)) continue;
      const active = this.canDeliver(watches, item);
      if (!active && reason !== "ask") continue;
      if (reason === "exchange" && item.status !== "deferred") continue;
      if (reason === "resume" && item.status === "dismissed") continue;
      this.store.db.prepare("UPDATE voice_inbox SET eligible = 1, status = ?, updated_at = ? WHERE id = ?").run(critical(item.kind) && item.status === "offered" ? "offered" : "queued", this.store.now(), item.id);
    }
  }
  async event<E extends keyof PluginThreadEventPayloads>(name: E, payload: PluginThreadEventPayloads[E]) {
    const thread = "thread" in payload ? payload.thread : null;
    const id = thread?.id ?? ("entry" in payload ? payload.entry.threadId : null);
    if (!id) return;
    const parent = thread?.parentThreadId;
    const root = this.subtree.get(id) ?? (this.activeRoots.has(id) ? id : undefined)
      ?? (parent ? this.subtree.get(parent) ?? (this.activeRoots.has(parent) ? parent : undefined) : undefined);
    const relevant = () => this.watchedIds.has(id) || (this.archivedIds.has(id)
      ? name === "thread.unarchived"
      : root !== undefined && this.activeRoots.has(root));
    if (!relevant()) return;
    // A child's own child can be announced before its cursor has been saved.
    if (thread && root && !this.archivedIds.has(id)) this.subtree.set(id, root);
    const receivedAt = this.store.now();
    return this.serial(id, async () => {
      if (!relevant()) return;
      if (name === "message.dispatched") {
        const { entry } = payload as PluginThreadEventPayloads["message.dispatched"];
        for (const row of this.store.db.prepare("SELECT * FROM voice_operations WHERE queued_message_id = ? AND target_thread_id = ? AND completed_at IS NULL").all(entry.id, entry.threadId) as OperationRow[]) {
          this.store.db.prepare("UPDATE voice_operations SET dispatched_at = ? WHERE id = ?").run(receivedAt, row.id);
          this.operations.finish(row.id, "running", { delivery: "dispatched" });
        }
        return;
      }
      if (name === "message.cancelled") {
        const { entry } = payload as PluginThreadEventPayloads["message.cancelled"];
        await this.cancelled(entry, receivedAt);
        return;
      }
      if (!("thread" in payload)) return;
      const thread = payload.thread;
      if (name === "thread.created") { await this.match(thread); return; }
      if (name === "interaction.pending") {
        const { interaction } = payload as PluginThreadEventPayloads["interaction.pending"];
        const spec = interaction.status === "pending" ? await describeInteraction(this.bb, interaction) : undefined;
        for (const watch of await this.match(thread)) this.pending(watch, thread, interaction, spec);
        return;
      }
      if (name === "thread.unarchived") { await this.unarchived(thread); return; }
      if (name === "thread.idle" || name === "thread.failed" || name === "thread.active" || name === "thread.archived") {
        // BB announces new prompts through interaction.pending (fixed in BB 0.43.0), so
        // ordinary lifecycle handling no longer lists every interaction. Startup,
        // reconnect, and explicit refreshes still read the full list.
        await this.reconcileThread(thread, name === "thread.idle" ? (payload as PluginThreadEventPayloads["thread.idle"]).lastAssistantText : undefined,
            name === "thread.failed" ? (payload as PluginThreadEventPayloads["thread.failed"]).error : undefined, false, false);
      }
    });
  }
  /** A queued voice message deleted before dispatch: close its operation and tell the caller. */
  private async cancelled(entry: PluginThreadEventPayloads["message.cancelled"]["entry"], at: number) {
    const rows = this.store.db.prepare("SELECT * FROM voice_operations WHERE queued_message_id = ? AND target_thread_id = ? AND completed_at IS NULL").all(entry.id, entry.threadId) as OperationRow[];
    if (!rows.length) return;
    const text = entry.content.filter(p => p.type === "text").map(p => p.text ?? "").join("\n");
    let thread: Thread | null = null;
    try { thread = await this.bb.sdk.threads.get({ threadId: entry.threadId }); }
    catch (error) { this.bb.log.warn(`Live runtime could not read ${entry.threadId} after a cancelled message: ${String(error)}`); }
    const watches = thread ? await this.match(thread) : [];
    this.store.db.transaction(() => {
      for (const row of rows) {
        this.store.db.prepare("UPDATE voice_operations SET completed_at = ? WHERE id = ?").run(at, row.id);
        this.operations.finish(row.id, "cancelled", { queuedMessageId: entry.id, delivery: "cancelled", cancelledAt: at, text });
      }
      if (thread) this.store.db.prepare("UPDATE voice_tasks SET follow_ups_queued = ?, updated_at = ? WHERE thread_id = ?").run(thread.queuedMessageCount, at, thread.id);
      for (const watch of watches) if (rows.some(row => row.conversation_id === watch.conversation_id))
        this.add(watch, thread!, "milestone", { title: threadName(thread!), event: "message_cancelled", text: tail(text, 600).text,
          operationIds: rows.filter(row => row.conversation_id === watch.conversation_id).map(row => row.id), asOf: at, source: "message.cancelled" }, `cancelled:${entry.id}`);
    })();
  }
  private archive(threadId: string) {
    this.store.db.prepare("UPDATE voice_watches SET state = 'disabled', last_status = 'archived' WHERE thread_id = ? AND state = 'active'").run(threadId);
    this.reloadWatchedIds();
  }
  /** Archived news is stale once the thread is back; the task returns to its live status. */
  private async unarchived(thread: Thread) {
    if (thread.deletedAt !== null) return;
    this.store.db.prepare("UPDATE voice_watches SET state = 'active', last_status = ? WHERE thread_id = ? AND last_status = 'archived'").run(thread.status, thread.id);
    this.reloadWatchedIds();
    const watches = await this.match(thread);
    if (!watches.length) return;
    const at = this.store.now();
    this.store.db.transaction(() => {
      for (const watch of watches) {
        this.store.db.prepare("UPDATE voice_inbox SET status = 'resolved', eligible = 0, updated_at = ? WHERE conversation_id = ? AND thread_id = ? AND kind = 'archived' AND status IN ('queued','offered','deferred')").run(at, watch.conversation_id, thread.id);
        this.add(watch, thread, "milestone", { title: threadName(thread), event: "unarchived", status: thread.status, asOf: thread.updatedAt, source: "thread.unarchived" }, `unarchived:${thread.updatedAt}`);
      }
    })();
    await this.reconcileThread(thread, undefined, undefined, false, false);
  }
  private async match(thread: Thread) {
    const db = this.store.db;
    const knownRoot = db.prepare("SELECT root_thread_id FROM voice_watches WHERE thread_id = ? LIMIT 1").get(thread.id) as Pick<WatchRow, "root_thread_id"> | undefined;
    const root = knownRoot?.root_thread_id ?? this.subtree.get(thread.id) ?? await this.root(thread);
    // Each conversation following this tree gets one cursor for the new child.
    const missing = db.prepare(`SELECT DISTINCT w.conversation_id FROM voice_watches w
      WHERE w.root_thread_id = ? AND w.state = 'active' AND NOT EXISTS (
        SELECT 1 FROM voice_watches child WHERE child.conversation_id = w.conversation_id AND child.thread_id = ?
      )`).all(root, thread.id);
    if (missing.length) {
      const [latest] = await this.bb.sdk.threads.events.list({ threadId: thread.id, order: "desc", limit: "1" });
      const at = this.store.now();
      db.prepare(`INSERT OR IGNORE INTO voice_watches
        (conversation_id, thread_id, root_thread_id, state, cursor_seq, created_at, updated_at)
        SELECT DISTINCT conversation_id, ?, ?, 'active', ?, ?, ? FROM voice_watches
        WHERE root_thread_id = ? AND state = 'active'`).run(thread.id, root, latest?.seq ?? 0, at, at, root);
    }
    const matches = db.prepare("SELECT * FROM voice_watches WHERE root_thread_id = ? AND state = 'active' AND thread_id = ?").all(root, thread.id) as WatchRow[];
    if (matches.length) this.watchedIds.add(thread.id);
    return matches;
  }
  private pending(watch: WatchRow, thread: Thread, interaction: Interaction, spec?: InteractionSpec) {
    if (interaction.status !== "pending" || !spec) return;
    // Approvals keep their native shape. Questions and Questions-plugin rounds carry the spoken form with options.
    const kind: InboxKind | null = spec.kind === "approval" ? "approval" : spec.kind === "question" || spec.kind === "round" ? "question" : null;
    if (kind) this.add(watch, thread, kind, spec.kind === "approval" ? interactionData(interaction) : spec, `interaction:${interaction.id}`, interaction.id);
  }
  private correlate(conversationId: string, threadId: string, endAt: number, terminal: boolean, outcome = "completed") {
    const rows = this.store.db.prepare("SELECT * FROM voice_operations WHERE conversation_id = ? AND target_thread_id = ? AND tool = 'message_thread' AND completed_at IS NULL AND created_at <= ? AND status IN ('queued','running')").all(conversationId, threadId, endAt) as OperationRow[];
    return rows.map(row => {
      const before = row.status === "queued" || (row.dispatched_at !== null && row.dispatched_at > endAt);
      const correlation = before ? "finished a turn while your message was still queued" : JSON.parse(row.args_json).mode === "steer" ? "finished the turn your steer joined" : "finished the turn that included your message";
      if (!before && terminal) {
        this.store.db.prepare("UPDATE voice_operations SET completed_at = ? WHERE id = ?").run(endAt, row.id);
        this.operations.finish(row.id, outcome === "failed" ? "failed" : outcome === "interrupted" ? "cancelled" : "succeeded", { correlation, turnOutcome: outcome });
      }
      return { operationId: row.id, correlation };
    });
  }
  // BB 0.43 caps one events.list page at 100 rows.
  private async eventsAfter(threadId: string, cursor: number): Promise<StoredEvent[]> {
    const all: StoredEvent[] = [];
    for (;;) {
      const page = await this.bb.sdk.threads.events.list({ threadId, afterSeq: String(cursor), order: "asc", limit: String(EVENT_PAGE) });
      if (!page.length) return all;
      all.push(...page); const next = page.at(-1)!.seq;
      if (next <= cursor) throw new Error("Thread event cursor did not advance");
      cursor = next;
      if (page.length < EVENT_PAGE) return all;
    }
  }
  /** The newest `count` events, newest first, read in pages of EVENT_PAGE. */
  private async latestEvents(threadId: string, count: number): Promise<StoredEvent[]> {
    const all: StoredEvent[] = [];
    let beforeSeq: number | undefined;
    while (all.length < count) {
      const page = await this.bb.sdk.threads.events.list({ threadId, order: "desc", limit: String(Math.min(EVENT_PAGE, count - all.length)), ...(beforeSeq === undefined ? {} : { beforeSeq: String(beforeSeq) }) });
      if (!page.length) break;
      all.push(...page); beforeSeq = page.at(-1)!.seq;
      if (page.length < EVENT_PAGE) break;
    }
    return all;
  }
  /**
   * `listInteractions` reads every interaction on the thread to create prompts and
   * resolve answered ones. Lifecycle events pass false: prompts arrive through
   * interaction.pending, and only the inbox's own open prompts are re-read, since
   * BB has no resolved event.
   */
  private async reconcileThread(thread: Thread, suppliedText?: string | null, suppliedError?: string | null, discovery = false, listInteractions = true) {
    const matches = await this.match(thread);
    if (!matches.length) return;
    if (this.store.db.prepare("SELECT 1 FROM voice_operations WHERE target_thread_id = ? AND tool = 'message_thread' AND status = 'unknown'").get(thread.id))
      await this.reconcileUnknown(thread.id);
    const output = suppliedText !== undefined ? suppliedText : (await this.bb.sdk.threads.output({ threadId: thread.id })).output;
    const interactions = listInteractions ? await this.bb.sdk.threads.interactions.list({ threadId: thread.id }) : [];
    const settled = listInteractions ? null : await this.settledInteractions(thread.id);
    // Described outside the transaction: a Questions-plugin round needs an RPC to read its questions.
    const described = new Map(await Promise.all(interactions.filter(i => i.status === "pending").map(async i => [i.id, await describeInteraction(this.bb, i)] as const)));
    for (const watch of matches) {
      const events = await this.eventsAfter(thread.id, watch.cursor_seq);
      this.store.db.transaction(() => {
        const ends = events.filter(e => e.type === "turn/completed");
        const lastEnd = ends.at(-1);
        const idle = thread.status === "idle", failed = thread.status === "error", archived = thread.archivedAt !== null;
        const queued = thread.queuedMessageCount > 0;
        let turnText: string | null = null;
        let previousText = watch.last_text;
        for (const event of events) {
          if ((event.type === "item/started" || event.type === "item/completed") && event.data.item.type === "agentMessage") turnText = event.data.item.text;
          if (event.type !== "turn/completed") continue;
          const latest = event.seq === lastEnd?.seq;
          const endedText = turnText ?? (latest && (idle || failed) ? output : null);
          const kind: InboxKind = event.data.status === "failed" ? "failed" : latest && queued ? "milestone" : "result";
          if (kind !== "milestone" || endedText !== previousText) {
            const correlations = this.correlate(watch.conversation_id, thread.id, event.createdAt, true, event.data.status);
            this.add(watch, thread, kind, { title: threadName(thread), ...tail(endedText), error: event.data.error?.message ?? (latest ? suppliedError ?? null : null),
              correlations, asOf: event.createdAt, queuedAtEnd: latest && idle ? thread.queuedMessageCount : null,
              outputMissing: endedText === null, source: turnText !== null ? "stored thread events" : "thread lifecycle and latest output" }, `turn:${event.seq}`);
          }
          previousText = endedText; turnText = null;
        }
        // Some lifecycle announcements have no stored turn boundary, including fast spawns.
        const kind: InboxKind | null = archived ? "archived" : failed && lastEnd?.data.status !== "failed" ? "failed" : idle && !lastEnd ? queued ? "milestone" : "result" : null;
        // A row first seen during recovery records its baseline silently. Only a later change is news.
        const firstObservation = discovery && watch.last_status === null;
        if (kind && !firstObservation && (watch.last_status !== thread.status || output !== watch.last_text || archived)
          && (kind !== "milestone" || output !== watch.last_text)) {
          const correlations = idle ? this.correlate(watch.conversation_id, thread.id, thread.updatedAt, true) : [];
          this.add(watch, thread, kind, { title: threadName(thread), ...tail(output), error: suppliedError ?? null,
            correlations, asOf: thread.updatedAt, source: "thread lifecycle" }, `state:${thread.updatedAt}:${kind}`);
        }
        const taskStatus = archived || (idle && lastEnd?.type === "turn/completed" && lastEnd.data.status === "interrupted") ? "stopped" : failed ? "failed" : idle && !queued ? "turn_ended" : "running";
        this.store.db.prepare("UPDATE voice_tasks SET status = ?, last_text = ?, follow_ups_queued = ?, updated_at = ? WHERE conversation_id = ? AND thread_id = ?").run(taskStatus, output, thread.queuedMessageCount, thread.updatedAt, watch.conversation_id, thread.id);
        for (const interaction of interactions) this.pending(watch, thread, interaction, described.get(interaction.id));
        const pending = new Set(interactions.filter(i => i.status === "pending").map(i => i.id));
        for (const item of this.store.inbox(watch.conversation_id)) if (item.thread_id === thread.id && item.interaction_id && (settled ? settled.has(item.interaction_id) : !pending.has(item.interaction_id)))
          this.store.db.prepare("UPDATE voice_inbox SET status = 'resolved', eligible = 0 WHERE id = ?").run(item.id);
        this.store.db.prepare("UPDATE voice_watches SET cursor_seq = ?, last_status = ?, last_text = ?, updated_at = ? WHERE conversation_id = ? AND thread_id = ?").run(events.at(-1)?.seq ?? watch.cursor_seq, thread.status, output, this.store.now(), watch.conversation_id, thread.id);
      })();
    }
    if (thread.archivedAt !== null) this.archive(thread.id);
  }
  /** The inbox's open prompts on a thread that BB no longer reports as pending. */
  private async settledInteractions(threadId: string) {
    const settled = new Set<string>();
    const open = new Set((this.store.db.prepare("SELECT DISTINCT interaction_id FROM voice_inbox WHERE thread_id = ? AND interaction_id IS NOT NULL AND status != 'resolved'").all(threadId) as { interaction_id: string }[]).map(row => row.interaction_id));
    for (const interactionId of open) {
      try { if ((await this.bb.sdk.threads.interactions.get({ threadId, interactionId })).status !== "pending") settled.add(interactionId); }
      catch (error) { this.bb.log.warn(`Live runtime could not re-read interaction ${interactionId} on ${threadId}: ${String(error)}`); }
    }
    return settled;
  }
  async reconcileUnknown(threadId?: string) {
    for (const row of this.store.db.prepare("SELECT * FROM voice_operations WHERE status IN ('unknown','queued') AND tool = 'message_thread' AND (? IS NULL OR target_thread_id = ?)").all(threadId ?? null, threadId ?? null) as OperationRow[]) {
      try {
      if (!row.target_thread_id || !row.body) continue;
      const queued = await this.bb.sdk.threads.queuedMessages.list({ threadId: row.target_thread_id });
      const matches = queued.filter(q => q.content.filter(p => p.type === "text").map(p => p.text).join("\n") === row.body && q.createdAt >= row.created_at);
      if (matches.length === 1) {
        if (row.status === "queued") continue;
        this.store.db.prepare("UPDATE voice_operations SET queued_message_id = ? WHERE id = ?").run(matches[0].id, row.id);
        this.operations.finish(row.id, "queued", { queuedMessageId: matches[0].id, reconciled: true }); continue;
      }
      const events = await this.latestEvents(row.target_thread_id, UNKNOWN_DELIVERY_WINDOW);
      const sent = events.filter(e => e.createdAt >= row.created_at && (e.type === "item/started" || e.type === "item/completed") && userMessageBody(e.data) === row.body);
      const distinct = new Set(sent.map(e => (e.data as { item: { id: string } }).item.id));
      if (distinct.size === 1) {
        this.store.db.prepare("UPDATE voice_operations SET dispatched_at = ? WHERE id = ?").run(Math.min(...sent.map(e => e.createdAt)), row.id);
        this.operations.finish(row.id, "running", { delivery: "sent", reconciled: true });
      }
      } catch (error) { this.bb.log.warn(`Live runtime delivery reconciliation failed for ${row.id}; receipt retained: ${String(error)}`); }
    }
  }
  prepareRecovery(conversationId?: string) {
    for (const task of this.store.tasks(conversationId)) if (task.status === "spawning" && !task.thread_id)
      this.store.db.prepare("UPDATE voice_tasks SET status = 'unknown', updated_at = ? WHERE op_id = ?").run(this.store.now(), task.op_id);
    const offers = this.store.db.prepare("SELECT * FROM voice_offers WHERE outcome = 'pending'").all() as OfferRow[];
    for (const offer of offers) if (!conversationId || offer.conversation_id === conversationId) this.close(offer.id, "not_delivered");
  }
  async recover(conversationId?: string) {
    this.prepareRecovery(conversationId);
    return this.reconcileRecovery(conversationId);
  }
  async reconcileRecovery(conversationId?: string) {
    return this.serial("recovery", async () => {
      const deliveries = this.store.db.prepare("SELECT DISTINCT target_thread_id AS id FROM voice_operations WHERE tool = 'message_thread' AND status IN ('unknown','queued') AND target_thread_id IS NOT NULL").all() as { id: string }[];
      for (const { id } of deliveries) await this.serial(id, () => this.reconcileUnknown(id));
      const active = this.store.watches(conversationId).filter(w => w.state === "active" && !w.thread_id.startsWith("spawn:"));
      const ids = new Set(active.map(w => w.thread_id));
      // Discover children created while the plugin was down, including hidden children.
      for (const id of new Set(active.map(w => w.root_thread_id))) {
        // An archived child that was never tracked is finished history, not an update.
        try { for (const child of await this.descendants(id)) if (!child.archivedAt || ids.has(child.id)) {
          if (this.activeRoots.has(id)) this.subtree.set(child.id, id);
          ids.add(child.id);
        } }
        catch (error) { this.bb.log.warn(`Live runtime child recovery failed for ${id}: ${String(error)}`); }
      }
      for (const id of ids) {
        try { await this.serial(id, async () => this.reconcileThread(await this.bb.sdk.threads.get({ threadId: id }), undefined, undefined, true)); }
        catch (error) { this.bb.log.warn(`Live runtime recovery failed for ${id}; cursor retained: ${String(error)}`); }
      }
    });
  }
  async refreshInteractions(conversationId: string) {
    for (const item of this.store.inbox(conversationId)) if (item.interaction_id && item.status !== "resolved") {
      const interaction = await this.bb.sdk.threads.interactions.get({ threadId: item.thread_id, interactionId: item.interaction_id });
      if (interaction.status !== "pending") this.store.db.prepare("UPDATE voice_inbox SET status = 'resolved', eligible = 0, updated_at = ? WHERE id = ?").run(this.store.now(), item.id);
    }
  }
  async refreshThread(threadId: string) {
    return this.serial(threadId, async () => this.reconcileThread(await this.bb.sdk.threads.get({ threadId })));
  }
  async descendants(threadId: string): Promise<Thread[]> {
    const result: Thread[] = [], pending = [threadId], seen = new Set(pending);
    while (pending.length) {
      const parentThreadId = pending.shift()!;
      for (const archived of [false, true]) for (let offset = 0; ; offset += 100) {
        const page = await this.bb.sdk.threads.list({ parentThreadId, includeHidden: true, archived, limit: 100, offset });
        for (const child of page) if (!seen.has(child.id)) { seen.add(child.id); pending.push(child.id); result.push(await this.bb.sdk.threads.get({ threadId: child.id })); }
        if (page.length < 100) break;
      }
    }
    return result;
  }
  next(conversationId: string, nonce: string) {
    return this.store.db.transaction(() => {
      if (this.store.db.prepare("SELECT 1 FROM voice_offers WHERE conversation_id = ? AND outcome = 'pending'").get(conversationId)) return null;
      const roots = new Set<string>(), items: InboxRow[] = [];
      const watches = this.store.watches(conversationId);
      const candidates = this.store.inbox(conversationId).filter(i => i.eligible && ["queued", "offered"].includes(i.status)
        && this.canDeliver(watches, i));
      candidates.sort((a, b) => Number(critical(b.kind)) - Number(critical(a.kind)) || a.created_at - b.created_at);
      for (const item of candidates) {
        if (roots.has(item.root_thread_id)) continue;
        roots.add(item.root_thread_id); items.push(item);
        if (items.length === 3) break;
      }
      if (!items.length) return null;
      // Non-critical child results share one root item. Critical rows remain separate for the next batch.
      const groups = items.map(item => ({ item, children: critical(item.kind) ? [] : candidates.filter(c => c.id !== item.id && c.root_thread_id === item.root_thread_id && !critical(c.kind)) }));
      const all = groups.flatMap(g => [g.item, ...g.children]);
      const offerId = randomUUID(), at = this.store.now();
      this.store.db.prepare("INSERT INTO voice_offers (id, conversation_id, call_nonce, item_ids_json, outcome, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)").run(offerId, conversationId, nonce, JSON.stringify(all.map(i => i.id)), at, at);
      const presented = (item: InboxRow) => ({ ...item, offered_before: !!this.store.db.prepare("SELECT 1 FROM voice_offers, json_each(item_ids_json) WHERE json_each.value = ? AND voice_offers.id != ?").get(item.id, offerId) });
      const result = groups.map(({ item, children }) => ({ ...presented(item), children: children.map(presented) }));
      for (const item of all) this.store.db.prepare("UPDATE voice_inbox SET status = 'offered', eligible = 0, updated_at = ? WHERE id = ?").run(at, item.id);
      return { offerId, items: result, asOf: at };
    })();
  }
  offer(id: string) { return this.store.db.prepare("SELECT * FROM voice_offers WHERE id = ?").get(id) as OfferRow | undefined; }
  close(id: string, outcome: OfferOutcome, responseId?: string) {
    return this.store.db.transaction(() => {
      const offer = this.offer(id);
      if (!offer || offer.outcome !== "pending") return false;
      this.store.db.prepare("UPDATE voice_offers SET outcome = ?, response_id = ?, updated_at = ? WHERE id = ?").run(outcome, responseId ?? null, this.store.now(), id);
      const ids = new Set<string>(JSON.parse(offer.item_ids_json));
      for (const item of this.store.inbox(offer.conversation_id)) if (ids.has(item.id) && item.status !== "resolved") {
        const status = outcome === "not_delivered" ? "queued" : critical(item.kind) ? "offered" : outcome === "delivered" ? "spoken" : outcome;
        this.store.db.prepare("UPDATE voice_inbox SET status = ?, eligible = ?, offer_count = offer_count + ?, updated_at = ? WHERE id = ?").run(status, outcome === "not_delivered" ? 1 : 0, outcome === "not_delivered" ? 1 : 0, this.store.now(), item.id);
      }
      return true;
    })();
  }
}

// Accept only native user-message items, never assistant quotes or tool output.
function userMessageBody(data: unknown): string | null {
  if (!data || typeof data !== "object" || !("item" in data)) return null;
  const item = data.item as { type?: string; content?: { type: string; text?: string }[] };
  if (item?.type !== "userMessage" || !Array.isArray(item.content)) return null;
  return item.content.filter(p => p.type === "text").map(p => p.text ?? "").join("\n");
}
