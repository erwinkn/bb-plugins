import type { BbPluginApi } from "@get-bb/plugin-sdk";

/**
 * `agy acp` catches executor errors, prints a trailing `⚠ ...` line as assistant text,
 * and ends the turn "completed" (`thread.idle`, never `turn.failed`). This module handles
 * both terminal banners on `thread.idle`:
 * - `⚠ INVALID_ARGUMENT (code 400)` — retried up to `INVALID_RETRIES` times for any
 *   `acp-antigravity` thread (regular, pinned, child, or Initiative).
 * - `⚠ Individual quota reached` / `⚠ RESOURCE_EXHAUSTED (code 429)` — benches the pinned
 *   account and, if another healthy account exists, automatically sends one continuation
 *   turn so `contributeEnv` rotates accounts with session carryover.
 */

export const INVALID_RETRIES = 2;
export const QUOTA_SWAP_RETRIES = 1;

export const QUOTA_SWAP_RETRY_PROMPT =
  "The previous Antigravity account reached its Gemini quota and has been rotated out. Continue from where you left off.";

export function invalidArgumentRetryPrompt(line: string): string {
  return `Your last turn stopped mid-tool-call because Antigravity returned HTTP 400 (${line}). Please retry the last step without batching tool calls.`;
}

// agy's banner is the last line of the turn's last message; anchoring to it keeps prose and
// quoted banners out. "Third-party quota reached" is the Claude/GPT quota, not the Gemini account's.
const QUOTA_BANNER = /^⚠ (?:individual quota reached|resource_exhausted \(code 429\))/iu;
const INVALID_ARGUMENT_BANNER = /^⚠ INVALID_ARGUMENT \(code 400\)(?:$|:|\s)/u;
const RESET = /\bresets in ((?:\d+ *[dhms](?![a-z]) *)+)/iu;
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

function lastLine(text: string): string {
  return text.trimEnd().split("\n").at(-1)!.trim();
}

/**
 * Reads the agy Gemini quota banner ending an assistant message. Returns when the account
 * unblocks ("Resets in 3d 7h", "4h 24m", "15m30s"; null when it names no time),
 * or null when the text holds no such banner.
 */
export function rateLimitFromAgyMessage(text: string, nowMs: number): { resetsAtMs: number | null } | null {
  const line = lastLine(text);
  if (!QUOTA_BANNER.test(line)) return null;
  const span = RESET.exec(line)?.[1] ?? "";
  const ms = [...span.matchAll(/(\d+) *([dhms])/giu)].reduce(
    (sum, [, n, unit]) => sum + Number(n) * UNIT_MS[unit!.toLowerCase()]!,
    0,
  );
  return { resetsAtMs: ms > 0 ? nowMs + ms : null };
}

/**
 * Reads an agy mid-stream HTTP 400 (`⚠ INVALID_ARGUMENT (code 400)...`) banner ending
 * an assistant message, or null when the text does not end with one.
 */
export function invalidArgumentFromAgyMessage(text: string): { line: string } | null {
  const line = lastLine(text);
  return INVALID_ARGUMENT_BANNER.test(line) ? { line } : null;
}

/**
 * Watches `thread.idle` (and `turn.failed` failover) for Antigravity threads:
 * - Retries mid-stream HTTP 400 banners up to `INVALID_RETRIES` times per clean-turn epoch.
 * - Benches the pinned account on Gemini quota banners and automatically continues once
 *   when another healthy account is available in the pool.
 * - Deduplicates by event `seq` / `requestId` and serializes per-thread work so racing
 *   events never double-bench, double-retry, or cancel each other mid-flight.
 */
