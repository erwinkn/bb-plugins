import { expect, test } from "vitest";
import { harness } from "./helpers";
import { parseReport } from "../shared/types";
test("spawn, steer, file a report, continue, retire and replace", async () => {
  const h = harness();
  try {
    const id = await h.create();
    const t = h.life.task(id, { action: "create", title: "Implement" });
    const w = await h.life.spawn(
      id,
      { label: "Worker", text: "A brief", purpose: "Test", kind: "ui", tasks: [t.task], worktree: true },
      "lead",
    );
    expect(h.threads.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        parentNotifications: "off",
        model: "claude-opus-5-5",
        permissionMode: "full",
        prompt: expect.stringContaining("A brief"),
        environment: expect.objectContaining({ type: "host", hostId: "host_1" }),
      }),
    );
    await h.life.message(id, { to: w.worker, text: "A correction" }, "lead");
    expect(h.db.prepare("select count(*) from assignments").pluck().get()).toBe(1);
    h.threads.send.mockRejectedValueOnce(Error("offline"));
    await expect(
      h.life.report(id, { outcome: "done", summary: "Shipped", report: "Details" }, w.threadId),
    ).resolves.toMatchObject({ notice: "pending" });
    expect(h.db.prepare("select open from report_notices").pluck().get()).toBe(1);
    await h.life.flushReports();
    expect(h.db.prepare("select open from report_notices").pluck().get()).toBe(0);
    expect(parseReport(h.db.prepare("select report from assignments").pluck().get() as string)).toMatchObject({
      outcome: "done",
      report: "Details",
    });
    await h.life.message(id, { to: w.worker, text: "More work", work: true }, "lead");
    expect(h.db.prepare("select count(*) from assignments").pluck().get()).toBe(2);
    await h.life.worker(id, { worker: w.worker, action: "retire" });
    expect(h.life.member(w.threadId)).toBeUndefined();
    await h.life.manage(id, { action: "handover", note: "Continue here" });
    expect(h.life.member("lead")).toBeUndefined();
  } finally {
    h.db.close();
  }
});
test("failure before create leaves its key reusable, optional memory and brief errors remain isolated", async () => {
  const h = harness();
  try {
    const c = {
      action: "create",
      name: "Test",
      objective: "Ship",
      memberProjectIds: ["repo"],
      coordinator: { kind: "adopt", threadId: "lead" },
    } as const;
    h.threads.get.mockRejectedValueOnce(Error("offline"));
    const create = () => h.life.create({ ...c, memberProjectIds: [...c.memberProjectIds] }, "fixed-key");
    await expect(create()).rejects.toThrow("offline");
    expect(h.reads.tree().projects).toHaveLength(0);
    h.rpc.mockRejectedValueOnce(Error("memory unavailable"));
    const {
      project: { id },
    } = await create();
    const [a, b] = await Promise.all([create(), create()]);
    expect(a).toEqual(b);
    const w = await h.life.spawn(id, { label: "Build", purpose: "Test", text: "Ship" }, "lead");
    await h.life.report(id, { outcome: "done", summary: "Done", report: "Details" }, w.threadId);
    h.threads.send.mockRejectedValueOnce(Error("brief refused"));
    await expect(h.life.message(id, { to: "W1", text: "More", work: true }, "lead")).rejects.toThrow("brief refused");
    expect(h.db.prepare("select state from assignments where num=2").pluck().get()).toBe("cancelled");
    await h.life.message(id, { to: "W1", text: "Continue", work: true }, "lead");
    expect(h.reads.tree().projects[0].inFlight).toBe(1);
    h.life.retire(id, 1, "thr_1", "deleted");
    expect(h.reads.tree().projects[0].inFlight).toBe(0);
    expect(h.db.prepare("select ended_at from generations where worker_num=1").pluck().get()).toBeTypeOf("number");
  } finally {
    h.db.close();
  }
});
test("a failed report notice cannot strand the next notice", async () => {
  const h = harness();
  try {
    const id = await h.create();
    for (let n = 1; n <= 2; n++) {
      const w = await h.life.spawn(id, { label: "Worker", text: "Build", purpose: "Test" }, "lead");
      h.threads.send.mockRejectedValueOnce(Error("offline"));
      await h.life.report(id, { outcome: "done", summary: "Done", report: "Details" }, w.threadId);
    }
    const notices = h.db.prepare("select attempts,open from report_notices order by assignment_num").all();
    expect(notices).toEqual([
      { attempts: 2, open: 1 },
      { attempts: 1, open: 0 },
    ]);
  } finally {
    h.db.close();
  }
});
test("reconciliation recovers a brief accepted while the plugin was offline", async () => {
  const h = harness();
  try {
    const id = await h.create();
    await h.life.spawn(id, { label: "Worker", text: "Build", purpose: "Test" }, "lead");
    const op = h.db.prepare("select op_id from assignments").pluck().get();
    const content = [{ type: "text", text: "Build\n\n[initiatives:" + op + "]", mentions: [] }];
    Object.assign(h.life.sdk.threads, { queuedMessages: { list: async () => [{ id: "queued-1", content }] } });
    h.db.prepare("update assignments set state='dispatching',updated_at=0,brief_delivered=0").run();
    await h.life.reconcileDeliveries();
    expect(h.db.prepare("select state,queued_message_id from assignments").get()).toEqual({
      state: "queued",
      queued_message_id: "queued-1",
    });
    Object.assign(h.life.sdk.threads, {
      queuedMessages: { list: async () => [] },
      events: { list: async () => [{ createdAt: Date.now(), data: { input: content } }] },
    });
    h.db.prepare("update assignments set updated_at=0").run();
    await h.life.reconcileDeliveries();
    expect(h.db.prepare("select state,queued_message_id from assignments").get()).toEqual({
      state: "running",
      queued_message_id: null,
    });
  } finally {
    h.db.close();
  }
});
test("assignment transitions preserve pins and wait for the last shared worker", async () => {
  const h = harness();
  try {
    const id = await h.create();
    for (const title of ["Shared", "Pinned"]) h.life.task(id, { action: "create", title });
    h.life.task(id, { action: "status", task: "T2", status: "planned" });
    const brief = { label: "Worker", purpose: "Build", text: "Ship", tasks: ["T1", "T2"] };
    const statuses = () => h.db.prepare("select status from tasks order by num").pluck().all();
    const w = await h.life.spawn(id, brief, "lead");
    expect(statuses()).toEqual(["in_progress", "planned"]);
    await h.life.report(id, { outcome: "blocked", summary: "Waiting", report: "Details" }, w.threadId);
    expect(statuses()).toEqual(["blocked", "planned"]);
    await h.life.message(id, { to: w.worker, work: true, text: "Resume", tasks: brief.tasks }, "lead");
    expect(statuses()).toEqual(["in_progress", "planned"]);
    const last = await h.life.spawn(id, brief, "lead");
    const report = { outcome: "done" as const, summary: "Shipped", report: "Details" };
    await h.life.report(id, report, w.threadId);
    expect(statuses()).toEqual(["in_progress", "planned"]);
    await h.life.report(id, report, last.threadId);
    expect(statuses()).toEqual(["done", "planned"]);
    expect(h.db.prepare("select accepted_assignment,result from tasks where num=1").get())
      .toEqual({ accepted_assignment: 3, result: "Shipped" });
  } finally { h.db.close(); }
});
