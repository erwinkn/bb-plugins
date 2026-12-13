import { describe, expect, it, vi } from "vitest";
import {
  INVALID_RETRIES,
  QUOTA_SWAP_RETRY_PROMPT,
  invalidArgumentFromAgyMessage,
  invalidArgumentRetryPrompt,
  quotaBannerWatcher,
  rateLimitFromAgyMessage,
} from "../src/quota-banner.js";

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

describe("invalidArgumentFromAgyMessage", () => {
  it("matches trailing HTTP 400 INVALID_ARGUMENT banners", () => {
    expect(
      invalidArgumentFromAgyMessage("Partial reply\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n"),
    ).toEqual({ line: "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument." });
    expect(invalidArgumentFromAgyMessage("⚠ INVALID_ARGUMENT (code 400)")).toEqual({
      line: "⚠ INVALID_ARGUMENT (code 400)",
    });
  });

  it("ignores prose, fenced examples, and other status codes", () => {
    for (const text of [
      "The model hit ⚠ INVALID_ARGUMENT (code 400): bad request earlier.",
      "Quoted:\n```\n⚠ INVALID_ARGUMENT (code 400): bad\n```",
      "⚠ UNAVAILABLE (code 503): try again later.",
      "⚠ Individual quota reached. Resets in 2h.",
      "INVALID_ARGUMENT (code 400): missing warning symbol",
    ])
      expect(invalidArgumentFromAgyMessage(text)).toBeNull();
  });
});

