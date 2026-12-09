import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { agyBanner, workerHealth } from "../server/worker-health";
import { runtime } from "../server/runtime";
import { harness } from "./helpers";

const BAD = "\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n",
  QUOTA = "\n⚠ Individual quota reached. Please upgrade your subscription. Resets in 7m54s.\n";
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

async function setup() {
  const h = harness(),
    rows: { seq: number; type: string; data: unknown }[] = [],
    queued = vi.fn(async () => [] as unknown[]);
  Object.assign(h.threads, {
    events: {
      list: vi.fn(async ({ types, limit }: { types: string[]; limit: string }) =>
        rows.filter((e) => types.includes(e.type)).sort((a, b) => b.seq - a.seq).slice(0, Number(limit)),
      ),
    },
    queuedMessages: { list: queued },
  });
  const id = await h.create(),
    w = (await h.life.spawn(id, { label: "Worker", text: "Build", purpose: "Test" }, "lead")).threadId;
  const jobs = vi.fn(async () => new Map<string, number>()),
    health = workerHealth({ threads: h.life.sdk.threads, life: h.life, jobs, warn: vi.fn(), graceMs: 1000 });
  h.threads.send.mockClear();
  const turn = (...texts: string[]) => {
    rows.push({ seq: rows.length + 1, type: "client/turn/requested", data: {} });
    for (const text of texts)
      rows.push({ seq: rows.length + 1, type: "item/completed", data: { item: { type: "agentMessage", text } } });
  };
  const sent = (to: string) =>
    (h.threads.send.mock.calls as unknown as [{ threadId: string; senderThreadId?: string; input: { text: string }[] }][])
      .map(([c]) => c)
      .filter((c) => c.threadId === to);
  const state = () => h.db.prepare("select state,stop_reason from assignments").get() as { state: string; stop_reason: string | null };
  const idle = async () => {
    await health.idle(w);
    await vi.advanceTimersByTimeAsync(1000);
    await health.settle(w);
  };
  return { h, w, rows, queued, jobs, health, turn, sent, state, idle };
}

test("agyBanner reads only agy's executor banners", () => {
  expect(agyBanner("Calling report" + BAD)).toEqual({ line: BAD.trim(), invalid: true });
  expect(agyBanner("done" + QUOTA)).toEqual({ line: QUOTA.trim(), invalid: false });
  expect(agyBanner("⚠ UNAVAILABLE (code 503): The service is unavailable.")?.invalid).toBe(false);
  expect(agyBanner("⚠ RESOURCE_EXHAUSTED (code 429): quota")?.invalid).toBe(false);
  expect(agyBanner("⚠ Third-party quota reached.\n\n")?.line).toBe("⚠ Third-party quota reached.");
  for (const prose of ["The ⚠ INVALID_ARGUMENT (code 400) banner", "⚠ Note: quota is fine", BAD + "Retrying now."])
    expect(agyBanner(prose)).toBeNull();
});

test("an HTTP 400 is retried twice, then escalated once; the cap holds until a clean turn", async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) {
    s.turn("Reporting", BAD);
    await s.idle();
  }
  expect(s.sent(s.w)).toHaveLength(2);
  expect(s.sent(s.w)[0]!.input[0]!.text).toMatch(/initiative_pr on its own.*initiative_report on its own/s);
  expect(s.state()).toEqual({ state: "idle_no_report", stop_reason: BAD.trim() });
  const [alert] = s.sent("lead");
  expect(alert).toMatchObject({ senderThreadId: s.w });
  expect(alert!.input[0]!.text).toBe(
    `W1 (A1, @thread:${s.w}) hit Antigravity HTTP 400 again after 2 automatic retries and stopped without calling initiative_report:\n${BAD.trim()}`,
  );
  await s.idle(); // the same turn's banner, seen again
  expect(s.sent("lead")).toHaveLength(1);
  s.health.active(s.w);
  expect(s.state()).toEqual({ state: "running", stop_reason: null });
  s.turn(BAD); // a nudge that fails again alerts again, without new retries
  await s.idle();
  expect([s.sent(s.w).length, s.sent("lead").length]).toEqual([2, 2]);
  s.health.active(s.w);
  s.turn("Working on it");
  await s.health.idle(s.w);
  s.turn(BAD);
  await s.idle();
  expect(s.sent(s.w)).toHaveLength(3);
});

test("a quota or 503 banner alerts at once and is never retried; a stale banner is ignored", async () => {
  const s = await setup();
  s.turn(QUOTA);
  await s.health.idle(s.w);
  expect(s.sent(s.w)).toHaveLength(0);
  expect(s.sent("lead")[0]!.input[0]!.text).toContain("Not retried automatically:\n" + QUOTA.trim());
  expect(s.state().state).toBe("idle_no_report");
  s.health.active(s.w);
  s.turn("Back at work"); // the banner belongs to the turn before
  await s.health.idle(s.w);
  expect(s.sent("lead")).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1000);
  await s.health.settle(s.w);
  expect(s.sent("lead")[1]!.input[0]!.text).toBe(`W1 (A1, @thread:${s.w}) went idle without calling initiative_report.`);
});

