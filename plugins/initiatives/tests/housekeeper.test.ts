import { afterEach, expect, test, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Housekeeper } from "../server/housekeeper";
import { harness } from "./helpers";

const proposal = { tasks: [{ ref: "T1", status: "done", note: "Shipped" }], update: { summary: "Delivered" } };
function response(value: unknown) {
  const content = [{ type: "output_text", text: JSON.stringify(value) }];
  return new Response("data: " + JSON.stringify({ type: "response.completed", response: { output: [{ type: "message", content }] } }) + "\n\n");
}
async function setup() {
  vi.useFakeTimers();
  const h = harness(), id = await h.create();
  const bb = {
    sdk: {
      threads: { output: async () => ({ output: "Verification complete" }) },
      plugins: { token: async () => ({ token: "mock" }) },
    },
    server: { loopbackBaseUrl: "http://local" }, log: { warn: vi.fn() },
  };
  const make = () => new Housekeeper(bb as unknown as BbPluginApi, h.store);
  const keeper = make(), fetcher = vi.fn(async (_url: string, _init: RequestInit) => response(proposal));
  vi.stubGlobal("fetch", fetcher);
  const report = async () => {
    const w = await h.life.spawn(id, { label: "Worker", purpose: "Test", text: "Test" }, "lead");
    await h.life.report(id, { outcome: "done", summary: "Verified", report: "Details" }, w.threadId);
  };
  return { ...h, id, bb, keeper, make, fetcher, report };
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
test("debounces reports, bounds model input, guards pinned tasks, persists cooldown across reload", async () => {
  const h = await setup();
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  try {
    h.keeper.schedule(h.id);
    await tick(31_000);
    expect(h.fetcher).not.toHaveBeenCalled();
    for (let i = 0; i < 50; i++) h.life.task(h.id, { action: "create", title: "製".repeat(300) });
    h.db.exec("update tasks set updated_at=updated_at+1 where num in (1,2)");
    await h.report();
    h.keeper.schedule(h.id);
    await tick(10_000);
    await h.report();
    h.keeper.schedule(h.id);
    await tick(29_999);
    expect(h.fetcher).not.toHaveBeenCalled();
    h.fetcher.mockImplementationOnce(async () => {
      h.life.task(h.id, { task: "T2", action: "status", status: "blocked" });
      return response({ ...proposal, tasks: [...proposal.tasks, { ...proposal.tasks[0], ref: "T2" }] });
    });
    await tick(1);
    expect(h.bb.log.warn).not.toHaveBeenCalled();
    expect(h.fetcher).toHaveBeenCalledOnce();
    const body = JSON.parse(String(h.fetcher.mock.calls[0][1].body));
    const input = body.input[0].content[0].text;
    expect(Buffer.byteLength(input)).toBeLessThanOrEqual(2048);
    expect(JSON.parse(input).coordinator).toBe("Verification complete");
    expect(JSON.parse(input).tasks.length).toBeLessThanOrEqual(40);
    expect(h.db.prepare("select status,progress from tasks where num=1").get()).toEqual({ status: "done", progress: "Shipped" });
    expect(h.db.prepare("select status from tasks where num=2").pluck().get()).toBe("blocked");
    expect(h.db.prepare("select thread_id from updates").pluck().all()).toEqual(["housekeeper:gpt-6-luna"]);
    h.keeper.dispose();
    const next = h.make();
    next.schedule(h.id);
    await tick(60_000);
    expect(h.fetcher).toHaveBeenCalledTimes(1);
    await h.report();
    next.schedule(h.id);
    await tick(839_999);
    expect(h.fetcher).toHaveBeenCalledTimes(1);
    h.life.update(h.id, { summary: "Manual" }, null);
    await tick(1);
    expect(h.fetcher).toHaveBeenCalledTimes(2);
    expect(h.db.prepare("select count(*) from updates").pluck().get()).toBe(2);
    next.dispose();
  } finally { h.keeper.dispose(); h.db.close(); }
});
test.each([403, 429, 500, "network", "invalid"])("skips a %s response and releases the timer", async (failure) => {
  const h = await setup();
  try {
    await h.report();
    await h.life.manage(h.id, { action: "edit", housekeeper: false });
    h.keeper.schedule(h.id);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.fetcher).not.toHaveBeenCalled();
    await h.life.manage(h.id, { action: "edit", housekeeper: true });
    h.fetcher.mockImplementationOnce(async () => {
      if (failure === "network") throw Error("offline");
      return typeof failure === "number" ? new Response("", { status: failure }) : response({ ...proposal, extra: true });
    });
    h.keeper.schedule(h.id);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.fetcher).toHaveBeenCalledOnce();
    expect(h.bb.log.warn).toHaveBeenCalledOnce();
    expect(h.db.prepare("select count(*) from updates").pluck().get()).toBe(0);
  } finally { h.keeper.dispose(); h.db.close(); }
});
test.each(["pause", "archive", "dispose"] as const)("pending check observes %s", async (action) => {
  const h = await setup();
  try {
    await h.report();
    h.keeper.schedule(h.id);
    if (action === "dispose") h.keeper.dispose();
    else await h.life.manage(h.id, { action });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.fetcher).not.toHaveBeenCalled();
  } finally { h.keeper.dispose(); h.db.close(); }
});
