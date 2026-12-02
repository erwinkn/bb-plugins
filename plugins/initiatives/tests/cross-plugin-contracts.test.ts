import { expect, test } from "vitest";
import { harness } from "./helpers";
import { Context } from "../server/context";
import { treeSchema } from "../shared/contract";
test("current, former and archived thread context and paged record text", async () => {
  const h = harness();
  try {
    const id = await h.create(),
      ctx = new Context(h.reads);
    const w = await h.life.spawn(id, { label: "Worker", purpose: "Implement", text: "Test brief" }, "lead");
    const activeOverview = h.reads.overview(id, "full");
    expect(activeOverview).toStrictEqual(JSON.parse(JSON.stringify(activeOverview)));
    treeSchema.parse(h.reads.tree());
    expect(ctx.membership(w.threadId)).toMatchObject({
      worker: w.worker,
      state: "active",
      assignment: { ref: w.assignment, phase: "active" },
    });
    await h.life.report(id, { outcome: "done", summary: "Done", report: "Details" }, w.threadId);
    const doneOverview = h.reads.overview(id, "full");
    expect(doneOverview).toStrictEqual(JSON.parse(JSON.stringify(doneOverview)));
    const params = { initiativeId: id, ref: w.assignment, part: "brief", limit: "4" };
    expect(ctx.handle("record", new URLSearchParams(params))).toMatchObject({
      status: 200,
      body: { text: "Test", nextOffset: 4 },
    });
    expect(ctx.handle("record", new URLSearchParams({ ...params, offset: "999999" })).status).toBe(400);
    expect(ctx.handle("members", new URLSearchParams({ initiativeId: id })).body).toMatchObject({
      members: expect.arrayContaining([expect.objectContaining({ threadId: w.threadId })]),
    });
    await h.life.manage(id, { action: "handover" });
    expect(ctx.membership("lead")).toMatchObject({ former: true, kind: "coordinator" });
    await h.life.manage(id, { action: "archive" });
    expect(ctx.membership(w.threadId)?.archived).toBe(true);
  } finally {
    h.db.close();
  }
});