test("a newer event voids an in-flight check; a retry that cannot be sent escalates", async () => {
  const s = await setup();
  s.turn(QUOTA);
  const idle = s.health.idle(s.w);
  s.health.active(s.w);
  await idle;
  await vi.advanceTimersByTimeAsync(1000);
  expect([s.sent("lead").length, s.state().state]).toEqual([0, "running"]);
  s.turn(BAD); // paused while the banner is read: no retry wakes the worker
  const list = (s.h.threads as unknown as { events: { list: ReturnType<typeof vi.fn> } }).events.list,
    read = list.getMockImplementation()!;
  list.mockImplementationOnce(async (args) => {
    s.h.db.prepare("update projects set paused=1").run();
    return read(args);
  });
  await s.health.idle(s.w);
  s.h.db.prepare("update projects set paused=0").run();
  expect(s.sent(s.w)).toHaveLength(0);
  expect(list).toHaveBeenCalled();
  s.turn("Reporting", BAD);
  s.h.threads.get.mockResolvedValue({ id: s.w, status: "error" } as never);
  s.h.db.prepare("update assignments set state='idle_no_report'").run();
  s.health.active(s.w); // reopened, then failing at once: the failure still counts
  s.health.failed(s.w, "boom");
  await vi.advanceTimersByTimeAsync(1000);
  await s.health.settle(s.w);
  expect(s.sent("lead").at(-1)!.input[0]!.text).toContain("failed without calling initiative_report: boom");
  s.health.active(s.w);
  s.turn("Reporting", BAD);
  s.h.threads.send.mockRejectedValueOnce(Error("offline"));
  await s.health.idle(s.w);
  expect(s.sent("lead").at(-1)!.input[0]!.text).toContain("its automatic retry could not be sent (Error: offline):\n" + BAD.trim());
  s.health.forget(s.w);
});

test("turn.failed and thread.failed alert once after the grace, unless the thread recovers", async () => {
  const s = await setup();
  s.h.threads.get.mockClear().mockResolvedValue({ id: s.w, status: "error" } as never);
  s.health.failed(s.w, "rate-limit 429");
  s.health.failed(s.w, "Provider error");
  s.health.failed(s.w, null);
  await vi.advanceTimersByTimeAsync(1000);
  await s.health.settle(s.w);
  expect(s.sent("lead").map((c) => c.input[0]!.text)).toEqual([
    `W1 (A1, @thread:${s.w}) failed without calling initiative_report: Provider error`,
  ]);
  s.health.active(s.w);
  s.health.failed(s.w, "again");
  s.health.active(s.w);
  await vi.advanceTimersByTimeAsync(1000);
  s.health.failed("thr_unknown", "x");
  await vi.advanceTimersByTimeAsync(1000);
  expect(s.sent("lead")).toHaveLength(1);
  expect(s.h.threads.get).toHaveBeenCalledTimes(1);
});

test("a silent idle alerts once, unless the worker waits on something", async () => {
  const cases: [string, (s: Awaited<ReturnType<typeof setup>>) => void][] = [
    ["nothing", () => {}],
    ["queued message", (s) => s.queued.mockResolvedValue([{ id: "q" }])],
    ["child", (s) => s.h.life.reads.runningChildren.set("review", { parent: s.w, since: 0, title: "Review" })],
    ["listed child", (s) => s.h.threads.list.mockResolvedValue([{ id: "c", status: "active" }] as never)],
    ["bgjob", (s) => s.jobs.mockResolvedValue(new Map([[s.w, 1]]))],
    ["pr watch", (s) => s.h.db.prepare("insert into pr_watches(url,project_id,since,updated_at,watcher_thread_id) values('u','p',0,0,?)").run(s.w)],
    ["busy", (s) => s.h.threads.get.mockResolvedValue({ id: s.w, status: "active" } as never)],
    ["reported", (s) => s.h.db.prepare("update assignments set state='reported'").run()],
    ["paused", (s) => s.h.db.prepare("update projects set paused=1").run()],
    ["subagent", (s) => s.h.threads.get.mockResolvedValue({ id: s.w, status: "idle", activeBackgroundAgentCount: 1 } as never)],
  ];
  for (const [name, arrange] of cases) {
    const s = await setup();
    arrange(s);
    s.turn("Waiting for review");
    await s.idle();
    await s.idle();
    expect([name, s.sent("lead").length]).toEqual([name, name === "nothing" ? 1 : 0]);
    s.health.dispose();
  }
});

test("runtime routes worker events to the health checks", async () => {
  const s = await setup(),
    events = new Map<string, (e: unknown) => Promise<void>>();
  const bb = {
    sdk: s.h.life.sdk,
    log: { warn: vi.fn() },
    events: { on: (n: string, f: (e: unknown) => Promise<void>) => events.set(n, f) },
    experimental_hooks: { on: vi.fn() },
  } as unknown as BbPluginApi;
  const rt = runtime(bb, s.h.life, s.h.github, () => {}, async () => new Map(), 1000);
  try {
    s.turn(QUOTA);
    await events.get("thread.idle")!({ thread: { id: s.w }, lastAssistantText: QUOTA });
    await vi.waitFor(() => expect(s.state().state).toBe("idle_no_report"));
    await events.get("thread.active")!({ thread: { id: s.w } });
    await vi.waitFor(() => expect(s.state().state).toBe("running"));
    s.h.threads.get.mockResolvedValue({ id: s.w, status: "error" } as never);
    await events.get("turn.failed")!({ threadId: s.w, errorInfo: { category: "internal", httpStatusCode: 500, providerCode: null } });
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(s.sent("lead").at(-1)!.input[0]!.text).toContain("failed without calling initiative_report: internal 500"));
  } finally {
    rt.dispose();
  }
});
