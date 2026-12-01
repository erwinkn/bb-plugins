import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { TreeStore } from "./builder";
import { withSize, type IngestState, type LogEntry, type MemoryKind, type MemoryMessage } from "./log";
import type { Usage } from "./summarizer";
import { LIMIT, VIEW_BYTES, bytes, emptyViews, type NodeRef, type ViewBounds, type Views } from "./tree";

/**
 * Append-only (bb.storage.migrate). A scope is one memory: one log, one tree, one mode (its role's). Its id is
 * "<owner plugin>:<key>": "initiatives:prj_…" for an Initiative's coordinator and discussion
 * threads, "chat-memory:<thread id>" for a thread the user turned memory on for.
 */
export const MIGRATIONS = [
  // hold: the owner holds automatic compaction (a paused Initiative).
  `CREATE TABLE scopes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'regular', compact_tokens INTEGER, hold INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  // state: current threads are read as they work; a retired one (no longer listed by the owner) is
  // read until it is quiet, then done. asked_at, asked_protocol: its last turn that asked for its
  // turn context, and the provider's protocol then. compacted_seq: the context snapshot compaction
  // last tried (READ_FAILED: reading it failed), compact_tries times (compact_error: the last one
  // failed); compacted_at: the last compaction that succeeded.
  `CREATE TABLE members (scope TEXT NOT NULL, thread_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('current', 'retired', 'done')), last_seq INTEGER NOT NULL DEFAULT 0, asked_at INTEGER, asked_protocol INTEGER, compacted_seq INTEGER, compact_tries INTEGER NOT NULL DEFAULT 0, compact_tried_at INTEGER, compact_error TEXT, compacted_at INTEGER, joined_at INTEGER NOT NULL, PRIMARY KEY (scope, thread_id))`,
  `CREATE INDEX members_thread ON members (thread_id, state)`,
  `CREATE TABLE log (scope TEXT NOT NULL, i INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, size INTEGER NOT NULL, at INTEGER NOT NULL, thread_id TEXT, seq INTEGER, PRIMARY KEY (scope, i))`,
  `CREATE TABLE nodes (scope TEXT NOT NULL, l INTEGER NOT NULL, i INTEGER NOT NULL, text TEXT NOT NULL, how TEXT NOT NULL, tries INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (scope, l, i))`,
  `CREATE TABLE trees (scope TEXT PRIMARY KEY, views TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, call_ms INTEGER NOT NULL DEFAULT 0, log_bytes INTEGER NOT NULL DEFAULT 0, nodes INTEGER NOT NULL DEFAULT 0, fallbacks INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // T153 (D487, D491): one row per thread replaces members (no longer read) and hold (no longer
  // read): the scope it writes to now (null: none) and the cursor of its BB events, plus its
  // compaction bookkeeping. A thread keeps the scope it is current in, else its latest one; a
  // personal memory the user turned off (not current) stays off. Its cursor is the furthest any of
  // its memberships read, so nothing it logged anywhere is logged again.
  `CREATE TABLE threads (thread_id TEXT PRIMARY KEY, scope TEXT, cursor INTEGER NOT NULL DEFAULT 0, compacted_seq INTEGER, compact_tries INTEGER NOT NULL DEFAULT 0, compact_tried_at INTEGER, compact_error TEXT, compacted_at INTEGER)`,
  `CREATE INDEX threads_scope ON threads (scope)`,
  `INSERT OR IGNORE INTO threads (thread_id, scope, cursor, compacted_seq, compact_tries, compact_tried_at, compact_error, compacted_at)
     SELECT m.thread_id, CASE WHEN m.state = 'current' OR m.scope NOT LIKE 'chat-memory:%' THEN m.scope END,
       (SELECT MAX(last_seq) FROM members WHERE thread_id = m.thread_id), m.compacted_seq, m.compact_tries, m.compact_tried_at, m.compact_error, m.compacted_at
     FROM members m ORDER BY CASE m.state WHEN 'current' THEN 0 ELSE 1 END, m.joined_at DESC`,
  `CREATE TABLE ingestion (thread_id TEXT PRIMARY KEY, scope TEXT NOT NULL, state TEXT NOT NULL)`,
  `ALTER TABLE log ADD COLUMN source_part INTEGER`,
  `ALTER TABLE log ADD COLUMN request_id TEXT`,
  `CREATE INDEX log_request ON log (scope, thread_id, request_id)`,
  // W568: the owner's priority for the scope's summarizer calls (higher first; an Adventure
  // coordinator's is 1). Older code ignores it.
  `ALTER TABLE scopes ADD COLUMN priority INTEGER NOT NULL DEFAULT 0`,
  // W571: a row's last event when it groups a run of tool uses (seq is the first). Older code
  // ignores it and zooms into the first use alone.
  `ALTER TABLE log ADD COLUMN end_seq INTEGER`,
  // W571: the number of tool uses such a row groups (review r2 P2).
  `ALTER TABLE log ADD COLUMN uses INTEGER`,
  // W587: of cost_usd, what calls paid on the OpenAI key directly, outside the Pooler.
  `ALTER TABLE trees ADD COLUMN direct_usd REAL NOT NULL DEFAULT 0`,
  `CREATE TABLE log_generations (scope TEXT PRIMARY KEY, generation TEXT NOT NULL)`,
  `CREATE TABLE expired_generations (generation TEXT PRIMARY KEY)`,
];

