import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { GithubGraphQlError, githubGraphQl, type GraphQl } from "./github";
import { parsePrRef } from "./pr-ref";
import { PrWatchStore, parseStoredState, rowToSummary, type WatchRow, type WatchSummary } from "./store";
import {
  CHECK_PAGES,
  CHECKS_PAGE_QUERY,
  POLL_MIN_AGE_MS,
  PR_ID_QUERY,
  WATCH_PAGE,
  baselineState,
  diffWatch,
  formatWakeMessage,
  latestRuns,
  nextCursor,
  parseChecks,
  parseWatch,
  watchQuery,
  type WatchFacts,
} from "./watch-state";

export interface PollReport {
  polledPrs: number;
  wakesQueued: number;
  wakesSent: number;
  wakesFailed: number;
}

export interface PrWatchServiceDeps {
  sdk: BbPluginApi["sdk"];
  log: BbPluginApi["log"];
  graph?: GraphQl;
  now?: () => number;
}

const NODE_LOOKUP_TIMEOUT_MS = 15_000;
const BATCH_QUERY_TIMEOUT_MS = 30_000;
const CHECKS_PAGE_TIMEOUT_MS = 15_000;
const WAKE_RETENTION_MS = 7 * 24 * 60 * 60_000;

export class PrWatchService {
  private readonly graph: GraphQl;
  private readonly now: () => number;
  private activePoll: Promise<PollReport> | null = null;
  private activePollScope: "all" | "subset" | null = null;
  private disposed = false;

  constructor(
    private readonly store: PrWatchStore,
    private readonly deps: PrWatchServiceDeps,
  ) {
    this.graph = deps.graph ?? githubGraphQl();
    this.now = deps.now ?? (() => Date.now());
  }

  dispose(): void {
    this.disposed = true;
  }

  watch(prRef: string, threadId: string): WatchSummary {
    const parsed = parsePrRef(prRef);
    if (!parsed) {
      throw new Error("Expected a GitHub PR URL (https://github.com/owner/repo/pull/123) or owner/repo#123.");
    }
    const row = this.store.upsertWatch({
      url: parsed.url,
      watcherThreadId: threadId,
      repo: parsed.repo,
      number: parsed.number,
      now: this.now(),
    });
    // Non-blocking baseline fetch so RPC/tool calls return immediately.
    void this.poll({ urls: [parsed.url], force: true }).catch((error) => {
      this.deps.log.warn(`Baseline poll failed for ${parsed.url}: ${String(error)}`);
    });
    return rowToSummary(row);
  }

  unwatch(prRef: string, threadId: string): { url: string; removed: boolean } {
    const parsed = parsePrRef(prRef);
    if (!parsed) {
      throw new Error("Expected a GitHub PR URL (https://github.com/owner/repo/pull/123) or owner/repo#123.");
    }
    const removed = this.store.unwatch(parsed.url, threadId);
    return { url: parsed.url, removed };
  }

  list(options: { threadId?: string; includeMuted?: boolean } = {}): WatchSummary[] {
    return this.store.listWatches(options).map(rowToSummary);
  }

  cleanupThread(threadId: string): number {
    return this.store.cleanupThread(threadId);
  }

  async poll(options: { urls?: readonly string[]; force?: boolean } = {}): Promise<PollReport> {
    if (this.disposed) return { polledPrs: 0, wakesQueued: 0, wakesSent: 0, wakesFailed: 0 };
    const scope: "all" | "subset" = options.urls?.length ? "subset" : "all";
    while (this.activePoll) {
      if (!options.force && scope === "all" && this.activePollScope === "all") return this.activePoll;
      await this.activePoll.catch(() => {});
      if (this.disposed) return { polledPrs: 0, wakesQueued: 0, wakesSent: 0, wakesFailed: 0 };
    }
    const run = this.runPoll(options).finally(() => {
      if (this.activePoll === run) {
        this.activePoll = null;
        this.activePollScope = null;
      }
    });
    this.activePoll = run;
    this.activePollScope = scope;
    return run;
  }

