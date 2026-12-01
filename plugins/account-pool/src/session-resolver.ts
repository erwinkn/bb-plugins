// Finds the BB thread behind a Claude Code or Codex session no thread is linked to yet: the one
// running thread whose latest thread/identity event names the session. A lookup runs in the
// background and never delays a request. It is bounded: one pending lookup per session, at most maxConcurrent at
// once, each under its own deadline, and a session is looked up again at most every retryMs. A
// session that arrives while maxConcurrent lookups run waits for a free slot, oldest first. Every
// SDK call gets the lookup's own signal, aborted at the deadline or on dispose, and the lookup stops
// waiting for a call once that signal aborts.
//
// A lookup links only a certain answer: every identity read succeeded and exactly one running
// thread reports the session. A failed read, or two threads reporting the same session, leaves the
// session unresolved; its next request after retryMs looks again.

import { abortable } from "./signals.js";
export interface SessionTimers {
  setTimeout(callback: () => void, milliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realSessionTimers: SessionTimers = {
  setTimeout(callback, milliseconds) {
    const handle = setTimeout(callback, milliseconds);
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
};


export interface SessionResolverDeps {
  now(): number;
  timers: SessionTimers;
  listRunning(signal: AbortSignal): Promise<Array<{ id: string }>>;
  identity(threadId: string, signal: AbortSignal): Promise<string | null>;
  link(threadId: string, sessionId: string): void;
  log(message: string): void;
  timeoutMs?: number;
  retryMs?: number;
  maxConcurrent?: number;
}

const TIMEOUT_MS = 5_000;
const RETRY_MS = 30_000;
const MAX_CONCURRENT = 2;
const MAX_REMEMBERED = 256;

export class SessionResolver {
  private readonly pending = new Map<string, AbortController>();
  // When each session was last looked up, oldest first.
  private readonly attempts = new Map<string, number>();
  // Sessions waiting for a free lookup slot, oldest first.
  private readonly waiting = new Set<string>();
  private disposed = false;

  constructor(private readonly deps: SessionResolverDeps) {}

  private readonly threads = new Map<string, string>();

  threadOf(sessionId: string): string | null {
    return this.threads.get(sessionId) ?? null;
  }

  resolve(sessionId: string): void {
    if (this.threads.has(sessionId)) return;
    if (this.disposed || this.pending.has(sessionId)) return;
    if (this.pending.size >= (this.deps.maxConcurrent ?? MAX_CONCURRENT)) {
      this.waiting.add(sessionId);
      while (this.waiting.size > MAX_REMEMBERED) {
        const oldest = this.waiting.values().next();
        if (!oldest.done) this.waiting.delete(oldest.value);
      }
      return;
    }
    this.waiting.delete(sessionId);
    const now = this.deps.now();
    const last = this.attempts.get(sessionId);
    if (last !== undefined && now - last < (this.deps.retryMs ?? RETRY_MS)) return;
    this.attempts.delete(sessionId);
    this.attempts.set(sessionId, now);
    while (this.attempts.size > MAX_REMEMBERED) {
      const oldest = this.attempts.keys().next();
      if (!oldest.done) this.attempts.delete(oldest.value);
    }
    const controller = new AbortController();
    const timer = this.deps.timers.setTimeout(
      () => controller.abort(new Error("session lookup timed out")),
      this.deps.timeoutMs ?? TIMEOUT_MS,
    );
    this.pending.set(sessionId, controller);
    // The lookup ends once every read has settled, or at the deadline or dispose. Whatever is still
    // running then is aborted before the slot is released.
    void this.lookUp(sessionId, controller.signal).finally(() => {
      this.deps.timers.clearTimeout(timer);
      controller.abort(new Error("session lookup finished"));
      if (this.pending.get(sessionId) === controller) this.pending.delete(sessionId);
      this.startWaiting();
    });
  }

  private startWaiting(): void {
    const max = this.deps.maxConcurrent ?? MAX_CONCURRENT;
    while (!this.disposed && this.pending.size < max) {
      const next = this.waiting.values().next();
      if (next.done) return;
      this.waiting.delete(next.value);
      this.resolve(next.value);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.waiting.clear();
    for (const controller of this.pending.values())
      controller.abort(new Error("Account Pooler stopped"));
    this.pending.clear();
  }

  private async lookUp(sessionId: string, signal: AbortSignal): Promise<void> {
    try {
      const running = await abortable(this.deps.listRunning(signal), signal);
      // allSettled: one failed read must not end the lookup while its siblings still run.
      const identities = await abortable(
        Promise.allSettled(running.map(({ id }) => this.deps.identity(id, signal))),
        signal,
      );
      if (signal.aborted) return;
      const failed = identities.find((result) => result.status === "rejected");
      if (failed !== undefined) throw failed.reason;
      const owners = running.filter((_, index) => {
        const result = identities[index];
        return result?.status === "fulfilled" && result.value === sessionId;
      });
      if (owners.length === 1) {
        const owner = owners[0]!.id;
        for (const [previous, thread] of this.threads)
          if (thread === owner) this.threads.delete(previous);
        this.threads.set(sessionId, owner);
        if (this.threads.size > 1024) this.threads.delete(this.threads.keys().next().value!);
        this.deps.link(owner, sessionId);
      }
    } catch (error) {
      this.deps.log(
        `Account Pooler could not look up the thread of a session: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