export const MEMORY_MODES = ["regular", "optchat"] as const;
export type MemoryMode = (typeof MEMORY_MODES)[number];

/**
 * R3: the owner of Adventure coordinator and private worker scopes. Personal scopes remain Regular.
 */
export const COORDINATOR_OWNER = "initiatives";
/** A scope's mode is its role's, never a choice: an Initiatives-owned memory is UniiChat, every other is Regular. */
export const modeOf = (owner: string): MemoryMode => (owner === COORDINATOR_OWNER ? "optchat" : "regular");
/**
 * W604: a scope's chat view bounds are its role's too. An Initiative worker's private scope,
 * "initiatives:<project>:worker:<n>" (Initiatives' workerMemoryKey), gets a worker's; every other
 * scope a coordinator's: an Initiative's own ("initiatives:<project>", its coordinators and
 * discussions) and a thread's personal memory ("chat-memory:<thread id>"). Reviewers and other
 * child threads have no memory scope.
 */
export const chatBounds = (scopeId: string): ViewBounds =>
  /^initiatives:[^:]+:worker:/.test(scopeId) ? VIEW_BYTES.workerChat : VIEW_BYTES.chat;

export interface Scope {
  id: string;
  owner: string;
  mode: MemoryMode;
  /** The scope's own compaction limit; null follows the setting. */
  compactTokens: number | null;
  /** Its summarizer calls go before those of every scope of lower priority (W568); 0 by default. */
  priority: number;
}
/** A thread chat memory has met: the memory it writes to now, and how far its BB events are logged. */
export interface MemoryThread {
  threadId: string;
  /** The scope its next completed turns go to; null once detached (its cursor stays). */
  scope: string | null;
  /** Its last BB event sequence logged: the end of its last completed turn copied. */
  cursor: number;
  compactedSeq: number | null;
  compactTries: number;
  compactTriedAt: number | null;
  compactError: string | null;
  compactedAt: number | null;
}
export interface TreeTotals {
  calls: number;
  tries: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number;
  /** W587: of costUsd, paid on the OpenAI key directly. */
  directUsd: number;
  callMs: number;
  /** Running counts, so the status never reads the history: the log's bytes, built nodes, fallbacks. */
  logBytes: number;
  nodes: number;
  fallbacks: number;
}

type Row = Record<string, unknown>;
const message = (row: Row): MemoryMessage => ({
  i: Number(row.i),
  kind: row.kind as MemoryKind,
  text: String(row.text),
  size: Number(row.size),
  at: Number(row.at),
  threadId: (row.thread_id as string | null) ?? null,
  seq: row.seq == null ? null : Number(row.seq),
  sourcePart: row.source_part == null ? null : Number(row.source_part),
  requestId: (row.request_id as string | null) ?? null,
  endSeq: row.end_seq == null ? null : Number(row.end_seq),
  uses: row.uses == null ? null : Number(row.uses),
});
const scope = (row: Row): Scope => ({
  id: String(row.id),
  owner: String(row.owner),
  mode: modeOf(String(row.owner)),
  compactTokens: row.compact_tokens == null ? null : Number(row.compact_tokens),
  priority: Number(row.priority ?? 0),
});
const thread = (row: Row): MemoryThread => ({
  threadId: String(row.thread_id),
  scope: (row.scope as string | null) ?? null,
  cursor: Number(row.cursor),
  compactedSeq: row.compacted_seq == null ? null : Number(row.compacted_seq),
  compactTries: Number(row.compact_tries ?? 0),
  compactTriedAt: row.compact_tried_at == null ? null : Number(row.compact_tried_at),
  compactError: row.compact_error == null ? null : String(row.compact_error),
  compactedAt: row.compacted_at == null ? null : Number(row.compacted_at),
});