  private async queryBatch(
    resolved: ReadonlyArray<{ url: string; nodeId: string; rows: WatchRow[] }>,
  ): Promise<Array<{ item: { url: string; nodeId: string; rows: WatchRow[] }; node: unknown; login: string | null }>> {
    try {
      const data = (await this.graph(
        watchQuery(resolved.length),
        Object.fromEntries(resolved.map((item, i) => [`i${i}`, item.nodeId])),
        BATCH_QUERY_TIMEOUT_MS,
        { allowPartial: true },
      )) as Record<string, unknown> & { viewer?: { login?: string } };
      const login = typeof data.viewer?.login === "string" ? data.viewer.login : null;
      return resolved.map((item, index) => ({ item, node: data[`p${index}`], login }));
    } catch (error) {
      this.deps.log.warn(`PR watch batch query failed (${resolved.length} PRs): ${String(error)}`);
      if (
        resolved.length <= 1 ||
        (error instanceof GithubGraphQlError &&
          (error.kind === "auth" || error.kind === "rate-limit" || error.kind === "timeout" || error.kind === "network"))
      ) {
        return [];
      }
      // Fall back per-PR only for non-global GraphQL/HTTP batch errors so one bad PR cannot stall the rest.
      const results: Array<{ item: { url: string; nodeId: string; rows: WatchRow[] }; node: unknown; login: string | null }> = [];
      for (const item of resolved) {
        if (this.disposed) break;
        try {
          const single = (await this.graph(
            watchQuery(1),
            { i0: item.nodeId },
            NODE_LOOKUP_TIMEOUT_MS,
            { allowPartial: true },
          )) as Record<string, unknown> & { viewer?: { login?: string } };
          const login = typeof single.viewer?.login === "string" ? single.viewer.login : null;
          results.push({ item, node: single.p0, login });
        } catch (itemError) {
          this.deps.log.warn(`PR watch single query failed for ${item.url}: ${String(itemError)}`);
          if (
            itemError instanceof GithubGraphQlError &&
            (itemError.kind === "auth" ||
              itemError.kind === "rate-limit" ||
              itemError.kind === "timeout" ||
              itemError.kind === "network")
          ) {
            break;
          }
        }
      }
      return results;
    }
  }

  private async runPoll(options: { urls?: readonly string[]; force?: boolean }): Promise<PollReport> {
    const report: PollReport = { polledPrs: 0, wakesQueued: 0, wakesSent: 0, wakesFailed: 0 };
    const cutoff = options.force ? Number.MAX_SAFE_INTEGER : this.now() - POLL_MIN_AGE_MS;
    const due = this.store.listDueWatches(cutoff, options.urls);
    // Group rows by canonical PR URL so multiple threads watching the same PR cost one GraphQL node.
    const byUrl = new Map<string, WatchRow[]>();
    for (const row of due) {
      const list = byUrl.get(row.url);
      if (list) list.push(row);
      else byUrl.set(row.url, [row]);
    }

    const entries = [...byUrl.entries()];
    for (let offset = 0; offset < entries.length && !this.disposed; offset += WATCH_PAGE) {
      const batch = entries.slice(offset, offset + WATCH_PAGE);
      const resolved: Array<{ url: string; nodeId: string; rows: WatchRow[] }> = [];
      for (const [url, rows] of batch) {
        if (this.disposed) break;
        let nodeId = this.store.getNodeId(url);
        if (!nodeId) {
          const parsed = parsePrRef(url);
          if (!parsed) continue;
          try {
            const data = (await this.graph(
              PR_ID_QUERY,
              { owner: parsed.owner, name: parsed.name, number: parsed.number },
              NODE_LOOKUP_TIMEOUT_MS,
            )) as { repository?: { pullRequest?: { id?: string } | null } | null };
            nodeId = data.repository?.pullRequest?.id ?? null;
            if (nodeId && !this.disposed) this.store.setNodeId(url, nodeId, this.now());
          } catch (error) {
            this.deps.log.warn(`PR node lookup failed for ${url}: ${String(error)}`);
            if (
              error instanceof GithubGraphQlError &&
              (error.kind === "auth" ||
                error.kind === "rate-limit" ||
                error.kind === "timeout" ||
                error.kind === "network")
            ) {
              break;
            }
          }
        }
        if (nodeId) resolved.push({ url, nodeId, rows });
      }
      if (resolved.length === 0 || this.disposed) continue;

      const polled = await this.queryBatch(resolved);
      if (this.disposed) break;

      for (const { item, node, login } of polled) {
        if (this.disposed) break;
        let facts = parseWatch(node);
        if (!facts) {
          // Evict stale/deleted node id so a future poll can re-resolve or skip cleanly.
          this.store.deleteNodeId(item.url);
          continue;
        }
        facts = await this.readExtraCheckPages(item.nodeId, facts);
        if (this.disposed) break;
        report.polledPrs += 1;

        const now = this.now();
        for (const row of item.rows) {
          const prev = parseStoredState(row.state);
          const result = prev
            ? diffWatch(prev, facts, {
                now,
                login,
                repoHasChecks: Boolean(prev.hadChecks) || prev.passed || prev.failing.length > 0,
              })
            : { state: baselineState(facts, now), changes: [], capped: false };
          const ended = result.state.ended !== null;
          const wakeMessage =
            result.changes.length > 0
              ? formatWakeMessage(
                  { url: row.url, repo: row.repo, number: row.number, title: facts.title },
                  result.changes,
                )
              : null;
          const applied = this.store.applyPollResult({
            rowid: row.rowid,
            expectedUpdatedAt: row.updated_at,
            url: row.url,
            watcherThreadId: row.watcher_thread_id,
            state: result.state,
            mute: ended,
            wakeMessage,
            now,
          });
          if (applied && wakeMessage) report.wakesQueued += 1;
        }
      }
    }

    await this.flushWakes(report);
    if (!this.disposed) this.store.pruneOldWakes(this.now() - WAKE_RETENTION_MS);
    return report;
  }

