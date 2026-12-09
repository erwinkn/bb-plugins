import type { BbPluginApi } from "@get-bb/plugin-sdk";

/**
 * `agy acp` does not fail a turn when Gemini's quota runs out: it appends
 * `\n⚠ Individual quota reached. … Resets in 70h45m51s.\n` as assistant text and
 * ends the turn "completed", so `turn.failed` never fires. These read that banner.
 */

// agy's banner is the last line of the turn's last message; anchoring to it keeps prose and
// quoted banners out. "Third-party quota reached" is the Claude/GPT quota, not the Gemini account's.
const BANNER = /^⚠ (?:individual quota reached|resource_exhausted \(code 429\))/iu;
const RESET = /\bresets in ((?:\d+ *[dhms](?![a-z]) *)+)/iu;
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

/**
 * Reads the agy Gemini quota banner ending an assistant message. Returns when the account
 * unblocks ("Resets in 3d 7h", "4h 24m", "15m30s"; null when it names no time),
 * or null when the text holds no such banner.
 */
export function rateLimitFromAgyMessage(text: string, nowMs: number): { resetsAtMs: number | null } | null {
  const line = text.trimEnd().split("\n").at(-1)!.trim();
  if (!BANNER.test(line)) return null;
  const span = RESET.exec(line)?.[1] ?? "";
  const ms = [...span.matchAll(/(\d+) *([dhms])/giu)].reduce(
    (sum, [, n, unit]) => sum + Number(n) * UNIT_MS[unit!.toLowerCase()]!,
    0,
  );
  return { resetsAtMs: ms > 0 ? nowMs + ms : null };
}

/**
 * On `thread.idle` of a pinned Antigravity thread, benches its account when the
 * last message of the turn that just ended is a quota banner. Only items after the
 * turn's `client/turn/requested` count, and each banner counts once, so a stale
 * banner never benches an account again. A thread moved to another account while
 * the events were read is left alone: the banner was about the old one.
 */
export function quotaBannerWatcher(o: {
  providerId: string;
  pinnedAccountId: (threadId: string) => string | null;
  events: Pick<BbPluginApi["sdk"]["threads"]["events"], "list">;
  noteRateLimit: (input: { threadId: string; resetsAtMs: number | null }) => unknown;
  now?: () => number;
}) {
  const handled = new Map<string, number>();
  return {
    async idle(thread: { id: string; providerId: string }): Promise<void> {
      const threadId = thread.id,
        account = thread.providerId === o.providerId ? o.pinnedAccountId(threadId) : null;
      if (!account) return;
      const [request] = await o.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "1" });
      const items = await o.events.list({ threadId, types: ["item/completed"], order: "desc", limit: "10" });
      for (const row of items) {
        if (request && row.seq <= request.seq) return;
        if (row.type !== "item/completed" || row.data.item.type !== "agentMessage" || !row.data.item.text.trim()) continue;
        const limit = rateLimitFromAgyMessage(row.data.item.text, (o.now ?? Date.now)());
        if (!limit || row.seq <= (handled.get(threadId) ?? -1) || o.pinnedAccountId(threadId) !== account) return;
        handled.set(threadId, row.seq);
        o.noteRateLimit({ threadId, resetsAtMs: limit.resetsAtMs });
        return;
      }
    },
    forget(threadId: string): void {
      handled.delete(threadId);
    },
  };
}