/** compacted_seq when reading the thread's context size failed: no snapshot is known. */
export const READ_FAILED = -1;
export const COMPACT_UNSUPPORTED = -2;

/** The plugin's tables, on its one connection (BB closes it when the plugin stops). */
export class MemoryStore {
  private statements = new Map<string, Database.Statement>();
  private generations: Map<string, string>;
  constructor(readonly handle: Database.Database, readonly now: () => number = Date.now) {
    this.generations = new Map(handle.prepare("SELECT scope, generation FROM log_generations").raw().all() as [string, string][]);
  }
  private generation(scope: string) {
    return this.generations.get(scope) ?? scope;
  }

  inactiveSince(scope: string, cutoff: number) {
    return !!this.sql(`SELECT 1 FROM trees t JOIN scopes s ON s.id = t.scope
      WHERE s.id = ? AND s.updated_at <= ? AND t.updated_at <= ? AND t.log_bytes > 0`).get(scope, cutoff, cutoff);
  }

  /** Retire the log and nodes atomically. Even if the scope wakes before physical deletion
   * finishes, its new messages and tree use different primary keys. Keep its BB event cursor. */
  expire(scope: string, threadId: string) {
    const next = randomUUID(); // Logical scope names always contain a colon.
    this.transaction(() => {
      this.sql("INSERT INTO expired_generations VALUES (?)").run(this.generation(scope));
      this.sql("INSERT OR REPLACE INTO log_generations VALUES (?, ?)").run(scope, next);
      this.sql("DELETE FROM trees WHERE scope = ?").run(scope);
      const { skipped, unanswered, ...pending } = this.ingestion(threadId, scope);
      this.saveIngestion(threadId, scope, pending);
    });
    this.generations.set(scope, next);
  }