export function quotaBannerWatcher(o: {
  providerId: string;
  pinnedAccountId: (threadId: string) => string | null;
  events: Pick<BbPluginApi["sdk"]["threads"]["events"], "list">;
  noteRateLimit: (input: { threadId: string; resetsAtMs: number | null }) => string | null | void;
  hasHealthyAlternative?: (excludeAccountId: string) => Promise<boolean> | boolean;
  send?: (input: { threadId: string; text: string }) => Promise<unknown>;
  retry?: (input: { threadId: string; turnRequestId: string; reason: string }) => Promise<unknown>;
  now?: () => number;
}) {
  const chains = new Map<string, Promise<void>>();
  /** Cancelled only by `forget(threadId)` or `dispose()`, never by sibling events. */
  const gates = new Map<string, { cancelled: boolean }>();
  const handledSeq = new Map<string, number>();
  const invalidRetries = new Map<string, number>();
  const quotaSwaps = new Map<string, number>();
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
      // Snapshot before awaiting: if the thread moves accounts mid-read, the banner
      // belonged to the old account and must not bench the new one.
      const pinnedBefore = o.pinnedAccountId(threadId);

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

        // Only reset counters when a turn provably finished cleanly with a non-banner
        // assistant message; a missing message can occur when a queued idle arrives after
        // send()/retry() has already written the next `client/turn/requested`.
        if (!latest) return;

        const invalid = invalidArgumentFromAgyMessage(latest.text);
        const limit = invalid ? null : rateLimitFromAgyMessage(latest.text, (o.now ?? Date.now)());
        if (!invalid && !limit) {
          invalidRetries.delete(threadId);
          quotaSwaps.delete(threadId);
          return;
        }

        if (latest.seq <= (handledSeq.get(threadId) ?? -1)) return;

        if (invalid) {
          handledSeq.set(threadId, latest.seq);
          const count = invalidRetries.get(threadId) ?? 0;
          if (count >= INVALID_RETRIES || !o.send) return;
          invalidRetries.set(threadId, count + 1);
          await o.send({ threadId, text: invalidArgumentRetryPrompt(invalid.line) });
          return;
        }

        // Gemini quota banner: bench only if the thread is still pinned to the same account.
        if (!pinnedBefore || o.pinnedAccountId(threadId) !== pinnedBefore) return;
        handledSeq.set(threadId, latest.seq);
        const benched = o.noteRateLimit({ threadId, resetsAtMs: limit!.resetsAtMs });
        if (benched === null) return;
        const exhaustedAccountId = typeof benched === "string" ? benched : pinnedBefore;

        const swaps = quotaSwaps.get(threadId) ?? 0;
        if (swaps >= QUOTA_SWAP_RETRIES || !o.hasHealthyAlternative || !o.send) return;
        const hasAlt = await o.hasHealthyAlternative(exhaustedAccountId);
        if (disposed || gate.cancelled || !hasAlt) return;
        quotaSwaps.set(threadId, swaps + 1);
        await o.send({ threadId, text: QUOTA_SWAP_RETRY_PROMPT });
      });
    },

    onFailover(input: {
      threadId: string;
      requestId: string;
      attemptNumber?: number;
      benchedAccountId: string;
      reason: string;
    }): Promise<void> {
      if (disposed || !o.hasHealthyAlternative || !o.retry) return Promise.resolve();
      const { threadId, requestId, benchedAccountId, reason } = input;
      if ((input.attemptNumber ?? 1) > QUOTA_SWAP_RETRIES) return Promise.resolve();

      return enqueue(threadId, async (gate) => {
        if (seenRequests.get(threadId) === requestId) return;
        seenRequests.set(threadId, requestId);
        const swaps = quotaSwaps.get(threadId) ?? 0;
        if (swaps >= QUOTA_SWAP_RETRIES) return;
        const hasAlt = await o.hasHealthyAlternative!(benchedAccountId);
        if (disposed || gate.cancelled || !hasAlt) return;
        quotaSwaps.set(threadId, swaps + 1);
        await o.retry!({ threadId, turnRequestId: requestId, reason });
      });
    },

    forget(threadId: string): void {
      const gate = gates.get(threadId);
      if (gate) gate.cancelled = true;
      gates.delete(threadId);
      handledSeq.delete(threadId);
      invalidRetries.delete(threadId);
      quotaSwaps.delete(threadId);
      seenRequests.delete(threadId);
    },

    dispose(): void {
      disposed = true;
      for (const gate of gates.values()) gate.cancelled = true;
      gates.clear();
      handledSeq.clear();
      invalidRetries.clear();
      quotaSwaps.clear();
      seenRequests.clear();
      chains.clear();
    },
  };
}
