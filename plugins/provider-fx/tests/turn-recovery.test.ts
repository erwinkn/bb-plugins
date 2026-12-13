import { describe, expect, it, vi } from "vitest";
import {
  FX_SWAP_RETRIES,
  FX_SWAP_RETRY_PROMPT,
  fxTurnRecoveryWatcher,
  rateLimitFromFxMessage,
} from "../src/turn-recovery.js";

const NOW = 2_000_000;
const H = 3_600_000;
const M = 60_000;

describe("rateLimitFromFxMessage", () => {
  it("matches terminal rate-limit and quota error banners and parses reset durations", () => {
    expect(rateLimitFromFxMessage("Partial output\n⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded.\n", NOW)).toEqual({
      resetsAtMs: null,
    });
    expect(rateLimitFromFxMessage("⚠ Individual quota reached. Resets in 2h 30m.", NOW)).toEqual({
      resetsAtMs: NOW + 2 * H + 30 * M,
    });
    expect(rateLimitFromFxMessage("Error: 429 Too Many Requests. Try again in 15m.", NOW)).toEqual({
      resetsAtMs: NOW + 15 * M,
    });
    expect(rateLimitFromFxMessage("API error (429): rate limit exceeded. Retry in 45s.", NOW)).toEqual({
      resetsAtMs: NOW + 45_000,
    });
    expect(rateLimitFromFxMessage("HTTP 429: Rate limit reached", NOW)).toEqual({ resetsAtMs: null });
    expect(rateLimitFromFxMessage("HTTP 429", NOW)).toEqual({ resetsAtMs: null });
    expect(rateLimitFromFxMessage("Error: 429: Try again in 10m", NOW)).toEqual({ resetsAtMs: NOW + 10 * M });
    expect(rateLimitFromFxMessage("[error] 429: Resource temporarily unavailable", NOW)).toEqual({ resetsAtMs: null });
    expect(rateLimitFromFxMessage("RESOURCE_EXHAUSTED: Quota exceeded for model", NOW)).toEqual({ resetsAtMs: null });
    expect(rateLimitFromFxMessage("[error] 429 rate-limited", NOW)).toEqual({ resetsAtMs: null });
    expect(rateLimitFromFxMessage("⚠ Quota reached", NOW)).toEqual({ resetsAtMs: null });
  });

  it("ignores normal prose, code fences, test summaries, callouts, and non-rate-limit errors", () => {
    for (const text of [
      "The server returned 429 RESOURCE_EXHAUSTED during testing.",
      "I fixed the rate limit handling and added 429 coverage.",
      "Error handling for 429 is now covered by tests.",
      "RESOURCE_EXHAUSTED is Google's quota error code.",
      "HTTP 429 means the account is rate limited.",
      "Quoted:\n```\nError: 429 RESOURCE_EXHAUSTED\n```",
      "Error: 500 Internal Server Error",
      "⚠ INVALID_ARGUMENT (code 400): bad request",
      "⚠ UNAVAILABLE (code 503): service unavailable",
      "- `provider-fx`: terminal rate-limit/quota banner failover",
      "✗ rate-limit retry test failed",
      "✖ 429 failover test still failing",
      "⚠ Note: rate limit config needs review",
      "⚠ Warning: rate limit exceeded in mock test",
      "Error: rate-limit handler timed out",
      "Error: 429 failover test failed",
    ]) {
      expect(rateLimitFromFxMessage(text, NOW)).toBeNull();
    }
  });
});

