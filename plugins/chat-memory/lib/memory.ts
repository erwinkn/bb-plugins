import { createHash, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { z } from "zod";
import { TreeBuilder, type BuilderStatus } from "./builder";
import { readStable, type ListEvents } from "./ingest";
import { SKIPPED_KEPT, UNAVAILABLE, stableEntries, type EventRow, type MemoryMessage } from "./log";
import { COMPACTION_PROMPT, messageText, stamp, turnMessage, turnSystem } from "./prompt";
import { FairPermits } from "./permits";
import type { Settings } from "./settings";
import { MemoryStore, chatBounds, modeOf, type MemoryMode, type Scope } from "./store";
import type { Summarizer } from "./summarizer";
import { NodeCache, children, end, label, nodeAt, pendingLine, renderLine, start, viewBytes } from "./tree";
import { CEILING_BYTES, turnBytes, turnView } from "./turn";
import { originalEvidence, type EvidenceDeps } from "./evidence";
import { senderParts } from "./sender-parts";

export const PLUGIN_ID = "chat-memory";
export const zoomToolSchema = z.object({ id: z.number().int().min(0), n: z.number().int().min(1), offset: z.number().int().min(0).optional(), attachment: z.number().int().min(0).optional() }).strict();

/** A user-facing refusal or failure: its message is shown as is. */
export class MemoryError extends Error {
  override name = "MemoryError";
}
export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const notFound = (error: unknown) => (error as { status?: number }).status === 404;

/** Event pages one copy reads per thread before yielding; the next pass goes on. */
const INGEST_PAGES = 20;
/** The memory's own progress (log and tree) reaches the UI at most this often; it also polls. */
const PROGRESS_PUBLISH_MS = 30_000;

/**
 * The hidden tool a provider bridge that advertises `turnContext: true` calls before each new turn
 * whose tools, as BB resolves them for that turn, include it (FORK.md, "per-turn context from a
 * hidden tool", protocol 4): Claude Code (Erwin's fork) and this repository's ACP bridge
 * (`lib/acp-bridge`). BB refuses a turn whose tools include it on any other provider.
 */
export const TURN_CONTEXT_TOOL = "claude_code_turn_context";
/** Vanilla Claude Code has no turn hook. Antigravity keeps its persistent prompt cache. */
const OPTCHAT_EXCLUDED = new Set(["acp-antigravity", "claude-code"]);
/**
 * Whether a provider runs UniiChat (fresh-session turns through the turn hook): every ACP agent except Antigravity, which runs on this repository's ACP bridge
 * (`provider-acp-local`). ACP providers are known by their `acp-` id, or, for a custom agent
 * registered under another id, by family "acp" in BB's provider list (`acpProviderIds`, which
 * server.ts keeps).
 *
 * `acp-antigravity` is excluded, whichever way it is recognized: a fresh `agy` session starts with
 * an empty prompt cache (measured on agy 1.5.14: 51k-65k uncached tokens at step 0 of every fresh
 * session), while a persistent multi-turn session reuses the cache across turns. It stays in normal
 * mode, with the shared memory logging and `memory_read` / `memory_zoom`.
 */
export function supportsOptChat(
  providerId: string | null | undefined,
  acpProviderIds: ReadonlySet<string> = new Set(),
): boolean {
  return (
    providerId != null &&
    !OPTCHAT_EXCLUDED.has(providerId) &&
    (providerId.startsWith("acp-") || acpProviderIds.has(providerId))
  );
}
export const turnAskSchema = z.object({
  protocol: z.literal(4),
  /** The turn's own text. */
  input: z.string(),
  /** Its BB request (the client/turn/requested event's requestId). */
  requestId: z.string().min(1),
  /** The provider session the thread runs in now. */
  sessionId: z.string().min(1).nullable(),
  /**
   * W570: how long ago the provider first asked for this turn's context, when it asks again after
   * TURN_CONTEXT_RESTARTING. The wait ends TURN_WAIT_MS after that first ask, not after this one.
   */
  elapsedMs: z.number().int().nonnegative().optional(),
});
export type TurnAsk = z.infer<typeof turnAskSchema>;
/** A fresh session for the turn, or none: the thread's session goes on. */
export type TurnAnswer =
  | { session: "fresh"; sessionId: string; systemPrompt: string; input: string }
  | Record<string, never>;

/**
 * How long an OptChat turn may wait for its memory before it fails: its own last turn logged, and,
 * R12, only past CEILING_BYTES, the merges that bring its view back under. The fork's hook gives an
 * answer 120 s.
 */
export const TURN_WAIT_MS = 90_000;
/**
 * W570: the fixed failure of a turn whose wait a reload of this plugin cut short (BB aborts the old
 * instance's tool calls with PLUGIN_DISPOSED). The fork's provider asks the new instance again, with
 * elapsedMs, while TURN_WAIT_MS since its first ask has not passed; otherwise this is the turn's
 * visible failure, and UNAVAILABLE in it leaves the unsent message out of memory (D502).
 */
export const TURN_CONTEXT_RESTARTING = `${UNAVAILABLE}: chat-memory is restarting. The message was not sent; send it again.`;
/** The reason BB aborts a plugin's tool calls with when it disposes the plugin (a reload, a disable). */
export const PLUGIN_DISPOSED = "plugin-disposed";
/**
 * R12: how long a turn waits for the summaries of its earlier messages that are still being written;
 * then each message still without one shows its start (pendingLine). A summary call takes 2.8 s at
 * p50 and 4.5 s at p90 (gpt-6-luna, 2026-11-02), and 9 lines in 10 take one call.
 */
export const SUMMARY_WAIT_MS = 3_000;
/** R12: message previews cached (memory.previews), at most TARGET_BYTES (448) each: under 4 MB. */
const PREVIEWS = 8_192;
/** Failed reads of the thread's last turn a turn tries before it fails. */
export const TURN_READ_ATTEMPTS = 3;
const RETRY_PAUSE_MS = 250;
/**
 * The key in an owner plugin's metadata on a thread it spawns that names the scope the thread
 * writes to (D446, D487): an Initiative's coordinators and discussions carry
 * {memoryScope: <Initiative id>}. BB's fork shows it to configure as the origin's metadata.
 */
export const MEMORY_SCOPE_KEY = "memoryScope";
/** The scope an owner's metadata on a thread names (MEMORY_SCOPE_KEY), or null. */
const scopeNamed = (owner: string, metadata: Readonly<Record<string, unknown>>) => {
  const key = metadata[MEMORY_SCOPE_KEY];
  return typeof key === "string" && key ? `${owner}:${key}` : null;
};
/** "<owner>:<key>" → owner. */
const ownerOf = (scopeId: string) => scopeId.slice(0, scopeId.indexOf(":"));
/** What the turn gate (BB's message.dispatch hook) answers. */
export type DispatchDecision = { action: "proceed" } | { action: "reject"; message: string };

/** What the memory needs to know about a BB thread. */
export interface ThreadFacts {
  providerId: string;
  title: string | null;
  originPluginId: string | null;
  archived: boolean;
  archivedAt?: number | null;
}
/** What chat memory decides a session from, when BB builds it or resolves it for a turn. */
export interface SessionFacts {
  threadId: string;
  originPluginId: string | null;
  /** The origin plugin's metadata on the thread (BB's fork gives it to every configure); undefined when BB does not. */
  originMetadata: Readonly<Record<string, unknown>> | undefined;
  providerId: string;
}

export interface MemoryStatus {
  scope: { id: string; owner: string };
  mode: MemoryMode;
  /** The compaction limit in effect (0: off), and the scope's own, if set. */
  compactTokens: number;
  compactTokensOverride: number | null;
  /** The threads that write to it now. */
  threads: Array<{
    threadId: string;
    title: string | null;
    providerId: string | null;
    /** Its compaction limit (0: off): a UniiChat thread's session never grows, so it is 0. */
    compactTokens: number;
    compactedAt: number | null;
    /** Its last compaction failed, with this error; null once one succeeds. */
    compactError: string | null;
  }>;
  log: { messages: number; bytes: number };
  tree: {
    /** No catch-up in flight, and the view a turn gets is within its ceiling (R12): a turn goes without its last-resort wait. */
    ready: boolean;
    /** Why a turn past the ceiling cannot wait it out (its build stopped, lines failed); null under it. */
    requiredFailure?: string | null;
    ingesting: boolean;
    summarized: number;
    nodes: number;
    /** Nodes a complete tree over the log has. */
    total: number;
    fallbacks: number;
    /** Lines whose summary failed after bounded retries (D458): turns show their message by its start (R12). */
    failed: number;
    viewBytes: number;
    memoryViewBytes: number;
    state: BuilderStatus["state"];
    detail: string | null;
    until: number | null;
  };
  cost: { calls: number; tries: number; inputTokens: number; cachedTokens: number; outputTokens: number; usd: number; directUsd: number; callSeconds: number };
  /** D458: why the mode cannot run for one of its threads, shown wherever the mode is. */
  problems: string[];
}

/** A complete tree over n messages has floor(n/2^l) nodes on each level l. */
const treeSize = (n: number) => {
  let total = 0;
  for (let size = 1; size <= n; size *= 2) total += Math.floor(n / size);
  return total;
};

interface Run {
  abort: AbortController;
  /** Asked again while running: go on. */
  again: boolean;
  done: Promise<void>;
  /** The last pass's failure, if it failed. */
  error: unknown;
}

/**
 * D457: every scope's memory. A thread writes to at most one scope at a time (its row in the
 * threads table, D491); its completed turns are copied into that scope's log, and GPT-6 Luna
 * builds the summary tree over it in the background (D447). A scope's mode follows its role
 * (R3), nobody switches it:
 * - regular, every personal memory: the thread's session goes on, compacted past the regular limit
 *   (300k); memory_read and memory_zoom bring back what compactions dropped;
 * - optchat, every Adventure coordinator's: each turn is a fresh session over the memory view
 *   (turnContext); never compacted.
 *
 * Copies run one per thread, builds one per scope, detached and owned here, aborted by dispose
 * (the service signal disposes too). Every scope's summarizer calls share one limit, let in
 * round-robin by scope (W244). After dispose nothing new starts and nothing more is written.
 */
export class ChatMemory {
  readonly store: MemoryStore;
  readonly permits: FairPermits;
  /** Aborted by dispose: what a sweep waits for gives up then, so it never writes after it. */
  private life = new AbortController();
  private stopLink: Disposable | null = null;
  private ingests = new Map<string, Run>();
  private builds = new Map<string, Run>();
  private builders = new Map<string, TreeBuilder>();
  private published = new Map<string, number>();
  /** By thread: the view lines its last UniiChat turn froze into its system prompt. */
  private frozen = new Map<string, string[]>();
  /**
   * R12: pendingLine of a logged message, by "scope:i", the PREVIEWS most recent. The log only grows,
   * so a line never changes; a turn waiting on a backlog checks its view after each summary built,
   * and reads each message once instead of on every check.
   */
  private previews = new Map<string, string>();
  private facts = new Map<string, Promise<ThreadFacts | null>>();
  /**
   * W568: by thread, whether its tree rests: BB has it archived (or no longer has it), as last read
   * or announced; a thread that comes back or starts a turn is awake. A scope all of whose threads
   * rest gets no summarizer calls until one wakes or a turn needs its tree.
   */
  private resting = new Map<string, boolean | Promise<boolean>>();
  /** W568: scope priorities, as the store holds them, read once each. */
  private priorities = new Map<string, number>();
  /** D586: by OptChat scope, whether its whole log's view is over the ceiling; dropped when a node lands or the log grows. */
  private overCeiling = new Map<string, boolean>();
  /** The wait bounds (ms); tests change them. */
  waits = { turn: TURN_WAIT_MS, summaries: SUMMARY_WAIT_MS };
  /** R12: the most a turn's view holds before the turn waits (CEILING_BYTES; tests lower it). */
  ceiling = CEILING_BYTES;

  constructor(
    private readonly deps: {
      store: MemoryStore;
      list: ListEvents;
      attachment?: EvidenceDeps["attachment"];
      /** The thread's facts now, or null once BB no longer has it. */
      thread: (threadId: string) => Promise<ThreadFacts | null>;
      settings: () => Settings;
      summarizer: Summarizer;
      log: (message: string) => void;
      /** Something the UI shows for the scope changed. */
      changed?: (scopeId: string) => void;
      /** The ids of BB's ACP providers as last read (family "acp"), for `supportsOptChat`. */
      acpProviderIds?: () => ReadonlySet<string>;
    },
  ) {
    this.store = deps.store;
    this.permits = new FairPermits(() => deps.settings().summarizerConcurrency, (scopeId) => this.priority(scopeId));
  }

  private supportsOptChat(providerId: string | null | undefined) {
    return supportsOptChat(providerId, this.deps.acpProviderIds?.());
  }

  /** Test seam: the summarizer later calls use. */
  useSummarizer(summarizer: Summarizer) {
    this.deps.summarizer = summarizer;
  }

  private get disposed() {
    return this.life.signal.aborted;
  }

  start(signal?: AbortSignal) {
    if (this.disposed) this.life = new AbortController();
    this.stopLink?.[Symbol.dispose]();
    this.stopLink = signal ? addAbortListener(signal, () => this.dispose()) : null;
  }
  /** Abort the sweep, every copy and build, and give up every summary waiter. */
  dispose() {
    this.life.abort();
    this.stopLink?.[Symbol.dispose]();
    this.stopLink = null;
    for (const run of [...this.ingests.values(), ...this.builds.values()]) run.abort.abort();
    for (const builder of this.builders.values()) builder.close();
    this.builders.clear();
  }
  /** Resolves once no copy or build this service started is running. */
  async settled() {
    while (this.ingests.size || this.builds.size)
      await Promise.all([...this.ingests.values(), ...this.builds.values()].map((run) => run.done));
  }

  /** A thread's facts, read once per thread (its title and provider; `archived` is read fresh where it matters); null once BB no longer has it. */
  threadFacts(threadId: string) {
    let facts = this.facts.get(threadId);
    if (!facts) {
      facts = this.deps.thread(threadId);
      this.facts.set(threadId, facts);
      // A failed read is tried again next time.
      facts.catch(() => this.facts.delete(threadId));
    }
    return facts;
  }

  // Threads and scopes ---------------------------------------------------------------------

  /**
   * D491: the thread writes to `scopeId` from its next completed turn on, or to none (null). What
   * it logged stays where it is; what it has not is copied to the new scope. Returns the scope.
   */
  attach(threadId: string, scopeId: string | null) {
    const before = this.store.thread(threadId)?.scope ?? null;
    this.store.transaction(() => {
      if (scopeId) this.store.ensureScope(scopeId, ownerOf(scopeId));
      this.store.attach(threadId, scopeId);
    });
    for (const id of new Set([before, scopeId])) if (id) this.deps.changed?.(id);
    if (scopeId) this.kick(threadId);
    return scopeId;
  }

  /** W568: the owner's priority for a scope's summarizer calls (higher first). Returns the scope. */
  prioritize(scopeId: string, priority: number) {
    this.store.transaction(() => {
      this.store.ensureScope(scopeId, ownerOf(scopeId));
      this.store.savePriority(scopeId, priority);
    });
    this.priorities.set(scopeId, priority);
    return scopeId;
  }
  /**
   * D586: an OptChat scope (a coordinator's or a worker's) whose view is over the ceiling, so its
   * turns fail, goes before every other scope (after urgent calls) until it is back under; then it
   * has its owner's priority again.
   */
  private priority(scopeId: string) {
    return this.over(scopeId) ? Infinity : this.ownerPriority(scopeId);
  }
  private over(scopeId: string) {
    if (modeOf(ownerOf(scopeId)) !== "optchat") return false;
    let over = this.overCeiling.get(scopeId);
    if (over === undefined) this.overCeiling.set(scopeId, (over = !this.fits(scopeId, this.store.count(scopeId))));
    return over;
  }
  private ownerPriority(scopeId: string) {
    let priority = this.priorities.get(scopeId);
    if (priority === undefined) this.priorities.set(scopeId, (priority = this.store.scope(scopeId)?.priority ?? 0));
    return priority;
  }

  /**
   * W568: BB archived the thread (true), or brought it back or started a turn in it (false). An
   * archived thread's build stops unless a turn waits for it (its calls in flight are cancelled and
   * their nodes wait); one that wakes builds again.
   */
  threadArchived(threadId: string, archived: boolean) {
    // Kept for a detached thread too (W571 review r4 P2): attached again, its copy is final.
    this.resting.set(threadId, archived);
    const scope = this.store.scopeOf(threadId);
    if (!scope) return;
    if (!archived) return this.build(scope.id);
    void this.restIfUnwanted(scope.id);
  }
  /**
   * Stop the scope's run if nothing waits for it and all its threads rest. A run started for a
   * waiter never read the state, so it is read here first; the decision itself uses what is known
   * after the read, so a wake or a new waiter meanwhile keeps the run.
   */
  private async restIfUnwanted(scopeId: string) {
    // Disposed (BB may have closed the database already), nothing is left to stop.
    const unwanted = () => !this.disposed && this.builds.get(scopeId) && !this.builders.get(scopeId)?.waited;
    if (!unwanted() || !(await this.restingScope(scopeId))) return;
    if (unwanted() && this.restingNow(scopeId)) this.builds.get(scopeId)!.abort.abort();
  }
  /** Whether the thread rests, read from BB once and then kept by its archive events; a failed read is tried again next time. */
  private rests(threadId: string, fresh = false): boolean | Promise<boolean> {
    const known = this.resting.get(threadId);
    if (known !== undefined && !(fresh && typeof known === "boolean")) return known;
    const read = this.deps.thread(threadId).then(
      (facts) => {
        // An archive event meanwhile is newer than this read.
        if (this.resting.get(threadId) !== read) return this.resting.get(threadId) === true;
        const archived = facts?.archived ?? true;
        this.resting.set(threadId, archived);
        // A read that finds the thread archived acts like its archive event: a run that started
        // without knowing (an earlier read failed) stops unless a waiter wants it.
        const scope = archived && !this.disposed ? this.store.scopeOf(threadId) : null;
        if (scope) void this.restIfUnwanted(scope.id);
        return archived;
      },
      () => {
        if (this.resting.get(threadId) === read) this.resting.delete(threadId);
        return false;
      },
    );
    this.resting.set(threadId, read);
    return read;
  }
  /** Whether every thread that writes to the scope rests (none does: it builds). */
  private async restingScope(scopeId: string) {
    if (this.disposed) return false;
    const threads = this.store.threadsOf(scopeId);
    if (!threads.length) return false;
    for (const t of threads) if (!(await this.rests(t.threadId))) return false;
    return true;
  }
  /** restingScope from what is known now: a thread not read yet counts as awake. */
  private restingNow(scopeId: string) {
    const threads = this.store.threadsOf(scopeId);
    return threads.length > 0 && threads.every((t) => this.resting.get(t.threadId) === true);
  }

  // Sessions (D458, D460) ------------------------------------------------------------------

  /**
   * D447: the memory tools a session gets, when BB builds it and again whenever BB resolves a turn:
   * every thread that writes to a scope. The hidden turn hook is enforced in OptChat scopes only
   * for providers that support it (`supportsOptChat`: ACP agents except
   * Antigravity): other providers (e.g. Codex, Antigravity) still stay attached to the scope, log turns into the shared memory
   * tree, and get `memory_read` / `memory_zoom`, without failing on an unsupported turn hook.
   * A thread chat memory meets for the first time with its owner's MEMORY_SCOPE_KEY is attached to
   * that scope here, in the same synchronous call, so its first turn already has it (D487).
   */
  sessionTools(t: SessionFacts): string[] | null {
    const named = t.originPluginId && t.originMetadata ? scopeNamed(t.originPluginId, t.originMetadata) : null;
    if (named && !this.store.thread(t.threadId)) {
      this.store.transaction(() => {
        this.store.ensureScope(named, ownerOf(named));
        this.store.attachNew(t.threadId, named);
      });
      this.kick(t.threadId);
    }
    const scope = this.store.scopeOf(t.threadId);
    if (!scope) return null;
    const useOptChat = scope.mode === "optchat" && this.supportsOptChat(t.providerId);
    return ["memory_read", "memory_zoom", ...(useOptChat ? [TURN_CONTEXT_TOOL] : [])];
  }

  /**
   * D460: the turn gate, before BB sends a message on (its message.dispatch hook). For providers
   * that support OptChat (`supportsOptChat`), it refuses a new turn already known to fail
   * (`requiredFailure`): refused here, the message never reaches the provider, which records its
   * input as accepted before it asks for the turn's memory, so a failure then would leave that
   * input in memory (D502). Providers without OptChat support (Codex, Antigravity, ...) proceed
   * normally without UniiChat.
   * Every other message goes at once: the turn itself waits for what its memory needs (R12).
   */
  async admit(d: { threadId: string; providerId: string; attempt: "start-turn" | "join-turn" }): Promise<DispatchDecision> {
    const scope = this.store.scopeOf(d.threadId);
    if (d.attempt === "join-turn" || scope?.mode !== "optchat" || !this.supportsOptChat(d.providerId)) return { action: "proceed" };
    const failure = this.requiredFailure(scope.id);
    return failure ? { action: "reject", message: failure } : { action: "proceed" };
  }

  /** Whether a turn of the scope would go without its last-resort wait: its log caught up, and its view under the ceiling. */
  private ready(scopeId: string) {
    if (this.store.threadsOf(scopeId).some(t => this.ingests.has(t.threadId))) return false;
    return this.fits(scopeId, this.store.count(scopeId));
  }
  /**
   * R12: a turn's view of messages 0..count-1, each message without its summary shown by its start.
   * Throws only if the view holds an unbuilt merge, which no view does (turnView).
   */
  private turnLines(scopeId: string, count: number, frozen: readonly string[] | null) {
    const builder = this.builders.get(scopeId);
    return turnView({...this.viewInput(scopeId, count), frozen, stalled: (i) => builder?.stalled(i) ?? false});
  }
  private viewInput(scopeId: string, count: number) {
    const {nodes, views} = this.tree(scopeId);
    return {chat: views.chat, fed: views.fed, nodes, cut: count, pending: (i: number) => this.preview(scopeId, i)};
  }
  private preview(scopeId: string, i: number) {
    const id = `${scopeId}:${i}`;
    let line = this.previews.get(id);
    if (line === undefined) {
      line = pendingLine(messageText(this.store.message(scopeId, i)!));
      this.previews.set(id, line);
      if (this.previews.size > PREVIEWS) this.previews.delete(this.previews.keys().next().value!);
    }
    return line;
  }
  /** R12: whether a turn's view of messages 0..count-1 is within the ceiling, so it need not wait. Stops counting past it. */
  private fits(scopeId: string, count: number) {
    try { return turnBytes(this.viewInput(scopeId, count), this.ceiling) <= this.ceiling; } catch { return false; }
  }
  /**
   * Why a turn over the ceiling cannot wait it out: its build stopped, and lines failed. A failed
   * line is no failure under the ceiling: the turn shows its message's start (R12).
   */
  private requiredFailure(scopeId: string, count = this.store.count(scopeId)) {
    if (this.fits(scopeId, count)) return null;
    // Exhausted builds have no successful or pending merges left to bring this view under its
    // bound. While any legitimate work remains, the turn waits: another merge may suffice.
    const builder = this.builders.get(scopeId);
    if (builder?.status.state === "idle" && !this.builds.has(scopeId)) {
      const line = builder.failedLines()[0];
      if (line) return `${UNAVAILABLE}: the history view is over its ${this.ceiling.toLocaleString("en-US")}-byte ceiling and needs lines that could not be summarized (${line.line}: ${line.error}); they are tried again within 30 minutes. The message was not sent; send it again.`;
    }
    return null;
  }
  /** "Title" or the thread's id. */
  private async threadName(threadId: string) {
    const facts = await this.threadFacts(threadId).catch(() => null);
    return facts?.title ? `"${facts.title}"` : threadId;
  }

  /**
   * The compaction limit of a thread in a scope (0: off): its own, else the setting. A UniiChat
   * session never grows, so on a provider that runs UniiChat it is 0; a thread of an OptChat scope
   * on one that does not (Codex, Antigravity) keeps one growing session, which compacts like a
   * Regular one. `providerId` undefined is a thread whose provider is unknown: off.
   */
  compactLimit(scope: Pick<Scope, "mode" | "compactTokens">, providerId?: string | null) {
    if (scope.mode === "optchat" && (providerId === undefined || this.supportsOptChat(providerId))) return 0;
    return scope.compactTokens ?? this.deps.settings().regularCompactTokens;
  }
  /** `compactLimit` of an attached thread, reading its provider (a Regular scope's needs none). */
  async threadCompactLimit(scope: Scope, threadId: string) {
    if (scope.mode !== "optchat") return this.compactLimit(scope);
    const facts = await this.threadFacts(threadId).catch(() => null);
    return this.compactLimit(scope, facts ? facts.providerId : undefined);
  }

  /**
   * D452: the user's change, from the app only (the RPC refuses plugins; tools and the CLI never
   * write). A thread that writes to no scope gets its own; enabled:false detaches a thread from its
   * own. There is no mode to set (R3): the role decides it. compactTokens is a Regular scope's own limit.
   */
  async configure(threadId: string, patch: { compactTokens?: number | null; enabled?: boolean }) {
    let scope = this.store.scopeOf(threadId);
    if (patch.enabled === false) {
      if (!scope) return null;
      if (scope.owner !== PLUGIN_ID) throw new MemoryError(`This thread's memory belongs to the ${scope.owner} plugin, which decides its threads.`);
      this.attach(threadId, null);
      return null;
    }
    if (!scope) {
      if (!(await this.threadFacts(threadId))) throw new MemoryError(`Unknown thread ${threadId}.`);
      scope = this.store.scope(this.attach(threadId, `${PLUGIN_ID}:${threadId}`)!)!;
    }
    if (patch.compactTokens !== undefined && patch.compactTokens !== scope.compactTokens) {
      this.store.saveCompactTokens(scope.id, patch.compactTokens);
      this.deps.log(`${scope.id}: ${patch.compactTokens === null ? "compaction back to the default" : `compaction past ${patch.compactTokens} tokens`}, from the next turn`);
      this.deps.changed?.(scope.id);
    }
    return this.status(scope.id, threadId);
  }

  /** The log or tree grew: tell the UI, at most every PROGRESS_PUBLISH_MS per scope. */
  private progressed(scopeId: string) {
    const now = this.store.now();
    if (now - (this.published.get(scopeId) ?? -Infinity) < PROGRESS_PUBLISH_MS) return;
    this.published.set(scopeId, now);
    this.deps.changed?.(scopeId);
  }

  // Copy and build -----------------------------------------------------------------------

  /**
   * Copy the thread's completed turns into the scope it writes to, then build that scope. Detached,
   * one run per thread; a kick while it runs makes it read once more. Returns the run.
   */
  kick(threadId: string): Run | null {
    if (this.disposed) return null;
    const running = this.ingests.get(threadId);
    if (running) {
      running.again = true;
      return running;
    }
    // Its signal is checked between reads, never given to the SDK (W193: BB's SDK records a composite on every signal it gets).
    const entry: Run = { abort: new AbortController(), again: false, done: Promise.resolve(), error: null };
    const { signal } = entry.abort;
    // The entry leaves the map in the same step as the loop's last check, so a kick is never lost.
    entry.done = (async () => {
      try {
        do {
          entry.again = false;
          entry.error = null;
          const copied = await this.ingest(threadId, signal);
          if (signal.aborted) break;
          // A long history is read in slices; the next one follows at once.
          if (copied.more) entry.again = true;
          if (copied.scope) {
            this.progressed(copied.scope);
            this.build(copied.scope);
          }
        } while (entry.again && !signal.aborted);
      } catch (error) {
        entry.error = error;
        if (!signal.aborted) this.deps.log(`Memory log of ${threadId} failed: ${errorMessage(error)}`);
      } finally {
        this.ingests.delete(threadId);
      }
    })();
    this.ingests.set(threadId, entry);
    return entry;
  }

  /**
   * D487: one read of the thread's events after its cursor, through its last completed turn,
   * appended to the scope its row names when the append commits (store.append). A thread that
   * writes to none is not read. A deleted thread (404) is forgotten. Any other failed read appends
   * nothing: the next trigger reads again. Returns the scope appended to, if any.
   */
  async ingest(threadId: string, signal?: AbortSignal): Promise<{ scope: string | null; more: boolean }> {
    const stopped = () => this.disposed || signal?.aborted === true;
    const t = this.store.thread(threadId);
    if (!t?.scope) return { scope: null, more: false };
    // W571 review r4 P1: the state is read with the cursor, before any await. The commit below
    // compares both with what it began from, so a read that a newer one overtook saves nothing.
    const from = this.store.ingestion(threadId, t.scope);
    try {
      const read = await readStable(this.deps.list, threadId, t.cursor, INGEST_PAGES, stopped);
      if (stopped()) return {scope: null, more: false};
      if (read.through === t.cursor) return { scope: null, more: false };
      // W571: a read ending inside a run of tool uses parks the cursor before it (stableEntries).
      // An archived thread runs no turn, so its last read logs its open group (one with more to
      // read keeps it open: the next read may extend it).
      const final = this.resting.get(threadId) === true && !read.more;
      const { entries, state, parked, skips } = stableEntries(read.rows, from, threadId, await this.logFacts(threadId, [...from.pending, ...read.rows]), { final, advance: read.more ? t.cursor : -Infinity });
      if (stopped()) return { scope: null, more: false };
      const through = parked ?? read.through;
      const was = JSON.stringify(from);
      const appended = this.store.transaction(() => {
        // The read's range is consumed once: by the read that finds the cursor, and the state, as
        // they were when it began. The state too: a read that consumed nothing still saves one.
        const current = this.store.thread(threadId);
        if (current?.scope !== t.scope || current.cursor !== t.cursor) return null;
        if (JSON.stringify(this.store.ingestion(threadId, t.scope!)) !== was) return null;
        // W571 review r3 P1: a read that began at the run's first use consumes nothing, but the
        // requests it read (and its `through`) are saved, so a scope move still keeps them out.
        const appending = through !== t.cursor;
        // D565: a skipped resend's cut is the log's length when it was accepted, in this scope.
        if (skips.length) {
          const length = this.store.count(t.scope!);
          state.skipped = [...state.skipped ?? [], ...skips.map(s => ({ requestId: s.requestId, cut: length + (appending ? s.at : 0) }))].slice(-SKIPPED_KEPT);
        }
        const appended = appending ? this.store.append(threadId, entries, through, true) : { scope: t.scope!, appended: 0 };
        this.store.saveIngestion(threadId, t.scope!, state);
        return appended;
      });
      // D586: the log grew, so whether its view is over the ceiling is read again.
      if (appended?.appended) this.overCeiling.delete(appended.scope);
      if (through === t.cursor) return { scope: null, more: false };
      return { scope: appended?.appended ? appended.scope : null, more: appended === null ? !!this.store.thread(threadId)?.scope : read.more };
    } catch (error) {
      if (stopped() || !notFound(error)) throw error;
      this.store.forget(threadId);
      return { scope: null, more: false };
    }
  }

  /**
   * D485: the safety net for turn ends BB never announced (its events are fire-and-forget): every
   * attached thread whose last turn/completed is past its cursor is copied, then every scope with a
   * thread builds (a failed line's retry comes due). The startup walk takes archived threads too;
   * the recurring one skips them (`skipArchived`), as their archive was a final copy. W568: the
   * startup walk learns which threads are archived, one read each, so a resting scope never builds;
   * the recurring one reads it again before a copy. Dispose ends it at once, even mid-read: it
   * returns before touching the database again.
   */
  async sweep(skipArchived: boolean) {
    const { signal } = this.life;
    const threads = this.store.attachedThreads();
    for (const t of threads) {
      if (signal.aborted) return;
      try {
        const [latest] = await abortable(this.deps.list({ threadId: t.threadId, types: ["item/completed", "turn/completed", "turn/input/accepted", "client/turn/requested"], order: "desc", limit: "1" }), signal);
        const behind = !!latest && latest.seq > t.cursor;
        const rests = await abortable(Promise.resolve(this.rests(t.threadId, behind && skipArchived)), signal);
        if (!behind && rests) await this.expireArchived(t.scope!, t.threadId, t.cursor);
        if (!behind || (skipArchived && rests)) continue;
        this.kick(t.threadId);
      } catch (error) {
        if (signal.aborted) return;
        if (notFound(error)) this.store.forget(t.threadId);
        else this.deps.log(`Memory sweep could not read ${t.threadId}: ${errorMessage(error)}`);
      }
    }
    for (const scope of new Set(threads.map((t) => t.scope!))) this.build(scope);
  }

  /** Expiration is deliberately limited to archived, single-thread worker and personal memories.
   * Shared Adventure history remains available to future coordinator and discussion threads. */
  private async expireArchived(scope: string, threadId: string, cursor: number) {
    if (scope !== `chat-memory:${threadId}` && !/^initiatives:[^:]+:worker:[^:]+$/.test(scope)) return;
    const days = this.deps.settings().retentionDays;
    const cutoff = this.store.now() - days * 86_400_000;
    if (!days || !this.store.inactiveSince(scope, cutoff)) return;
    const facts = await abortable(this.deps.thread(threadId), this.life.signal);
    if (this.disposed || !facts?.archivedAt || facts.archivedAt > cutoff ||
        days !== this.deps.settings().retentionDays || !this.store.inactiveSince(scope, cutoff)) return;
    const threads = this.store.threadsOf(scope);
    if (threads.length !== 1 || threads[0]!.threadId !== threadId || threads[0]!.cursor !== cursor ||
        this.resting.get(threadId) !== true || this.builds.has(scope) || this.ingests.has(threadId) ||
        this.builders.get(scope)?.waited) return;
    this.store.expire(scope, threadId);
    this.builders.delete(scope);
    this.frozen.delete(threadId);
    this.overCeiling.delete(scope);
    this.previews.clear();
    this.deps.changed?.(scope);
  }

  /** What turnEntries needs for a page of a thread's events: whether a plugin spawned the thread, and its senders' names. */
  private async logFacts(threadId: string, rows: readonly EventRow[]) {
    const facts = await this.threadFacts(threadId);
    const senders = [...new Set(rows.flatMap((r) => senderParts(r.data).flatMap((p) => (p.sender === null ? [] : [p.sender]))))];
    const names = new Map(
      await Promise.all(senders.map(async (id) => [id, senderName(await this.threadFacts(id).catch(() => null), id)] as const)),
    );
    return { spawnedByPlugin: !!facts?.originPluginId, sender: (id: string) => names.get(id) ?? id };
  }

  private builder(scopeId: string) {
    let builder = this.builders.get(scopeId);
    if (!builder) {
      builder = new TreeBuilder(this.store.tree(scopeId), this.store.views(scopeId), {
        // A call waiting for a permit and stopped meanwhile never starts.
        summarize: async (request, urgent) =>
          (await this.permits.run(scopeId, request.signal, () => this.deps.summarizer(request), urgent)) ?? { ok: false, reason: "aborted", error: "stopped" },
        instructions: () => COMPACTION_PROMPT,
        effort: () => this.deps.settings().summarizerEffort,
        concurrency: () => this.deps.settings().summarizerConcurrency,
        cacheKey: cacheKey(scopeId),
        chatBounds: chatBounds(scopeId),
        attribution: () => this.attribution(scopeId),
        now: () => this.store.now(),
        log: (message) => this.deps.log(`${scopeId}: ${message}`),
      });
      builder.onBuilt(() => this.overCeiling.delete(scopeId));
      this.builders.set(scopeId, builder);
    }
    return builder;
  }

  /**
   * Who the scope's summarizer calls are for, in the Pooler's ledger: its first thread, and its
   * Initiative, which the ledger keeps in a column of its own.
   */
  private attribution(scopeId: string) {
    const initiative = ownerOf(scopeId) === "initiatives" ? scopeId.slice("initiatives:".length).split(":worker:")[0]! : null;
    return { initiative, thread: this.store.threadsOf(scopeId)[0]?.threadId ?? null, purpose: "memory-tree" };
  }

  /**
   * Start (or extend) the background build. W568: a scope all of whose threads rest (archived)
   * does not build unless a turn waits for it: its builder holds that turn's need (taken
   * in the same synchronous call as this one and released when the turn stops
   * waiting), so demand lasts exactly as long as a waiter. Demand and the cached state are read
   * after the archive reads, so a turn or a wake arriving during one still builds. A build asked
   * for while an archive was cancelling the run starts again, fresh, once the cancelled one has
   * ended, and decides anew. A run that started for a waiter stops when the last waiter leaves
   * (its turn done or stopped) and the scope still rests.
   */
  build(scopeId: string) {
    if (this.disposed) return;
    const running = this.builds.get(scopeId);
    if (running) {
      running.again = true;
      return;
    }
    const entry: Run = { abort: new AbortController(), again: false, done: Promise.resolve(), error: null };
    const { signal } = entry.abort;
    const builder = this.builder(scopeId);
    const unsubscribe = builder.onRelease(() => void this.restIfUnwanted(scopeId));
    entry.done = (async () => {
      try {
        do {
          entry.again = false;
          // restingNow: an unarchive or turn that came during the reads wakes it, whatever they said.
          if (!builder.waited && (await this.restingScope(scopeId)) && !builder.waited && this.restingNow(scopeId)) break;
          if (signal.aborted) break;
          await builder.run(signal);
          if (!signal.aborted) this.progressed(scopeId);
        } while (entry.again && !signal.aborted);
      } catch (error) {
        entry.error = error;
        if (!signal.aborted) this.deps.log(`Memory tree for ${scopeId} failed: ${errorMessage(error)}`);
      } finally {
        unsubscribe();
        this.builds.delete(scopeId);
        if (signal.aborted && entry.again) this.build(scopeId);
      }
    })();
    this.builds.set(scopeId, entry);
  }

  // Reads ------------------------------------------------------------------------------

  /** The built nodes and saved views: the running builder's, else the stored ones, read node by node. */
  private tree(scopeId: string) {
    const builder = this.builders.get(scopeId);
    return builder ? { nodes: builder.nodes, views: builder.views } : { nodes: new NodeCache((l, i) => this.store.node(scopeId, l, i)), views: this.store.views(scopeId) };
  }

  /** The scope a tool or read from this thread uses: the one it writes to. */
  scopeOf(threadId: string | undefined) {
    const scope = threadId ? this.store.scopeOf(threadId) : null;
    if (!scope) throw new MemoryError("This thread has no chat memory: turn it on in the thread's Memory panel.");
    return scope;
  }

  async currentScope(threadId: string) {
    this.scopeOf(threadId);
    await this.caughtUp(threadId, why => new MemoryError(why));
    return this.scopeOf(threadId).id;
  }

  async status(scopeId: string, threadId?: string): Promise<MemoryStatus> {
    const scope = this.store.scope(scopeId);
    if (!scope) throw new MemoryError(`Unknown memory scope ${scopeId}.`);
    const messages = this.store.count(scopeId);
    const { nodes, views } = this.tree(scopeId);
    const totals = this.store.totals(scopeId);
    const builder = this.builders.get(scopeId);
    const threads = await Promise.all(
      this.store.threadsOf(scopeId).map(async (t) => {
        const facts = await this.threadFacts(t.threadId).catch(() => null);
        return { threadId: t.threadId, title: facts?.title ?? null, providerId: facts?.providerId ?? null, compactTokens: this.compactLimit(scope, facts ? facts.providerId : undefined), compactedAt: t.compactedAt, compactError: t.compactError };
      }),
    );
    const selected = threads.find(t => t.threadId === threadId);
    const mode = selected?.providerId && !this.supportsOptChat(selected.providerId) ? "regular" : scope.mode;
    const problems: string[] = [];
    const name = (t: (typeof threads)[number]) => (t.title ? `"${t.title}"` : t.threadId);
    // A thread that no longer compacts (a UniiChat one): an error recorded while it did is history.
    for (const t of threads) if (t.compactTokens > 0 && t.compactError !== null) problems.push(`Compacting ${name(t)} failed: ${t.compactError}.`);
    const ready = this.ready(scopeId);
    const failed = builder?.failedLines() ?? [];
    if (failed.length)
      problems.push(`${failed.length} memory line${failed.length === 1 ? "" : "s"} could not be summarized (${failed[0]!.line}: ${failed[0]!.error}); tried again within 30 minutes. Until then, UniiChat turns show a message without its summary by its start.`);
    if (builder?.status.state === "unavailable") problems.push(`The summarizer is unavailable: ${builder.status.detail}`);
    return {
      scope: { id: scope.id, owner: scope.owner },
      mode,
      compactTokens: selected?.compactTokens ?? this.compactLimit(scope),
      compactTokensOverride: scope.compactTokens,
      threads,
      log: { messages, bytes: totals.logBytes },
      tree: {
        ready,
        requiredFailure: ready ? null : this.requiredFailure(scopeId),
        ingesting: this.store.threadsOf(scopeId).some(t => this.ingests.has(t.threadId)),
        summarized: views.fed,
        nodes: totals.nodes,
        total: treeSize(messages),
        fallbacks: totals.fallbacks,
        failed: failed.length,
        viewBytes: viewBytes(views.chat, nodes),
        memoryViewBytes: viewBytes(views.compaction, nodes),
        state: builder?.status.state ?? (this.builds.has(scopeId) ? "building" : "idle"),
        detail: builder?.status.detail ?? null,
        until: builder?.status.until ?? null,
      },
      cost: {
        calls: totals.calls,
        tries: totals.tries,
        inputTokens: totals.inputTokens,
        cachedTokens: totals.cachedTokens,
        outputTokens: totals.outputTokens,
        usd: Math.round(totals.costUsd * 10_000) / 10_000,
        directUsd: Math.round(totals.directUsd * 10_000) / 10_000,
        callSeconds: Math.round(totals.callMs / 1000),
      },
      problems,
    };
  }

  /** memory_read: the compaction view (16–32 KB) as "id+n|text" lines, oldest first. */
  read(scopeId: string) {
    const { nodes, views } = this.tree(scopeId);
    const messages = this.store.count(scopeId);
    const pending = views.fed < messages ? ` Messages ${views.fed} to ${messages - 1} are not in the view yet: read them with n:1.` : "";
    return {
      messages,
      view: views.compaction.map((n) => renderLine(n, nodes)).join("\n"),
      note: `One line per summary, "id+n|text": the n messages from id on, oldest first; "(not summarized yet: zoom it)" marks a line still being written. Open line 64+32 with memory_zoom {id:64,n:32}: its two halves; n:1 retrieves original evidence in pages with a next offset; pass offset to continue. Each line zoom gives starts with the time of its first message.${pending}`,
    };
  }

  /**
   * zoom(id, n): the two lines line id+n was made from; n = 1 gives the saved log entry; canonical tools and RPC use evidence(). Each line
   * starts with the time of its first message (T143): "2026-10-08 17:49Z 64+16|text".
   */
  zoom(scopeId: string, id: number, n: number) {
    const total = this.store.count(scopeId);
    const at = (i: number) => stamp(this.store.message(scopeId, i)!.at);
    if (n === 1) {
      const m = this.store.message(scopeId, id);
      if (!m) throw new MemoryError(`No message ${id}: the log holds messages 0 to ${total - 1}.`);
      return `${stamp(m.at)} ${id}+1|${messageText(m)}`;
    }
    const node = nodeAt(id, n);
    if (!node) throw new MemoryError(`${id}+${n} is no line: n is a power of 2 and id a multiple of n.`);
    if (end(node) >= total) throw new MemoryError(`${label(node)} goes past the last message, ${total - 1}.`);
    const { nodes } = this.tree(scopeId);
    return children(node).map((c) => `${at(start(c))} ${renderLine(c, nodes)}`).join("\n");
  }

  async evidence(scopeId: string, id: number, n: number, offset = 0, attachment?: number) {
    if (n !== 1) return { content: [{type: "text" as const, text: this.zoom(scopeId, id, n)}] };
    const m = this.store.message(scopeId, id);
    if (!m) throw new MemoryError(`No message ${id}.`);
    return originalEvidence(this.deps, m, offset, attachment, this.loggedSplit(scopeId, m));
  }
  /** W571: whether a tool row was logged apart from its result: the rows of its event go on with an echo. */
  private loggedSplit(scopeId: string, m: MemoryMessage) {
    if (m.kind === "echo") return true;
    if (m.kind !== "tool" || m.seq === null) return false;
    for (let i = m.i + 1; ; i++) {
      const next = this.store.message(scopeId, i);
      if (!next || next.threadId !== m.threadId || next.seq !== m.seq) return false;
      if (next.kind === "echo") return true;
    }
  }
  async zoomText(scopeId: string, id: number, n: number, offset = 0, attachment?: number) {
    const result = await this.evidence(scopeId, id, n, offset, attachment);
    return typeof result === "string" ? result : result.content.map(c => c.type === "text" ? c.text : "[image available through memory_zoom tool]").join("\n");
  }

  // Turns ------------------------------------------------------------------------------

  /**
   * How a thread's next turn runs, asked before each new turn (TURN_CONTEXT_TOOL). One path per
   * mode (D459): regular answers no session, so the thread's own goes on; optchat answers
   * a fresh session whose system prompt ends with the view's older lines and whose first message
   * holds its newest lines, the time and the message. The provider may still keep the running
   * session and send the plain message instead: Claude Code's does while that session runs
   * background work a fresh session would stop (T170), so an answer is not a promise of a swap.
   *
   * Catch up stable events, exclude the incoming request from history, and wait a few seconds at
   * most for the summaries of earlier messages, never for merges (R12): a message still without one
   * shows its start, and a view over its target goes as it is. Only a view past CEILING_BYTES waits,
   * until the deadline. Failure and cancellation are visible; no resident-session fallback.
   */
  async turnContext(threadId: string, ask: TurnAsk, signal?: AbortSignal): Promise<TurnAnswer> {
    // A provider that asks again after a restart counts the wait from its first ask (W570).
    const deadline = this.store.now() + this.waits.turn - (ask.elapsedMs ?? 0);
    const fail = (why: string) => new MemoryError(`${UNAVAILABLE}: ${why}. The message was not sent; send it again.`);
    if (this.store.scopeOf(threadId)?.mode !== "optchat") return {};
    const wait: Wait = { scopeId: "", messages: null, since: null };
    try {
      if (deadline <= this.store.now()) throw fail("its wait ran out while chat-memory restarted");
      await this.attempts(() => this.caughtUp(threadId, fail), deadline, fail, signal, "its last turn could not be read");
      // A move meanwhile (D491): the view is that of the scope it writes to now.
      const scope = this.store.scopeOf(threadId);
      if (scope?.mode !== "optchat") return {};
      let request: EventRow | undefined;
      let before: number | undefined;
      // The SDK caps each page at 100. beforeSeq is exclusive; inspect at most 1000 requests.
      for (let page = 0; page < 10; page++) {
        let requests: EventRow[] = [];
        await this.attempts(async () => {
          if (signal?.aborted) throw fail("the turn stopped");
          if (this.store.now() >= deadline) throw fail("the incoming request could not be read in time");
          requests = await this.deps.list({threadId, types: ["client/turn/requested"], order: "desc", limit: "100", ...(before === undefined ? {} : {beforeSeq: String(before)})});
        }, deadline, fail, signal, "the incoming request could not be read");
        if (before !== undefined && requests.some(r => before !== undefined && r.seq >= before)) throw fail("the incoming request pages made no progress");
        request = requests.find(r => r.data?.requestId === ask.requestId);
        if (request || requests.length < 100) break;
        before = requests.at(-1)!.seq;
      }
      if (!request) throw fail("the incoming request could not be located in the latest 1000 requests");
      const cut = this.store.requestCut(scope.id, threadId, ask.requestId, request.data?.retryOfRequestId ? undefined : request.seq) ?? this.store.count(scope.id);
      await this.waitLines(scope.id, cut, deadline, ask.elapsedMs ?? 0, fail, signal, wait);
      let view = this.turnLines(scope.id, cut, this.frozen.get(threadId) ?? null);
      while (view.bytes > this.ceiling) {
        await this.waitUnder(scope.id, cut, deadline, fail, signal, wait);
        view = this.turnLines(scope.id, cut, this.frozen.get(threadId) ?? null);
      }
      if (this.store.scopeOf(threadId)?.id !== scope.id) throw fail("the memory scope changed during preparation");
      this.frozen.set(threadId, view.frozenLines);
      this.logWait(threadId, wait, view.pending ? `${view.pending} shown by their start, not summarized yet` : "all historical messages summarized");
      return { session: "fresh", sessionId: randomUUID(), systemPrompt: turnSystem(view.frozenLines), input: turnMessage(this.store.now(), ask.input, view.tailLines) };
    } catch (error) {
      // A reload stopped it (W570), whatever it was doing then: the provider asks the new instance.
      const restarting = this.disposed || signal?.reason === PLUGIN_DISPOSED;
      const failure = restarting ? new MemoryError(TURN_CONTEXT_RESTARTING) : error instanceof MemoryError ? error : fail(errorMessage(error));
      this.logWait(threadId, wait, restarting ? "chat-memory is restarting; the provider asks again" : `the turn failed: ${failure.message}`);
      throw failure;
    }
  }

  /** One progress line for a turn that waited for summaries. */
  private logWait(threadId: string, wait: Wait, outcome: string) {
    if (wait.since === null) return;
    const ms = (this.store.now() - wait.since).toLocaleString("en-US");
    this.deps.log(`${wait.scopeId}: turn of ${threadId} waited ${ms} ms for the summaries of ${wait.messages ?? "?"} message${wait.messages === 1 ? "" : "s"}; ${outcome}`);
  }

  /** One copy of the thread that started after this call, settled. */
  private async caughtUp(threadId: string, fail: (why: string) => Error) {
    const run = this.kick(threadId);
    if (!run) throw fail("Chat memory is stopping");
    await run.done;
    if (run.error) throw run.error;
  }

  /** `work`, tried again after a failure at most TURN_READ_ATTEMPTS times in all, before the deadline and while the turn runs; then the turn fails, saying `what`. */
  private async attempts(work: () => Promise<void>, deadline: number, fail: (why: string) => Error, signal: AbortSignal | undefined, what: string) {
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await within(work(), deadline - this.store.now(), signal);
        if (result === "stopped") throw fail("the turn stopped");
        if (!result) throw fail(`${what} in time`);
        return;
      } catch (error) {
        if (error instanceof MemoryError || attempt >= TURN_READ_ATTEMPTS || this.store.now() + RETRY_PAUSE_MS >= deadline) {
          throw error instanceof MemoryError ? error : fail(`${what} (${errorMessage(error)})`);
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
      }
    }
  }

  /**
   * R12: wait SUMMARY_WAIT_MS at most, never past the deadline, for the summaries of messages
   * 0..count-1 still being written. A failed line waits for its retry, so the turn does not. A turn
   * asked again after a restart had `elapsed` of it already (W570): reloads cannot stretch it.
   */
  private async waitLines(scopeId: string, count: number, deadline: number, elapsed: number, fail: (why: string) => Error, signal: AbortSignal | undefined, wait: Wait) {
    if (this.disposed) throw fail("Chat memory is stopping");
    if (signal?.aborted) throw fail("the turn stopped");
    // Builds a resting scope only through the need taken below, in this same synchronous call.
    this.build(scopeId);
    const builder = this.builder(scopeId);
    const until = Math.min(deadline, this.store.now() + this.waits.summaries - elapsed);
    // A builder paused past the wait (rate limit, summarizer unavailable) lands nothing in it.
    if (until <= this.store.now() || !builder.coming(count) || (builder.status.until ?? 0) >= until) return;
    // How many lines it waits for, once the builder knows: a builder just loaded finds them in its recovery.
    const counted = () => void (wait.messages ??= builder.unsummarizedLines(count)?.length ?? null);
    Object.assign(wait, { scopeId, since: this.store.now() });
    counted();
    const uncount = builder.onBuilt(counted);
    const release = builder.need(count);
    try {
      await this.until(builder, () => !builder.coming(count), () => null, until, fail, signal, this.builds.get(scopeId)?.done);
    } finally {
      release();
      uncount();
    }
  }

  /** R12: the last resort, a view past CEILING_BYTES: wait, until the deadline, for what brings it back under. */
  private async waitUnder(scopeId: string, count: number, deadline: number, fail: (why: string) => Error, signal: AbortSignal | undefined, wait: Wait) {
    const failed = () => {
      const reason = this.requiredFailure(scopeId, count);
      return reason ? new MemoryError(reason) : null;
    };
    const failure = failed();
    if (failure) throw failure;
    const builder = this.builder(scopeId);
    wait.scopeId = scopeId;
    wait.since ??= this.store.now();
    const release = builder.need(count);
    this.build(scopeId);
    try {
      if (await this.until(builder, () => this.fits(scopeId, count), failed, deadline, fail, signal, this.builds.get(scopeId)?.done)) return;
    } finally {
      release();
    }
    const status = builder.status;
    const why = status.state === "backoff" ? `the summarizer is rate-limited (${status.detail})` : status.state === "unavailable" ? `the summarizer is unavailable (${status.detail})` : "the summarizer is still writing them";
    throw fail(`its view of the history is over its ${this.ceiling.toLocaleString("en-US")}-byte ceiling and waits for summaries that bring it back under: ${why}`);
  }

  /** Whether `ready` holds, looked at now and after each node built, by `until`; a failed line, a stop or a close throws. */
  private async until(builder: TreeBuilder, ready: () => boolean, failed: () => Error | null, until: number, fail: (why: string) => Error, signal?: AbortSignal, buildSettled?: Promise<void>) {
    let unsubscribe = () => {};
    let watching = true;
    const done = new Promise<boolean | Error>((resolve) => {
      const look = () => {
        if (!watching) return;
        if (builder.closed) { resolve(false); return; }
        const failure = failed();
        if (failure) resolve(failure);
        else if (ready()) resolve(true);
      };
      unsubscribe = builder.onBuilt(look);
      void buildSettled?.then(look);
      look();
    });
    const settled = await within(done, until - this.store.now(), signal).finally(() => { watching = false; unsubscribe(); });
    if (settled === "stopped") throw fail("the turn stopped");
    if (settled?.value instanceof Error) throw settled.value;
    if (settled?.value === false) throw fail("Chat memory is stopping");
    return settled?.value === true || ready();
  }
}