  /** At most one indexed batch per tick. The durable queue also survives reloads. */
  reclaimExpired(): boolean {
    const generation = this.sql("SELECT generation FROM expired_generations LIMIT 1").pluck().get();
    if (!generation) return false;
    for (const table of ["log", "nodes"]) {
      if (this.sql(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE scope = ? LIMIT 32)`).run(generation).changes) return true;
    }
    this.sql("DELETE FROM expired_generations WHERE generation = ?").run(generation);
    return true;
  }

  /** A prepared statement, prepared once. */
  private sql(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, (statement = this.handle.prepare(sql)));
    return statement;
  }
  transaction<T>(work: () => T): T {
    return this.handle.transaction(work)();
  }

  // Scopes and threads --------------------------------------------------------------------

  scope(id: string): Scope | null {
    const row = this.sql(`SELECT * FROM scopes WHERE id = ?`).get(id) as Row | undefined;
    return row ? scope(row) : null;
  }
  /**
   * R3: the mode column is no longer read; it only mirrors the role, for code that still reads it
   * (a rollback). Run at every start, so scopes an older version created in the meantime follow too.
   */
  alignModes() {
    this.sql(`UPDATE scopes SET mode = CASE WHEN owner = ? THEN 'optchat' ELSE 'regular' END WHERE mode != CASE WHEN owner = ? THEN 'optchat' ELSE 'regular' END`).run(COORDINATOR_OWNER, COORDINATOR_OWNER);
  }
  /** A new scope's column is written with the role's mode too. */
  ensureScope(id: string, owner: string) {
    const now = this.now();
    this.sql(`INSERT OR IGNORE INTO scopes (id, owner, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(id, owner, modeOf(owner), now, now);
  }
  savePriority(id: string, priority: number) {
    this.sql(`UPDATE scopes SET priority = ?, updated_at = ? WHERE id = ? AND priority != ?`).run(priority, this.now(), id, priority);
  }
  saveCompactTokens(id: string, compactTokens: number | null) {
    this.sql(`UPDATE scopes SET compact_tokens = ?, updated_at = ? WHERE id = ?`).run(compactTokens, this.now(), id);
  }
  thread(threadId: string): MemoryThread | null {
    const row = this.sql(`SELECT * FROM threads WHERE thread_id = ?`).get(threadId) as Row | undefined;
    return row ? thread(row) : null;
  }
  /** The scope a thread writes to now, if any. */
  scopeOf(threadId: string): Scope | null {
    const row = this.sql(`SELECT s.* FROM scopes s JOIN threads t ON t.scope = s.id WHERE t.thread_id = ?`).get(threadId) as Row | undefined;
    return row ? scope(row) : null;
  }
  /** The threads that write to a scope, in the order they were first met. */
  threadsOf(scopeId: string): MemoryThread[] {
    return (this.sql(`SELECT * FROM threads WHERE scope = ? ORDER BY rowid`).all(scopeId) as Row[]).map(thread);
  }
  /** Every thread that writes to a scope. */
  attachedThreads(): MemoryThread[] {
    return (this.sql(`SELECT * FROM threads WHERE scope IS NOT NULL ORDER BY rowid`).all() as Row[]).map(thread);
  }
  /**
   * D491: the thread writes to `scopeId` from its next completed turn on (null: to none). One write;
   * its cursor stays, so what it logged stays where it is and nothing is logged twice. A thread met
   * for the first time starts from its first event.
   */
  attach(threadId: string, scopeId: string | null) {
    this.sql(`INSERT INTO threads (thread_id, scope) VALUES (?, ?) ON CONFLICT (thread_id) DO UPDATE SET scope = excluded.scope`).run(threadId, scopeId);
  }
  /** attach, for a thread chat memory has never met: one it met keeps what it has (a detach stands). */
  attachNew(threadId: string, scopeId: string) {
    this.sql(`INSERT OR IGNORE INTO threads (thread_id, scope) VALUES (?, ?)`).run(threadId, scopeId);
  }
  /** BB no longer has the thread. */
  forget(threadId: string) {
    this.sql(`DELETE FROM threads WHERE thread_id = ?`).run(threadId);
  }
  /** A compaction of snapshot `seq` starts: the first try of a new snapshot, or one more. */
  compactTry(threadId: string, seq: number) {
    this.sql(`UPDATE threads SET compact_tries = CASE WHEN compacted_seq = ? THEN compact_tries + 1 ELSE 1 END, compacted_seq = ?, compact_tried_at = ? WHERE thread_id = ?`)
      .run(seq, seq, this.now(), threadId);
  }
  compactDone(threadId: string) {
    this.sql(`UPDATE threads SET compacted_at = ?, compact_error = NULL WHERE thread_id = ?`).run(this.now(), threadId);
  }
  compactFailed(threadId: string, error: string, unsupported = false) {
    this.sql(`UPDATE threads SET compact_error = ?, compacted_seq = CASE WHEN ? THEN ? ELSE compacted_seq END WHERE thread_id = ?`).run(error, Number(unsupported), COMPACT_UNSUPPORTED, threadId);
  }
  /** Its context size was read again after reads failed: that failure is over. Whether it was. */
  compactReadRecovered(threadId: string) {
    return this.sql(`UPDATE threads SET compacted_seq = NULL, compact_tries = 0, compact_error = NULL WHERE thread_id = ? AND compacted_seq = ?`).run(threadId, READ_FAILED).changes > 0;
  }
  /** Attached threads whose last compaction failed, fewer than `tries` times: the sweep tries them again (compaction decides whether and when: a UniiChat thread never compacts). */
  compactFailures(tries: number): string[] {
    return this.sql(`SELECT t.thread_id FROM threads t JOIN scopes s ON s.id = t.scope WHERE t.compact_error IS NOT NULL AND t.compacted_seq IS NOT ? AND t.compact_tries < ?`).pluck().all(COMPACT_UNSUPPORTED, tries) as string[];
  }

  // The log --------------------------------------------------------------------------

  count(scopeId: string) {
    return Number((this.sql(`SELECT COALESCE(MAX(i) + 1, 0) AS n FROM log WHERE scope = ?`).get(this.generation(scopeId)) as Row).n);
  }
  message(scopeId: string, i: number): MemoryMessage | null {
    const row = this.sql(`SELECT * FROM log WHERE scope = ? AND i = ?`).get(this.generation(scopeId), i) as Row | undefined;
    return row ? message(row) : null;
  }
  messages(scopeId: string, from = 0, to = Number.MAX_SAFE_INTEGER): MemoryMessage[] {
    return (this.sql(`SELECT * FROM log WHERE scope = ? AND i >= ? AND i < ? ORDER BY i`).all(this.generation(scopeId), from, to) as Row[]).map(message);
  }
  /** Where the messages before `cut` that fit in `budget` bytes together begin, counting back from `cut`. */
  tailStart(scopeId: string, cut: number, budget: number) {
    let start = cut;
    let total = 0;
    for (const row of this.sql(`SELECT i, size FROM log WHERE scope = ? AND i < ? ORDER BY i DESC`).iterate(this.generation(scopeId), cut) as IterableIterator<Row>) {
      total += Number(row.size);
      if (total > budget) break;
      start = Number(row.i);
    }
    return start;
  }
  /**
   * D487: append a thread's completed turns, read through event `through`, to the scope it writes
   * to now, and move its cursor there, in one transaction. What the cursor has passed meanwhile is
   * left out, so a message is logged exactly once. Null, and nothing moves, once it writes to none.
   */
  append(threadId: string, entries: readonly LogEntry[], through: number, acceptedPending = false): { scope: string; appended: number } | null {
    return this.transaction(() => {
      const t = this.thread(threadId);
      if (!t?.scope) return null;
      let i = this.count(t.scope);
      let size = 0;
      const insert = this.sql(`INSERT INTO log (scope, i, kind, text, size, at, thread_id, seq, source_part, request_id, end_seq, uses) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const fresh = acceptedPending ? entries : entries.filter((e) => (e.seq ?? 0) > t.cursor);
      for (const entry of fresh) {
        const m = withSize(entry, i++);
        insert.run(this.generation(t.scope), m.i, m.kind, m.text, m.size, m.at, m.threadId, m.seq, m.sourcePart ?? null, m.requestId ?? null, m.endSeq ?? null, m.uses ?? null);
        size += m.size;
      }
      if (size) {
        this.ensureTree(t.scope);
        this.sql(`UPDATE trees SET log_bytes = log_bytes + ?, updated_at = ? WHERE scope = ?`).run(size, this.now(), t.scope);
      }
      this.sql(`UPDATE threads SET cursor = ? WHERE thread_id = ? AND cursor < ?`).run(through, threadId, through);
      return { scope: t.scope, appended: fresh.length };
    });
  }

  leavesBuilt(scopeId: string) {
    return Number(this.sql(`SELECT COUNT(*) FROM nodes WHERE scope = ? AND l = 0`).pluck().get(this.generation(scopeId)));
  }
  /**
   * The thread's ingestion state in `scope`. A thread moved to another scope starts it afresh: the
   * requests it read but has not seen accepted stay out of the new scope (D491). W571: except
   * `modern`, a fact of the thread's provider, not of a scope. Forgetting it would buffer the tool
   * uses past a parked cursor as legacy events and move the cursor past them unlogged. And
   * `through`: the requests of a parked range were read in the old scope and stay out too.
   */
  ingestion(threadId: string, scope: string): IngestState {
    const row = this.sql(`SELECT scope, state FROM ingestion WHERE thread_id = ?`).get(threadId) as { scope: string; state: string } | undefined;
    if (!row) return {pending: [], modern: false};
    const state = JSON.parse(row.state) as IngestState;
    return row.scope === scope ? state : {pending: [], modern: state.modern, ...(state.through !== undefined && {through: state.through})};
  }
  saveIngestion(threadId: string, scope: string, state: IngestState) {
    this.sql(`INSERT INTO ingestion VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET scope = excluded.scope, state = excluded.state`).run(threadId, scope, JSON.stringify(state));
  }
  /** First historical message from the incoming request, if its acceptance was logged before the turn asked for its context. */
  requestCut(scope: string, threadId: string, requestId: string, legacySeq?: number) {
    const exact = this.sql(`SELECT MIN(i) FROM log WHERE scope = ? AND thread_id = ? AND request_id = ?`).pluck().get(this.generation(scope), threadId, requestId) as number | null;
    if (exact !== null) return exact;
    // D565: a resend skipped as identical has no row; its cut was saved when it was accepted.
    const skipped = this.ingestion(threadId, scope).skipped?.find((s) => s.requestId === requestId);
    if (skipped) return skipped.cut;
    if (legacySeq === undefined) return null;
    // Old rows have no acceptance identity. Only an exact non-retry source event is safe.
    return this.sql(`SELECT MIN(i) FROM log WHERE scope = ? AND thread_id = ? AND request_id IS NULL AND seq = ?`).pluck().get(this.generation(scope), threadId, legacySeq) as number | null;
  }

  // The tree -------------------------------------------------------------------------

  /** A built node's text, by its primary key: views and zooms read nodes one by one, never the tree. */
  node(scopeId: string, l: number, i: number) {
    const text = this.sql(`SELECT text FROM nodes WHERE scope = ? AND l = ? AND i = ?`).pluck().get(this.generation(scopeId), l, i) as string | undefined;
    return text ?? null;
  }
  views(scopeId: string): Views {
    const row = this.sql(`SELECT views FROM trees WHERE scope = ?`).get(scopeId) as Row | undefined;
    if (!row) return emptyViews();
    const v = JSON.parse(String(row.views)) as Views;
    return { fed: v.fed, chat: v.chat as NodeRef[], merging: v.merging, compaction: v.compaction as NodeRef[] };
  }
  totals(scopeId: string): TreeTotals {
    const row = this.sql(`SELECT * FROM trees WHERE scope = ?`).get(scopeId) as Row | undefined;
    return {
      calls: Number(row?.calls ?? 0),
      tries: Number(row?.tries ?? 0),
      inputTokens: Number(row?.input_tokens ?? 0),
      cachedTokens: Number(row?.cached_tokens ?? 0),
      outputTokens: Number(row?.output_tokens ?? 0),
      reasoningTokens: Number(row?.reasoning_tokens ?? 0),
      costUsd: Number(row?.cost_usd ?? 0),
      directUsd: Number(row?.direct_usd ?? 0),
      callMs: Number(row?.call_ms ?? 0),
      logBytes: Number(row?.log_bytes ?? 0),
      nodes: Number(row?.nodes ?? 0),
      fallbacks: Number(row?.fallbacks ?? 0),
    };
  }
  private ensureTree(scopeId: string) {
    this.sql(`INSERT OR IGNORE INTO trees (scope, views, updated_at) VALUES (?, ?, ?)`).run(scopeId, JSON.stringify(emptyViews()), this.now());
  }

  /** The builder's store for one scope. */
  tree(scopeId: string): TreeStore {
    const ensure = () => this.ensureTree(scopeId);
    return {
      messageCount: () => this.count(scopeId),
      message: (i) => this.message(scopeId, i),
      node: (l, i) => this.node(scopeId, l, i),
      built: (l, from, to) => (this.sql(`SELECT i FROM nodes WHERE scope = ? AND l = ? AND i >= ? AND i < ? ORDER BY i`).pluck().all(this.generation(scopeId), l, from, to) as number[]).map(Number),
      saveNode: (l, i, text, how, tries) => {
        if (bytes(text) > LIMIT) throw new Error(`Memory node exceeds the ${LIMIT}-byte storage cap`);
        this.transaction(() => {
          const added = this.sql(`INSERT OR IGNORE INTO nodes (scope, l, i, text, how, tries, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(this.generation(scopeId), l, i, text, how, tries, this.now());
          if (!added.changes) return;
          ensure();
          this.sql(`UPDATE trees SET nodes = nodes + 1, fallbacks = fallbacks + ? WHERE scope = ?`).run(how === "fallback" ? 1 : 0, scopeId);
        });
      },
      saveViews: (views) => {
        ensure();
        this.sql(`UPDATE trees SET views = ?, updated_at = ? WHERE scope = ?`).run(JSON.stringify(views), this.now(), scopeId);
      },
      recordCall: ({ usage, cost, direct = 0, ms, tries }: { usage: Usage; cost: number; direct?: number; ms: number; tries: number }) => {
        ensure();
        this.sql(`UPDATE trees SET calls = calls + 1, tries = tries + ?, input_tokens = input_tokens + ?, cached_tokens = cached_tokens + ?, output_tokens = output_tokens + ?, reasoning_tokens = reasoning_tokens + ?, cost_usd = cost_usd + ?, direct_usd = direct_usd + ?, call_ms = call_ms + ?, updated_at = ? WHERE scope = ?`)
          .run(tries, usage.input, usage.cached, usage.output, usage.reasoning, cost, direct, ms, this.now(), scopeId);
      },
    };
  }
}
