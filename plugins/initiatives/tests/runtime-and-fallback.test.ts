import { expect, test } from "vitest";
import { holdWake } from "../server/runtime";
import { classifyReviewerFailure, outageResetAt } from "../server/reviewer";
test("only system wakes for members with background jobs wait", () => {
  for (const source of ["system", "user", "agent", "mixed"])
    for (const member of [true, false])
      for (const job of [true, false])
        expect(holdWake(source, member, job).action).toBe(
          source === "system" && member && job ? "wait" : "proceed",
        );
});
test("quota and unavailable errors switch profiles until the blocked window ends", () => {
  expect(classifyReviewerFailure(null, "model_not_found")?.reason).toBe("unavailable");
  expect(classifyReviewerFailure({ category: "rate-limit", providerCode: null }, "429", true)?.reason).toBe(
    "quota",
  );
  expect(classifyReviewerFailure(null, "rate limit per minute")).toBeNull();
  expect(outageResetAt(null, 7000, 1000)).toBe(7000);
});
import { runtime } from "../server/runtime";
import { Context } from "../server/context";
import { harness } from "./helpers";
import { vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
test("dispatch observes a job started after a sweep and reconciles queues and native children", async () => {
  const h = harness(),
    events = new Map(),
    hooks = new Map();
  const scan = vi.fn(async () => new Map<string, number>()),
    recheck = vi.fn(async () => {});
  const bb = {
    sdk: h.life.sdk,
    log: { warn: vi.fn() },
    events: { on: (n: string, f: unknown) => events.set(n, f) },
    experimental_hooks: { on: (n: string, f: unknown) => hooks.set(n, f), recheck },
  } as unknown as BbPluginApi;
  const rt = runtime(bb, h.life, h.github, () => {}, scan);
  try {
    const id = await h.create();
    const w = await h.life.spawn(id, { label: "Worker", text: "Build", purpose: "Test" }, "lead");
    const notice = {
      initiator: "system",
      thread: { id: w.threadId },
      queuedMessages: [
        { systemNotice: { kind: "child-completed", subject: { kind: "thread", threadId: "child" } } },
      ],
    };
    await rt.sweep();
    scan.mockResolvedValueOnce(new Map([["child", Date.now()]]));
    const hook = hooks.get("message.dispatch");
    expect(await hook({ ...notice, thread: { id: "unmanaged" } })).toMatchObject({ action: "proceed" });
    expect(await hook(notice)).toMatchObject({ action: "wait" });
    await rt.sweep();
    expect(recheck).toHaveBeenCalledWith("message.dispatch");
    const child = {
      id: "child",
      parentThreadId: w.threadId,
      projectId: "repo",
      title: "Audit",
      createdAt: Date.now(),
    };
    await events.get("thread.active")({ thread: child });
    expect(new Context(h.reads).membership(w.threadId)?.review).toMatchObject({ ref: "child", phase: "running" });
    await events.get("thread.archived")({ thread: child });
    expect(new Context(h.reads).membership(w.threadId)?.review).toBeNull();
    expect(
      JSON.parse(String(h.db.prepare("select ended from project_nested_threads").pluck().get())),
    ).toMatchObject({ archived: true });
    for (const [event, state] of [
      ["message.dispatched", "running"],
      ["message.cancelled", "cancelled"],
    ]) {
      h.db.prepare("update assignments set state='queued',queued_message_id='q'").run();
      await events.get(event)({ entry: { id: "q" } });
      expect(h.db.prepare("select state,queued_message_id from assignments").get()).toEqual({
        state,
        queued_message_id: null,
      });
    }
    await events.get("thread.deleted")({ thread: { id: w.threadId } });
    expect(h.life.member(w.threadId)).toBeUndefined();
  } finally {
    rt.dispose();
    h.db.close();
  }
});
test("an untitled review failing on a blocked quota reruns its prompt once on the fallback", async () => {
  const h = harness(),
    events = new Map(),
    until = Date.now() + 600000,
    review = {
      id: "review",
      createdAt: Date.now(),
      parentThreadId: "thr_1",
      projectId: "repo",
      title: "Audit",
      providerId: "acp-antigravity",
      archivedAt: null,
    };
  const sdk = h.life.sdk,
    prompt = [{ type: "text", text: "Review changes", mentions: [] }];
  const list = vi.fn(async ({ types }: { types: string[] }) =>
    types[0] === "client/turn/requested"
      ? [{ seq: 1, data: { input: prompt } }]
      : types[0] === "provider/error"
        ? [{ seq: 2, data: { detail: "usage limit reached", willRetry: false } }]
        : [],
  );
  Object.assign(sdk.threads, {
    defaultExecutionOptions: vi.fn(async () => ({ model: "gemini-4-neon" })),
    events: { list },
  });
  const bb = {
    sdk,
    log: { warn: vi.fn() },
    events: { on: (n: string, f: unknown) => events.set(n, f) },
    experimental_hooks: { on: vi.fn() },
  } as unknown as BbPluginApi;
  const rt = runtime(bb, h.life, h.github, () => {});
  try {
    const id = await h.create();
    await h.life.spawn(id, { label: "Worker", text: "Build", purpose: "Test" }, "lead");
    h.threads.get.mockResolvedValue(review as never);
    const failure = {
      threadId: review.id,
      rateLimits: {
        status: "blocked",
        windows: [
          { status: "ok", resetsAtMs: until + 10000000 },
          { status: "blocked", resetsAtMs: until },
        ],
      },
    };
    await events.get("turn.failed")(failure);
    await events.get("thread.failed")({ thread: review, error: "Provider error" });
    expect(h.threads.spawn).toHaveBeenCalledTimes(2);
    expect(h.threads.spawn).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: "claude-opus-5-5", input: prompt }),
    );
    expect([...h.life.outages.values()]).toEqual([until]);
  } finally {
    rt.dispose();
    h.db.close();
  }
});
