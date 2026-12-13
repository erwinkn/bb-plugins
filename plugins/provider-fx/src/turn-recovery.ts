import type { BbPluginApi } from "@get-bb/plugin-sdk";

/**
 * Automatic failover continuation for `acp-fx` threads:
 * - On `thread.idle`: catches terminal rate-limit / quota error banners ending the final
 *   assistant message (when a turn finishes `completed` with an error banner rather than
 *   emitting `turn.failed`), benches the pinned account, and sends one continuation turn
 *   if another healthy account is available in the pool.
 * - On `turn.failed`: after `pool.noteRateLimit` / `pool.noteAuthFailure` benches the
 *   account, retries the failed turn once via `bb.sdk.threads.retry` if another healthy
 *   account exists (BB's built-in `provider-retry` only handles Codex and Claude Code).
 */

export const FX_SWAP_RETRIES = 1;

export const FX_SWAP_RETRY_PROMPT =
  "The previous fx account hit a rate limit and has been rotated out. Continue from where you left off.";

// Require an error-banner prefix anchored to the last non-empty line AND an explicit
// quota/rate-limit exhaustion signal so normal prose, test failure summaries, or warning
// callouts mentioning 429 / rate limits never trigger failover.
const ERROR_PREFIX =
  /^(?:⚠\s+(?!(?:note|warning|caution|tip|reminder)\b\s*[:\-])|\[error\]\s+|(?:api\s+)?error(?:\s*\([^)]*\))?\s*:\s*|http\s+429(?:\s*[:(-]|$)|resource_exhausted\s*[:(])/iu;
const QUOTA_SIGNAL =
  /\b(?:resource_exhausted|too many requests|(?:http|code|status)\s+429|429\s+(?:too many|resource_exhausted|rate[\s-]?limit|quota)|quota\s+(?:reached|exceeded|exhausted|limit\s+(?:reached|exceeded))|rate[\s-]?limit(?:ed|\s+(?:reached|exceeded|hit)))\b|\b429\s*:|\(429\)/iu;
const RESET = /\b(?:resets|try again|retry)\s+in\s+((?:\d+\s*[dhms](?![a-z])\s*)+)/iu;
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

/**
 * Reads a terminal rate-limit or quota error banner ending an `fx` assistant message.
 * Returns `{ resetsAtMs }` (or `resetsAtMs: null` when no reset window is named), or
 * `null` when the text does not end with such a banner.
 */
export function rateLimitFromFxMessage(text: string, nowMs: number): { resetsAtMs: number | null } | null {
  const line = text.trimEnd().split("\n").at(-1)!.trim();
  if (!ERROR_PREFIX.test(line) || !QUOTA_SIGNAL.test(line)) return null;
  const span = RESET.exec(line)?.[1] ?? "";
  const ms = [...span.matchAll(/(\d+)\s*([dhms])/giu)].reduce(
    (sum, [, n, unit]) => sum + Number(n) * UNIT_MS[unit!.toLowerCase()]!,
    0,
  );
  return { resetsAtMs: ms > 0 ? nowMs + ms : null };
}

/**
 * Watches `thread.idle` and `turn.failed` failover for pinned `acp-fx` threads.
 * Capped at `FX_SWAP_RETRIES` (1) automatic swap continuation per clean-turn epoch,
 * deduplicated by event `seq` / `requestId`, and serialized per thread.
 */
export function fxTurnRecoveryWatcher(o: {
  providerId: string;
  pinnedAccountId: (threadId: string) => string | null;
  events: Pick<BbPluginApi["sdk"]["threads"]["events"], "list">;
  noteRateLimit: (input: { threadId: string; resetsAtMs: number | null }) => string | null | void;
  hasHealthyAlternative: (excludeAccountId: string) => Promise<boolean> | boolean;
  send: (input: { threadId: string; text: string }) => Promise<unknown>;
  retry?: (input: { threadId: string; turnRequestId: string; reason: string }) => Promise<unknown>;
  now?: () => number;
}) {
  const chains = new Map<string, Promise<void>>();
  /** Cancelled only by `forget(threadId)` or `dispose()`, never by sibling events. */
  const gates = new Map<string, { cancelled: boolean }>();
  const handledSeq = new Map<string, number>();
  const swapRetries = new Map<string, number>();
  const seenRequests = new Map<string, string>();
  let disposed = false;

  function enqueue(threadId: string, step: (gate: { cancelled: boolean }) => Promise<void>): Promise<void> {
    let gate = gates.get(threadId);
    if (!gate) {
      gate = { cancelled: false };
      gates.set(threadId, gate);
    }
    const myGate = gate;
    const prev = chains.get(threadId) ?? Promise.resolve();
    const run = prev.then(async () => {
      if (disposed || myGate.cancelled) return;
      await step(myGate);
    });
    const settled = run.catch(() => {});
    chains.set(threadId, settled);
    void settled.then(() => {
      if (chains.get(threadId) === settled) {
        chains.delete(threadId);
        if (gates.get(threadId) === myGate) gates.delete(threadId);
      }
    });
    return run;
  }

  return {
    idle(thread: { id: string; providerId: string }): Promise<void> {
      if (disposed || thread.providerId !== o.providerId) return Promise.resolve();
      const threadId = thread.id;
      const pinnedBefore = o.pinnedAccountId(threadId);
      if (!pinnedBefore) return Promise.resolve();

      return enqueue(threadId, async (gate) => {
        const [[request], items] = await Promise.all([
          o.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "1" }),
          o.events.list({ threadId, types: ["item/completed"], order: "desc", limit: "10" }),
        ]);
        if (disposed || gate.cancelled) return;

        let latest: { seq: number; text: string } | null = null;
        for (const row of items) {
          if (request && row.seq <= request.seq) break;
          if (row.type !== "item/completed" || row.data.item.type !== "agentMessage" || !row.data.item.text.trim()) {
            continue;
          }
          latest = { seq: row.seq, text: row.data.item.text };
          break;
        }

        // Only reset swapRetries when a turn provably finished cleanly with a non-banner
        // assistant message; a missing message can occur when a queued idle arrives after
        // send()/retry() has already written the next `client/turn/requested`.
        if (!latest) return;

        const limit = rateLimitFromFxMessage(latest.text, (o.now ?? Date.now)());
        if (!limit) {
          swapRetries.delete(threadId);
          return;
        }

        if (latest.seq <= (handledSeq.get(threadId) ?? -1)) return;
        if (o.pinnedAccountId(threadId) !== pinnedBefore) return;
        handledSeq.set(threadId, latest.seq);

        const benched = o.noteRateLimit({ threadId, resetsAtMs: limit.resetsAtMs });
        if (benched === null) return;
        const exhaustedAccountId = typeof benched === "string" ? benched : pinnedBefore;

        const swaps = swapRetries.get(threadId) ?? 0;
        if (swaps >= FX_SWAP_RETRIES) return;
        const hasAlt = await o.hasHealthyAlternative(exhaustedAccountId);
        if (disposed || gate.cancelled || !hasAlt) return;
        swapRetries.set(threadId, swaps + 1);
        await o.send({ threadId, text: FX_SWAP_RETRY_PROMPT });
      });
    },

    onFailover(input: {
      threadId: string;
      requestId: string;
      attemptNumber?: number;
      benchedAccountId: string;
      reason: string;
    }): Promise<void> {
      if (disposed || !o.retry) return Promise.resolve();
      const { threadId, requestId, benchedAccountId, reason } = input;
      if ((input.attemptNumber ?? 1) > FX_SWAP_RETRIES) return Promise.resolve();

      return enqueue(threadId, async (gate) => {
        if (seenRequests.get(threadId) === requestId) return;
        seenRequests.set(threadId, requestId);
        const swaps = swapRetries.get(threadId) ?? 0;
        if (swaps >= FX_SWAP_RETRIES) return;
        const hasAlt = await o.hasHealthyAlternative(benchedAccountId);
        if (disposed || gate.cancelled || !hasAlt) return;
        swapRetries.set(threadId, swaps + 1);
        await o.retry!({ threadId, turnRequestId: requestId, reason });
      });
    },

    forget(threadId: string): void {
      const gate = gates.get(threadId);
      if (gate) gate.cancelled = true;
      gates.delete(threadId);
      handledSeq.delete(threadId);
      swapRetries.delete(threadId);
      seenRequests.delete(threadId);
    },

    dispose(): void {
      disposed = true;
      for (const gate of gates.values()) gate.cancelled = true;
      gates.clear();
      handledSeq.clear();
      swapRetries.clear();
      seenRequests.clear();
      chains.clear();
    },
  };
}