describe("fxTurnRecoveryWatcher", () => {
  function setup(opts?: { pinned?: boolean; hasAlternative?: boolean }) {
    let account: string | null = (opts?.pinned ?? true) ? "a" : null;
    let hasAlternative = opts?.hasAlternative ?? true;
    const rows: { seq: number; type: string; data: unknown }[] = [];
    const list = vi.fn(async ({ types, limit }: { types: readonly string[]; limit?: string }) =>
      rows.filter((r) => types.includes(r.type)).sort((a, b) => b.seq - a.seq).slice(0, Number(limit)),
    );
    const noteRateLimit = vi.fn(() => account);
    const hasHealthyAlternative = vi.fn(async () => hasAlternative);
    const send = vi.fn(async () => ({}));
    const retry = vi.fn(async () => ({}));
    const watcher = fxTurnRecoveryWatcher({
      providerId: "acp-fx",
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
      for (const text of texts) {
        rows.push({ seq: rows.length + 1, type: "item/completed", data: { item: { type: "agentMessage", text } } });
      }
    };
    const thread = { id: "thr_fx_1", providerId: "acp-fx" };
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

  const BANNER = "Working...\nError: 429 RESOURCE_EXHAUSTED. Try again in 20m.\n";

  it("benches pinned account and auto-continues once when a healthy alternative exists", async () => {
    const s = setup({ hasAlternative: true });
    s.turn(BANNER);
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledWith({ threadId: "thr_fx_1", resetsAtMs: NOW + 20 * M });
    expect(s.hasHealthyAlternative).toHaveBeenCalledWith("a");
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(s.send).toHaveBeenCalledWith({ threadId: "thr_fx_1", text: FX_SWAP_RETRY_PROMPT });

    // Duplicate thread.idle on the same seq never double-benches or double-sends.
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledTimes(1);
    expect(s.send).toHaveBeenCalledTimes(1);

    // A second consecutive rate limit hits the 1x swap cap even if another account is healthy.
    expect(FX_SWAP_RETRIES).toBe(1);
    s.move("b");
    s.turn(BANNER);
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledTimes(2);
    expect(s.send).toHaveBeenCalledTimes(1);

    // Clean turn resets the swap cap.
    s.turn("Done cleanly.");
    await s.watcher.idle(s.thread);
    s.turn(BANNER);
    await s.watcher.idle(s.thread);
    expect(s.send).toHaveBeenCalledTimes(2);
  });

  it("benches without retrying when all accounts are cooling down", async () => {
    const s = setup({ hasAlternative: false });
    s.turn(BANNER);
    await s.watcher.idle(s.thread);
    expect(s.noteRateLimit).toHaveBeenCalledTimes(1);
    expect(s.hasHealthyAlternative).toHaveBeenCalledWith("a");
    expect(s.send).not.toHaveBeenCalled();
  });

  it("reads no events for other providers or unpinned threads", async () => {
    const other = setup();
    other.turn(BANNER);
    await other.watcher.idle({ id: "thr_fx_1", providerId: "claude-code" });
    const unpinned = setup({ pinned: false });
    unpinned.turn(BANNER);
    await unpinned.watcher.idle(unpinned.thread);
    expect(other.list).not.toHaveBeenCalled();
    expect(unpinned.list).not.toHaveBeenCalled();
    expect(other.send).not.toHaveBeenCalled();
    expect(unpinned.send).not.toHaveBeenCalled();
  });

  it("ignores a thread moved mid-read and cleans up state on forget()", async () => {
    const s = setup({ hasAlternative: true });
    s.turn(BANNER);
    const idle = s.watcher.idle(s.thread);
    s.move("b");
    await idle;
    expect(s.noteRateLimit).not.toHaveBeenCalled();
    expect(s.send).not.toHaveBeenCalled();

    // Concurrent idle events deduplicate; forget resets cap.
    s.turn(BANNER);
    await Promise.all([s.watcher.idle(s.thread), s.watcher.idle(s.thread)]);
    expect(s.send).toHaveBeenCalledTimes(1);

    s.watcher.forget(s.thread.id);
    s.turn(BANNER);
    await s.watcher.idle(s.thread);
    expect(s.send).toHaveBeenCalledTimes(2);
  });

  it("retries once on turn.failed failover when healthy alternative exists, and skips otherwise", async () => {
    const s = setup({ hasAlternative: true });
    await s.watcher.onFailover({
      threadId: "thr_fx_1",
      requestId: "req_1",
      attemptNumber: 1,
      benchedAccountId: "a",
      reason: "Rotated to another fx account after rate limit",
    });
    expect(s.retry).toHaveBeenCalledTimes(1);
    expect(s.retry).toHaveBeenCalledWith({
      threadId: "thr_fx_1",
      turnRequestId: "req_1",
      reason: "Rotated to another fx account after rate limit",
    });

    // Duplicate requestId or attemptNumber > 1 does not retry.
    await s.watcher.onFailover({
      threadId: "thr_fx_1",
      requestId: "req_1",
      attemptNumber: 1,
      benchedAccountId: "a",
      reason: "Rotated",
    });
    await s.watcher.onFailover({
      threadId: "thr_fx_1",
      requestId: "req_2",
      attemptNumber: 2,
      benchedAccountId: "b",
      reason: "Rotated",
    });
    expect(s.retry).toHaveBeenCalledTimes(1);

    // No healthy alternative -> no retry.
    s.watcher.forget("thr_fx_1");
    s.setAlternative(false);
    await s.watcher.onFailover({
      threadId: "thr_fx_1",
      requestId: "req_3",
      attemptNumber: 1,
      benchedAccountId: "a",
      reason: "Rotated",
    });
    expect(s.retry).toHaveBeenCalledTimes(1);
  });

  it("does not drop retry or bypass cap on duplicate idle mid-hasHealthyAlternative or mid-send", async () => {
    let releaseAlt!: (value: boolean) => void;
    const altPromise = new Promise<boolean>((r) => (releaseAlt = r));
    let account = "a";
    const rows: { seq: number; type: string; data: unknown }[] = [
      { seq: 1, type: "client/turn/requested", data: {} },
      { seq: 2, type: "item/completed", data: { item: { type: "agentMessage", text: BANNER } } },
    ];
    const list = vi.fn(async ({ types, limit }: { types: readonly string[]; limit?: string }) =>
      rows.filter((r) => types.includes(r.type)).sort((a, b) => b.seq - a.seq).slice(0, Number(limit)),
    );
    let altCalls = 0;
    const hasHealthyAlternative = vi.fn(() => {
      altCalls += 1;
      return altCalls === 1 ? altPromise : Promise.resolve(true);
    });
    const send = vi.fn(async () => {
      rows.push({ seq: rows.length + 1, type: "client/turn/requested", data: {} });
    });
    const watcher = fxTurnRecoveryWatcher({
      providerId: "acp-fx",
      pinnedAccountId: () => account,
      events: { list } as never,
      noteRateLimit: vi.fn(() => account),
      hasHealthyAlternative,
      send,
      now: () => NOW,
    });
    const thread = { id: "thr_fx_1", providerId: "acp-fx" };

    const idle1 = watcher.idle(thread);
    await vi.waitFor(() => expect(hasHealthyAlternative).toHaveBeenCalledTimes(1));
    const idle2 = watcher.idle(thread);
    releaseAlt(true);
    await Promise.all([idle1, idle2]);

    expect(send).toHaveBeenCalledTimes(1);
    account = "b";
    rows.push({ seq: rows.length + 1, type: "item/completed", data: { item: { type: "agentMessage", text: BANNER } } });
    await watcher.idle(thread);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("serializes idle and onFailover without cancelling each other and enforces shared 1x cap", async () => {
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
    const watcher = fxTurnRecoveryWatcher({
      providerId: "acp-fx",
      pinnedAccountId: () => "a",
      events: { list } as never,
      noteRateLimit: vi.fn(() => "a"),
      hasHealthyAlternative,
      send,
      retry,
      now: () => NOW,
    });
    const thread = { id: "thr_fx_1", providerId: "acp-fx" };

    const failover = watcher.onFailover({
      threadId: "thr_fx_1",
      requestId: "req_1",
      attemptNumber: 1,
      benchedAccountId: "a",
      reason: "Rotated",
    });
    await vi.waitFor(() => expect(hasHealthyAlternative).toHaveBeenCalledTimes(1));
    const idle = watcher.idle(thread);
    releaseAlt(true);
    await Promise.all([failover, idle]);
    expect(retry).toHaveBeenCalledTimes(1);

    // Quota banner on next idle hits shared 1x cap.
    rows.push({ seq: 2, type: "client/turn/requested", data: {} });
    rows.push({ seq: 3, type: "item/completed", data: { item: { type: "agentMessage", text: BANNER } } });
    await watcher.idle(thread);
    expect(send).not.toHaveBeenCalled();

    // Symmetrically: idle swap followed by onFailover hits shared 1x cap.
    watcher.forget("thr_fx_1");
    hasHealthyAlternative.mockResolvedValue(true);
    rows.push({ seq: 4, type: "client/turn/requested", data: {} });
    rows.push({ seq: 5, type: "item/completed", data: { item: { type: "agentMessage", text: BANNER } } });
    await watcher.idle(thread);
    expect(send).toHaveBeenCalledTimes(1);
    await watcher.onFailover({
      threadId: "thr_fx_1",
      requestId: "req_2",
      attemptNumber: 1,
      benchedAccountId: "b",
      reason: "Rotated",
    });
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("aborts in-flight checks on forget() / dispose() and recovers after send() / retry() rejection", async () => {
    let releaseAlt!: (value: boolean) => void;
    const altPromise = new Promise<boolean>((r) => (releaseAlt = r));
    const rows: { seq: number; type: string; data: unknown }[] = [
      { seq: 1, type: "client/turn/requested", data: {} },
      { seq: 2, type: "item/completed", data: { item: { type: "agentMessage", text: BANNER } } },
    ];
    const list = vi.fn(async ({ types, limit }: { types: readonly string[]; limit?: string }) =>
      rows.filter((r) => types.includes(r.type)).sort((a, b) => b.seq - a.seq).slice(0, Number(limit)),
    );
    const hasHealthyAlternative = vi.fn(() => altPromise);
    const send = vi.fn(async () => ({}));
    const retry = vi.fn(async () => ({}));
    const watcher = fxTurnRecoveryWatcher({
      providerId: "acp-fx",
      pinnedAccountId: () => "a",
      events: { list } as never,
      noteRateLimit: vi.fn(() => "a"),
      hasHealthyAlternative,
      send,
      retry,
      now: () => NOW,
    });
    const thread = { id: "thr_fx_1", providerId: "acp-fx" };

    const pending = watcher.idle(thread);
    await vi.waitFor(() => expect(hasHealthyAlternative).toHaveBeenCalledTimes(1));
    watcher.forget("thr_fx_1");
    releaseAlt(true);
    await pending;
    expect(send).not.toHaveBeenCalled();

    // Rejection in send() does not poison chains for subsequent clean turn + retry.
    hasHealthyAlternative.mockResolvedValue(true);
    send.mockRejectedValueOnce(new Error("transient send failure"));
    rows.push({ seq: 3, type: "client/turn/requested", data: {} });
    rows.push({ seq: 4, type: "item/completed", data: { item: { type: "agentMessage", text: BANNER } } });
    await expect(watcher.idle(thread)).rejects.toThrow("transient send failure");
    rows.push({ seq: 5, type: "client/turn/requested", data: {} });
    rows.push({ seq: 6, type: "item/completed", data: { item: { type: "agentMessage", text: "Clean turn." } } });
    await watcher.idle(thread);
    await watcher.onFailover({
      threadId: "thr_fx_1",
      requestId: "req_after_err",
      attemptNumber: 1,
      benchedAccountId: "a",
      reason: "Rotated",
    });
    expect(retry).toHaveBeenCalledTimes(1);

    // dispose() aborts in-flight check.
    watcher.forget("thr_fx_1");
    let releaseDisposeAlt!: (value: boolean) => void;
    hasHealthyAlternative.mockImplementationOnce(() => new Promise<boolean>((r) => (releaseDisposeAlt = r)));
    const pendingFailover = watcher.onFailover({
      threadId: "thr_fx_1",
      requestId: "req_dispose",
      attemptNumber: 1,
      benchedAccountId: "a",
      reason: "Rotated",
    });
    await vi.waitFor(() => expect(hasHealthyAlternative).toHaveBeenCalledTimes(4));
    watcher.dispose();
    releaseDisposeAlt(true);
    await pendingFailover;
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
