import { describe, expect, it, vi } from "vitest";
import { quotaBannerWatcher, rateLimitFromAgyMessage } from "../src/quota-banner.js";

const NOW = 1_000_000;
const H = 3_600_000;
const M = 60_000;

describe("rateLimitFromAgyMessage", () => {
  it("reads agy's Gemini quota banners and their reset", () => {
    const banner = (tail: string) => `\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. ${tail}\n`;
    expect(rateLimitFromAgyMessage(banner("Resets in 70h45m51s."), NOW)).toEqual({ resetsAtMs: NOW + 70 * H + 45 * M + 51_000 });
    expect(rateLimitFromAgyMessage(banner("Resets in 3d 7h."), NOW)).toEqual({ resetsAtMs: NOW + 79 * H });
    expect(rateLimitFromAgyMessage(banner("Resets in 4h 24m."), NOW)).toEqual({ resetsAtMs: NOW + 4 * H + 24 * M });
    expect(rateLimitFromAgyMessage("Done.\n" + banner("resets in 15m30s"), NOW)).toEqual({ resetsAtMs: NOW + 15 * M + 30_000 });
    expect(rateLimitFromAgyMessage(banner(""), NOW)).toEqual({ resetsAtMs: null });
    expect(rateLimitFromAgyMessage("⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted.", NOW)).toEqual({ resetsAtMs: null });
    expect(rateLimitFromAgyMessage("⚠ individual QUOTA reached. Resets in 2h", NOW)).toEqual({ resetsAtMs: NOW + 2 * H });
  });

  it("ignores third-party quota, other errors and prose about quotas", () => {
    for (const text of [
      "\n⚠ Third-party quota reached. Resets in 4h 24m.\n",
      "\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n",
      "\n⚠ UNAVAILABLE (code 503): The service is currently unavailable.\n",
      "The account hit ⚠ Individual quota reached earlier; Resets in 2h.",
      "Individual quota reached. Resets in 2h.",
      "RESOURCE_EXHAUSTED (code 429) is what Google returns when quota is spent.",
      "Quoted:\n```\n⚠ Individual quota reached. Resets in 2h.\n```",
    ])
      expect(rateLimitFromAgyMessage(text, NOW)).toBeNull();
  });
});

describe("quotaBannerWatcher", () => {
  function setup(pinned = true) {
    let account: string | null = pinned ? "a" : null;
    const rows: { seq: number; type: string; data: unknown }[] = [];
    const list = vi.fn(async ({ types, limit }: { types: readonly string[]; limit?: string }) =>
      rows.filter((r) => types.includes(r.type)).sort((a, b) => b.seq - a.seq).slice(0, Number(limit)),
    );
    const noteRateLimit = vi.fn();
    const watcher = quotaBannerWatcher({
      providerId: "acp-antigravity",
      pinnedAccountId: () => account,
      events: { list } as never,
      noteRateLimit,
      now: () => NOW,
    });
    const turn = (...texts: string[]) => {
      rows.push({ seq: rows.length + 1, type: "client/turn/requested", data: {} });
      for (const text of texts)
        rows.push({ seq: rows.length + 1, type: "item/completed", data: { item: { type: "agentMessage", text } } });
    };
    const thread = { id: "thr_1", providerId: "acp-antigravity" };
    return { watcher, list, noteRateLimit, turn, thread, move: (to: string | null) => (account = to) };
  }
  const QUOTA = "\n⚠ Individual quota reached. Please upgrade your subscription. Resets in 7m54s.\n";

  it("benches the pinned thread's account once per banner, never for a stale one", async () => {
    const s = setup();
    s.turn("Working", QUOTA);
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledWith({ threadId: "thr_1", resetsAtMs: NOW + 7 * M + 54_000 });
    await s.watcher.idle(s.thread); // a second idle of the same turn
    expect(s.noteRateLimit).toHaveBeenCalledTimes(1);
    s.turn("All done."); // the banner now belongs to an earlier turn
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledTimes(1);
    s.turn(QUOTA);
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledTimes(2);
  });

  it("reads no events for other providers or unpinned threads", async () => {
    const other = setup();
    other.turn(QUOTA);
    await other.watcher.idle({ id: "thr_1", providerId: "claude-code" });
    const unpinned = setup(false);
    unpinned.turn(QUOTA);
    await unpinned.watcher.idle(unpinned.thread);
    expect([other.list, unpinned.list, other.noteRateLimit, unpinned.noteRateLimit].map((f) => f.mock.calls.length)).toEqual([0, 0, 0, 0]);
  });

  it("ignores a third-party banner, a banner an older message quoted, and a thread moved mid-read", async () => {
    const s = setup();
    s.turn("\n⚠ Third-party quota reached. Resets in 4h.\n");
    await s.watcher.idle(s.thread);
    s.turn(QUOTA, "Quoting it above; all good now.", "");
    await s.watcher.idle(s.thread);
    s.turn(QUOTA);
    const idle = s.watcher.idle(s.thread);
    s.move("b");
    await idle;
    expect(s.noteRateLimit).not.toHaveBeenCalled();
  });
});
