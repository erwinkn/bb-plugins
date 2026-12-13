import type Database from "better-sqlite3";
import type { WatchState } from "./watch-state";

export const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS pr_watches (
    url TEXT NOT NULL,
    watcher_thread_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    state TEXT,
    muted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (url, watcher_thread_id)
  )`,
  `CREATE INDEX IF NOT EXISTS pr_watches_thread ON pr_watches(watcher_thread_id)`,
  `CREATE INDEX IF NOT EXISTS pr_watches_active ON pr_watches(muted, updated_at)`,
  `CREATE TABLE IF NOT EXISTS pr_nodes (
    url TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS pr_wakes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    watcher_thread_id TEXT NOT NULL,
    message TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    sent_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS pr_wakes_pending ON pr_wakes(status, id)`,
];

export interface WatchRow {
  rowid: number;
  url: string;
  watcher_thread_id: string;
  repo: string;
  number: number;
  state: string | null;
  muted: number;
  created_at: number;
  updated_at: number;
}

export interface PendingWakeRow {
  id: number;
  url: string;
  watcher_thread_id: string;
  message: string;
  attempts: number;
}

export interface WatchSummary {
  url: string;
  watcherThreadId: string;
  repo: string;
  number: number;
  muted: boolean;
  ended: "MERGED" | "CLOSED" | null;
  title: string | null;
  isDraft: boolean | null;
  head: string | null;
  passed: boolean | null;
  failing: string[];
  mergeable: "mergeable" | "conflicting" | "unknown" | null;
  lastReadAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export function parseStoredState(raw: string | null): WatchState | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as WatchState;
  } catch {
    return null;
  }
}

export function rowToSummary(row: WatchRow): WatchSummary {
  const parsed = parseStoredState(row.state);
  return {
    url: row.url,
    watcherThreadId: row.watcher_thread_id,
    repo: row.repo,
    number: row.number,
    muted: row.muted !== 0,
    ended: parsed?.ended ?? null,
    title: parsed?.title ?? null,
    isDraft: parsed ? parsed.isDraft : null,
    head: parsed?.head ?? null,
    passed: parsed ? parsed.passed : null,
    failing: parsed?.failing ?? [],
    mergeable: parsed?.mergeable ?? null,
    lastReadAt: parsed?.readAt ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PrWatchStore {
  constructor(private readonly db: Database.Database) {}

  upsertWatch(input: {
    url: string;
    watcherThreadId: string;
    repo: string;
    number: number;
    now: number;
  }): WatchRow {
    this.db
      .prepare(
        `INSERT INTO pr_watches (url, watcher_thread_id, repo, number, state, muted, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 0, ?, ?)
         ON CONFLICT(url, watcher_thread_id) DO UPDATE SET
           muted = 0,
           state = CASE WHEN pr_watches.muted = 1 THEN NULL ELSE pr_watches.state END,
           updated_at = CASE WHEN pr_watches.muted = 1 THEN MAX(pr_watches.updated_at + 1, excluded.updated_at) ELSE excluded.updated_at END`,
      )
      .run(input.url, input.watcherThreadId, input.repo, input.number, input.now, input.now);
    return this.getWatch(input.url, input.watcherThreadId)!;
  }

  getWatch(url: string, watcherThreadId: string): WatchRow | null {
    const row = this.db
      .prepare<[string, string], WatchRow>(
        "SELECT rowid, * FROM pr_watches WHERE url = ? AND watcher_thread_id = ?",
      )
      .get(url, watcherThreadId);
    return row ?? null;
  }

  unwatch(url: string, watcherThreadId: string): boolean {
    return this.db.transaction(() => {
      const deleted = this.db
        .prepare("DELETE FROM pr_watches WHERE url = ? AND watcher_thread_id = ?")
        .run(url, watcherThreadId).changes;
      this.db
        .prepare("DELETE FROM pr_wakes WHERE url = ? AND watcher_thread_id = ? AND status = 'pending'")
        .run(url, watcherThreadId);
      return deleted > 0;
    })();
  }

  cleanupThread(watcherThreadId: string): number {
    return this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM pr_wakes WHERE watcher_thread_id = ? AND status = 'pending'")
        .run(watcherThreadId);
      return this.db
        .prepare("DELETE FROM pr_watches WHERE watcher_thread_id = ?")
        .run(watcherThreadId).changes;
    })();
  }

  listWatches(options: { threadId?: string; includeMuted?: boolean } = {}): WatchRow[] {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (options.threadId) {
      conditions.push("watcher_thread_id = ?");
      params.push(options.threadId);
    }
    if (!options.includeMuted) {
      conditions.push("muted = 0");
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT rowid, * FROM pr_watches ${where} ORDER BY updated_at DESC, url ASC`)
      .all(...params) as WatchRow[];
  }

  listDueWatches(cutoffMs: number, urls?: readonly string[]): WatchRow[] {
    if (urls && urls.length > 0) {
      const placeholders = urls.map(() => "?").join(", ");
      return this.db
        .prepare(
          `SELECT rowid, * FROM pr_watches
           WHERE muted = 0 AND url IN (${placeholders})
           ORDER BY updated_at ASC`,
        )
        .all(...urls) as WatchRow[];
    }
    return this.db
      .prepare<[number], WatchRow>(
        `SELECT rowid, * FROM pr_watches
         WHERE muted = 0
           AND coalesce(json_extract(state, '$.ended'), '') = ''
           AND coalesce(json_extract(state, '$.readAt'), 0) <= ?
         ORDER BY updated_at ASC`,
      )
      .all(cutoffMs);
  }

  getNodeId(url: string): string | null {
    const row = this.db
      .prepare<[string], { node_id: string }>("SELECT node_id FROM pr_nodes WHERE url = ?")
      .get(url);
    return row?.node_id ?? null;
  }

  setNodeId(url: string, nodeId: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO pr_nodes (url, node_id, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET node_id = excluded.node_id, updated_at = excluded.updated_at`,
      )
      .run(url, nodeId, now);
  }

  deleteNodeId(url: string): void {
    this.db.prepare("DELETE FROM pr_nodes WHERE url = ?").run(url);
  }

  applyPollResult(input: {
    rowid: number;
    expectedUpdatedAt: number;
    url: string;
    watcherThreadId: string;
    state: WatchState;
    mute: boolean;
    wakeMessage: string | null;
    now: number;
  }): boolean {
    return this.db.transaction(() => {
      const nextUpdatedAt = Math.max(input.expectedUpdatedAt + 1, input.now);
      const updated = this.db
        .prepare(
          `UPDATE pr_watches
           SET state = ?, muted = ?, updated_at = ?
           WHERE rowid = ? AND url = ? AND watcher_thread_id = ? AND muted = 0 AND updated_at = ?`,
        )
        .run(
          JSON.stringify(input.state),
          input.mute ? 1 : 0,
          nextUpdatedAt,
          input.rowid,
          input.url,
          input.watcherThreadId,
          input.expectedUpdatedAt,
        ).changes;
      if (!updated) return false;
      if (input.wakeMessage) {
        this.db
          .prepare(
            `INSERT INTO pr_wakes (url, watcher_thread_id, message, status, attempts, created_at)
             VALUES (?, ?, ?, 'pending', 0, ?)`,
          )
          .run(input.url, input.watcherThreadId, input.wakeMessage, input.now);
      }
      return true;
    })();
  }

  listPendingWakes(limit = 100): PendingWakeRow[] {
    return this.db
      .prepare<[number], PendingWakeRow>(
        `SELECT id, url, watcher_thread_id, message, attempts
         FROM pr_wakes
         WHERE status = 'pending'
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(limit);
  }

  isWakePending(id: number): boolean {
    return (
      this.db
        .prepare<[number], { one: number }>(
          "SELECT 1 AS one FROM pr_wakes WHERE id = ? AND status = 'pending'",
        )
        .get(id) !== undefined
    );
  }

  markWakeSent(id: number, now: number): void {
    this.db
      .prepare("UPDATE pr_wakes SET status = 'sent', sent_at = ? WHERE id = ?")
      .run(now, id);
  }

  recordWakeFailure(id: number, maxAttempts = 5): void {
    this.db
      .prepare(
        `UPDATE pr_wakes
         SET attempts = attempts + 1,
             status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END
         WHERE id = ?`,
      )
      .run(maxAttempts, id);
  }

  pruneOldWakes(beforeMs: number): number {
    return this.db
      .prepare("DELETE FROM pr_wakes WHERE status IN ('sent', 'failed') AND created_at < ?")
      .run(beforeMs).changes;
  }

  transaction<T>(work: () => T): T {
    return this.db.transaction(work)();
  }
}