describe("quotaBannerWatcher", () => {
  function setup(opts?: { pinned?: boolean; hasAlternative?: boolean }) {
    let account: string | null = (opts?.pinned ?? true) ? "a" : null;
    let hasAlternative = opts?.hasAlternative ?? false;
    const rows: { seq: number; type: string; data: unknown }[] = [];
    const list = vi.fn(async ({ types, limit }: { types: readonly string[]; limit?: string }) =>
      rows.filter((r) => types.includes(r.type)).sort((a, b) => b.seq - a.seq).slice(0, Number(limit)),
    );
    const noteRateLimit = vi.fn(() => account);
    const hasHealthyAlternative = vi.fn(async () => hasAlternative);
    const send = vi.fn(async () => ({}));
    const retry = vi.fn(async () => ({}));
    const watcher = quotaBannerWatcher({
      providerId: "acp-antigravity",
      pinnedAccountId: () => account,
      events: { list } as never,
      noteRateLimit,
      hasHealthyAlternative,
      send,
      retry,
      now: () => NOW,
    });
    const turn = (...texts: string[]) => {
      rows.push({ seq: rows.length + 1, type: "client/turn/requested", data: {} });
      for (const text of texts)
        rows.push({ seq: rows.length + 1, type: "item/completed", data: { item: { type: "agentMessage", text } } });
    };
    const thread = { id: "thr_1", providerId: "acp-antigravity" };
    return {
      watcher,
      list,
      noteRateLimit,
      hasHealthyAlternative,
      send,
      retry,
      turn,
      thread,
      move: (to: string | null) => (account = to),
      setAlternative: (value: boolean) => (hasAlternative = value),
    };
  }
  const QUOTA = "\n⚠ Individual quota reached. Please upgrade your subscription. Resets in 7m54s.\n";
  const INVALID = "Working...\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n";

  it("benches the pinned thread's account once per banner, never for a stale one", async () => {
    const s = setup();
    s.turn("Working", QUOTA);
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledWith({ threadId: "thr_1", resetsAtMs: NOW + 7 * M + 54_000 });
    expect(s.send).not.toHaveBeenCalled(); // no healthy alternative
    await s.watcher.idle(s.thread); // a second idle of the same turn
    expect(s.noteRateLimit).toHaveBeenCalledTimes(1);
    s.turn("All done."); // the banner now belongs to an earlier turn
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledTimes(1);
    s.turn(QUOTA);
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledTimes(2);
  });

  it("auto-continues once on Gemini quota banner when a healthy alternative exists, and stops on consecutive hit", async () => {
    const s = setup({ hasAlternative: true });
    s.turn(QUOTA);
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledTimes(1);
    expect(s.hasHealthyAlternative).toHaveBeenCalledWith("a");
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(s.send).toHaveBeenCalledWith({ threadId: "thr_1", text: QUOTA_SWAP_RETRY_PROMPT });

    // Second consecutive quota hit on the rotated account does NOT loop even if a 3rd account is healthy.
    s.move("b");
    s.turn(QUOTA);
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledTimes(2);
    expect(s.send).toHaveBeenCalledTimes(1);

    // A clean turn resets the swap cap.
    s.turn("Finished the step cleanly.");
    await s.watcher.idle(s.thread);
    s.turn(QUOTA);
    await s.watcher.idle(s.thread);
    expect(s.send).toHaveBeenCalledTimes(2);
  });

  it("does not retry on Gemini quota banner when all accounts are exhausted", async () => {
    const s = setup({ hasAlternative: false });
    s.turn(QUOTA);
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledTimes(1);
    expect(s.hasHealthyAlternative).toHaveBeenCalledWith("a");
    expect(s.send).not.toHaveBeenCalled();
  });

  it("retries HTTP 400 up to INVALID_RETRIES times, stops on 3rd, and resets after a clean turn", async () => {
    const s = setup();
    const expectedLine = "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.";

    s.turn(INVALID);
    await s.watcher.idle(s.thread);
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(s.send).toHaveBeenLastCalledWith({
      threadId: "thr_1",
      text: invalidArgumentRetryPrompt(expectedLine),
    });

    // Duplicate thread.idle on the same seq never double-retries.
    await s.watcher.idle(s.thread);
    expect(s.send).toHaveBeenCalledTimes(1);

    // 2nd HTTP 400 retries once more.
    s.turn(INVALID);
    await s.watcher.idle(s.thread);
    expect(s.send).toHaveBeenCalledTimes(2);

    // 3rd consecutive HTTP 400 stops (INVALID_RETRIES === 2).
    expect(INVALID_RETRIES).toBe(2);
    s.turn(INVALID);
    await s.watcher.idle(s.thread);
    expect(s.send).toHaveBeenCalledTimes(2);

    // A clean turn resets the counter.
    s.turn("All good now.");
    await s.watcher.idle(s.thread);
    s.turn(INVALID);
    await s.watcher.idle(s.thread);
    expect(s.send).toHaveBeenCalledTimes(3);
    expect(s.noteRateLimit).not.toHaveBeenCalled();
  });

  it("retries HTTP 400 on unpinned acp-antigravity threads, ignores other providers, and never benches unpinned threads", async () => {
    const other = setup();
    other.turn(INVALID);
    await other.watcher.idle({ id: "thr_1", providerId: "claude-code" });
    expect(other.list).not.toHaveBeenCalled();
    expect(other.send).not.toHaveBeenCalled();

    const unpinned = setup({ pinned: false, hasAlternative: true });
    unpinned.turn(QUOTA);
    await unpinned.watcher.idle(unpinned.thread);
    expect(unpinned.noteRateLimit).not.toHaveBeenCalled();
    expect(unpinned.send).not.toHaveBeenCalled();

    unpinned.turn(INVALID);
    await unpinned.watcher.idle(unpinned.thread);
    expect(unpinned.send).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent thread.idle events on the same seq and cleans up on forget()", async () => {
    const s = setup();
    s.turn(INVALID);
    await Promise.all([s.watcher.idle(s.thread), s.watcher.idle(s.thread)]);
    expect(s.send).toHaveBeenCalledTimes(1);

    // Hit cap, then forget() resets state.
    s.turn(INVALID);
    await s.watcher.idle(s.thread);
    s.turn(INVALID);
    await s.watcher.idle(s.thread);
    expect(s.send).toHaveBeenCalledTimes(2);

    s.watcher.forget(s.thread.id);
    s.turn(INVALID);
    await s.watcher.idle(s.thread);
    expect(s.send).toHaveBeenCalledTimes(3);
  });

  it("ignores a third-party banner, a banner an older message quoted, and a thread moved mid-read", async () => {
    const s = setup({ hasAlternative: true });
    s.turn("\n⚠ Third-party quota reached. Resets in 4h.\n");
    await s.watcher.idle(s.thread);
    s.turn(QUOTA, "Quoting it above; all good now.", "");
    await s.watcher.idle(s.thread);
    s.turn(QUOTA);
    const idle = s.watcher.idle(s.thread);
    s.move("b");
    await idle;
    expect(s.noteRateLimit).not.toHaveBeenCalled();
    expect(s.send).not.toHaveBeenCalled();
  });

  it("retries once on turn.failed failover when a healthy alternative exists", async () => {
    const s = setup({ hasAlternative: true });
    await s.watcher.onFailover({
      threadId: "thr_1",
      requestId: "req_1",
      attemptNumber: 1,
      benchedAccountId: "a",
      reason: "Rotated",
    });
    expect(s.retry).toHaveBeenCalledTimes(1);
    expect(s.retry).toHaveBeenCalledWith({ threadId: "thr_1", turnRequestId: "req_1", reason: "Rotated" });

    // Duplicate requestId or attemptNumber > 1 is ignored.
    await s.watcher.onFailover({
      threadId: "thr_1",
      requestId: "req_1",
      attemptNumber: 1,
      benchedAccountId: "a",
      reason: "Rotated",
    });
    await s.watcher.onFailover({
      threadId: "thr_1",
      requestId: "req_2",
      attemptNumber: 2,
      benchedAccountId: "b",
      reason: "Rotated",
    });
    expect(s.retry).toHaveBeenCalledTimes(1);

    // Without a healthy alternative, nothing retries.
    s.watcher.forget("thr_1");
    s.setAlternative(false);
    await s.watcher.onFailover({
      threadId: "thr_1",
      requestId: "req_3",
      attemptNumber: 1,
      benchedAccountId: "a",
      reason: "Rotated",
    });
    expect(s.retry).toHaveBeenCalledTimes(1);
  });

  it("does not drop retry or bypass cap when duplicate idle arrives mid-hasHealthyAlternative or mid-send", async () => {
    let releaseAlt!: (value: boolean) => void;
    const altPromise = new Promise<boolean>((r) => (releaseAlt = r));
    let account = "a";
    const rows: { seq: number; type: string; data: unknown }[] = [];
    const list = vi.fn(async ({ types, limit }: { types: readonly string[]; limit?: string }) =>
      rows.filter((r) => types.includes(r.type)).sort((a, b) => b.seq - a.seq).slice(0, Number(limit)),
    );
    const noteRateLimit = vi.fn(() => account);
    let callCount = 0;
    const hasHealthyAlternative = vi.fn(() => {
      callCount += 1;
      return callCount === 1 ? altPromise : Promise.resolve(true);
    });
    const send = vi.fn(async () => {
      // Simulate BB recording the next turn's client/turn/requested immediately on send().
      rows.push({ seq: rows.length + 1, type: "client/turn/requested", data: {} });
    });
    const watcher = quotaBannerWatcher({
      providerId: "acp-antigravity",
      pinnedAccountId: () => account,
      events: { list } as never,
      noteRateLimit,
      hasHealthyAlternative,
      send,
      now: () => NOW,
    });
    const thread = { id: "thr_1", providerId: "acp-antigravity" };
    rows.push({ seq: 1, type: "client/turn/requested", data: {} });
    rows.push({ seq: 2, type: "item/completed", data: { item: { type: "agentMessage", text: QUOTA } } });

    const idle1 = watcher.idle(thread);
    await vi.waitFor(() => expect(hasHealthyAlternative).toHaveBeenCalledTimes(1));
    // Duplicate idle arrives while idle1 is awaiting hasHealthyAlternative.
    const idle2 = watcher.idle(thread);
    releaseAlt(true);
    await Promise.all([idle1, idle2]);

    // idle1 must NOT have been cancelled; idle2 must NOT have reset quotaSwaps on !latest.
    expect(send).toHaveBeenCalledTimes(1);
    account = "b";
    rows.push({ seq: rows.length + 1, type: "item/completed", data: { item: { type: "agentMessage", text: QUOTA } } });
    await watcher.idle(thread);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("serializes idle and onFailover without cancelling each other and enforces shared 1x swap cap", async () => {
    let releaseAlt!: (value: boolean) => void;
    const altPromise = new Promise<boolean>((r) => (releaseAlt = r));
    const rows: { seq: number; type: string; data: unknown }[] = [
      { seq: 1, type: "client/turn/requested", data: {} },
    ];
    const list = vi.fn(async ({ types, limit }: { types: readonly string[]; limit?: string }) =>
      rows.filter((r) => types.includes(r.type)).sort((a, b) => b.seq - a.seq).slice(0, Number(limit)),
    );
    const hasHealthyAlternative = vi.fn(() => altPromise);
    const send = vi.fn(async () => ({}));
    const retry = vi.fn(async () => ({}));
    const watcher = quotaBannerWatcher({
      providerId: "acp-antigravity",
      pinnedAccountId: () => "a",
      events: { list } as never,
      noteRateLimit: vi.fn(() => "a"),
      hasHealthyAlternative,
      send,
      retry,
      now: () => NOW,
    });
    const thread = { id: "thr_1", providerId: "acp-antigravity" };

    const failover = watcher.onFailover({
      threadId: "thr_1",
      requestId: "req_1",
      attemptNumber: 1,
      benchedAccountId: "a",
      reason: "Rotated",
    });
    await vi.waitFor(() => expect(hasHealthyAlternative).toHaveBeenCalledTimes(1));
    // A delayed idle arrives while onFailover is awaiting hasHealthyAlternative.
    const idle = watcher.idle(thread);
    releaseAlt(true);
    await Promise.all([failover, idle]);
    expect(retry).toHaveBeenCalledTimes(1);

    // Next turn ends with a quota banner: shared 1x swap cap prevents a second swap.
    rows.push({ seq: 2, type: "client/turn/requested", data: {} });
    rows.push({ seq: 3, type: "item/completed", data: { item: { type: "agentMessage", text: QUOTA } } });
    await watcher.idle(thread);
    expect(send).not.toHaveBeenCalled();

    // Symmetrically: quota banner on idle followed by onFailover does not double-swap.
    watcher.forget("thr_1");
    hasHealthyAlternative.mockResolvedValue(true);
    rows.push({ seq: 4, type: "client/turn/requested", data: {} });
    rows.push({ seq: 5, type: "item/completed", data: { item: { type: "agentMessage", text: QUOTA } } });
    await watcher.idle(thread);
    expect(send).toHaveBeenCalledTimes(1);
    await watcher.onFailover({
      threadId: "thr_1",
      requestId: "req_2",
      attemptNumber: 1,
      benchedAccountId: "b",
      reason: "Rotated",
    });
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("aborts in-flight hasHealthyAlternative on forget() / dispose() and recovers after send() rejection", async () => {
    let releaseAlt!: (value: boolean) => void;
    const altPromise = new Promise<boolean>((r) => (releaseAlt = r));
    const rows: { seq: number; type: string; data: unknown }[] = [
      { seq: 1, type: "client/turn/requested", data: {} },
      { seq: 2, type: "item/completed", data: { item: { type: "agentMessage", text: QUOTA } } },
    ];
    const list = vi.fn(async ({ types, limit }: { types: readonly string[]; limit?: string }) =>
      rows.filter((r) => types.includes(r.type)).sort((a, b) => b.seq - a.seq).slice(0, Number(limit)),
    );
    const hasHealthyAlternative = vi.fn(() => altPromise);
    const send = vi.fn(async () => ({}));
    const watcher = quotaBannerWatcher({
      providerId: "acp-antigravity",
      pinnedAccountId: () => "a",
      events: { list } as never,
      noteRateLimit: vi.fn(() => "a"),
      hasHealthyAlternative,
      send,
      now: () => NOW,
    });
    const thread = { id: "thr_1", providerId: "acp-antigravity" };

    const pending = watcher.idle(thread);
    await vi.waitFor(() => expect(hasHealthyAlternative).toHaveBeenCalledTimes(1));
    watcher.forget("thr_1");
    releaseAlt(true);
    await pending;
    expect(send).not.toHaveBeenCalled();

    // A rejected send() does not poison the per-thread chain for later turns.
    send.mockRejectedValueOnce(new Error("transient send failure")).mockResolvedValueOnce({});
    rows.push({ seq: 3, type: "client/turn/requested", data: {} });
    rows.push({ seq: 4, type: "item/completed", data: { item: { type: "agentMessage", text: INVALID } } });
    await expect(watcher.idle(thread)).rejects.toThrow("transient send failure");
    rows.push({ seq: 5, type: "client/turn/requested", data: {} });
    rows.push({ seq: 6, type: "item/completed", data: { item: { type: "agentMessage", text: INVALID } } });
    await watcher.idle(thread);
    expect(send).toHaveBeenCalledTimes(2);

    // dispose() aborts any in-flight check as well.
    let releaseDisposeAlt!: (value: boolean) => void;
    hasHealthyAlternative.mockImplementationOnce(() => new Promise<boolean>((r) => (releaseDisposeAlt = r)));
    rows.push({ seq: 7, type: "client/turn/requested", data: {} });
    rows.push({ seq: 8, type: "item/completed", data: { item: { type: "agentMessage", text: QUOTA } } });
    const pendingDispose = watcher.idle(thread);
    await vi.waitFor(() => expect(hasHealthyAlternative).toHaveBeenCalledTimes(2));
    watcher.dispose();
    releaseDisposeAlt(true);
    await pendingDispose;
    expect(send).toHaveBeenCalledTimes(2);
  });
});