  private async readExtraCheckPages(nodeId: string, initial: WatchFacts): Promise<WatchFacts> {
    if (!initial.more?.cursor) return initial;
    const allChecks = [...initial.checks];
    let cursor: string | null = initial.more.cursor;
    let page = 1;
    while (cursor && page < CHECK_PAGES && !this.disposed) {
      page += 1;
      try {
        const extra = (await this.graph(
          CHECKS_PAGE_QUERY,
          { id: nodeId, after: cursor },
          CHECKS_PAGE_TIMEOUT_MS,
        )) as { node?: { headRefOid?: string; commits?: { nodes?: Array<{ commit?: { statusCheckRollup?: { contexts?: unknown } } }> } } };
        if (extra.node?.headRefOid !== initial.head) break;
        const contexts = extra.node?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
        allChecks.push(...parseChecks(contexts));
        cursor = nextCursor(contexts);
      } catch (error) {
        this.deps.log.warn(`Extra check page fetch failed for ${nodeId}: ${String(error)}`);
        break;
      }
    }
    return {
      ...initial,
      checks: latestRuns(allChecks),
      ...(cursor ? { more: { rollup: initial.more.rollup, cursor } } : { more: undefined }),
    };
  }

  private async flushWakes(report: PollReport): Promise<void> {
    const wakes = this.store.listPendingWakes(100);
    for (const wake of wakes) {
      if (this.disposed) return;
      try {
        const alive = await this.isThreadAlive(wake.watcher_thread_id);
        if (!alive) {
          this.store.cleanupThread(wake.watcher_thread_id);
          continue;
        }
        // Re-check right before send in case unwatch() removed this wake mid-flush.
        if (!this.store.isWakePending(wake.id)) continue;
        await this.deps.sdk.threads.send({
          threadId: wake.watcher_thread_id,
          mode: "queue-if-active",
          input: [{ type: "text", text: wake.message, mentions: [] }],
        });
        this.store.markWakeSent(wake.id, this.now());
        report.wakesSent += 1;
      } catch (error) {
        this.deps.log.warn(`PR wake ${wake.id} to ${wake.watcher_thread_id} failed: ${String(error)}`);
        this.store.recordWakeFailure(wake.id);
        report.wakesFailed += 1;
      }
    }
  }

  private async isThreadAlive(threadId: string): Promise<boolean> {
    try {
      const thread = await this.deps.sdk.threads.get({ threadId });
      return thread.archivedAt === null && thread.deletedAt === null;
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status;
      if (status === 404) return false;
      // On transient/unexpected lookup errors, let threads.send try or fail cleanly.
      return true;
    }
  }
}