/** What a turn waited for its summaries: the scope, how many messages lacked theirs (null: not known yet), since when (null: it did not wait). */
interface Wait {
  scopeId: string;
  messages: number | null;
  since: number | null;
}

/** The promise's value once it settles; null once `ms` have passed; "stopped" once the signal aborts. */
async function within<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<{ value: T } | null | "stopped"> {
  if (signal?.aborted) return "stopped";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unlink: Disposable | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ value })),
      new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Math.max(0, ms)))),
      new Promise<"stopped">((resolve) => (unlink = signal && addAbortListener(signal, () => resolve("stopped")))),
    ]);
  } finally {
    clearTimeout(timer);
    unlink?.[Symbol.dispose]();
  }
}

/** The promise's value, or a rejection once the signal aborts; the promise itself is left to settle. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let unlink: Disposable | undefined;
  const aborted = new Promise<never>((_, reject) => (unlink = addAbortListener(signal, () => reject(signal.reason))));
  return Promise.race([promise, aborted]).finally(() => unlink?.[Symbol.dispose]());
}

/** A sending thread as "[name] …" shows it: its title, short, or its id. */
const senderName = (facts: ThreadFacts | null, id: string) => {
  const title = facts?.title?.trim();
  return title ? (title.length > 48 ? `${title.slice(0, 47)}…` : title) : id;
};

/** A stable prompt-cache session per scope, shaped like the UUID Codex sends. */
export function cacheKey(scopeId: string) {
  const h = createHash("sha256").update(`chat-memory:${scopeId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
