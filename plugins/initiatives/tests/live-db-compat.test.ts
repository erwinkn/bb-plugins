import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { expect, test } from "vitest";
import { Store, tables } from "../server/db";
import { canonicalWorkerKind, parsePolicy, parseReport, WORKER_KINDS } from "../shared/types";

test("fresh schema contains all active tables and leaves unrelated storage intact", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE unrelated (n INTEGER); INSERT INTO unrelated VALUES (42)");
  new Store(db);
  new Store(db);
  for (const table of tables) expect(db.prepare(`select count(*) from ${table}`).pluck().get()).toBe(0);
  expect(db.prepare("select n from unrelated").pluck().get()).toBe(42);
  db.close();
});

const snapshot = process.env.INITIATIVES_SNAPSHOT;
test.skipIf(!snapshot)("all active records decode on a read-only scratch snapshot", () => {
  const path = realpathSync(snapshot!);
  expect(path.startsWith(join(homedir(), "scratch", process.env.BB_THREAD_ID!) + sep)).toBe(true);
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const store = new Store(db);
    for (const table of tables) {
      for (const value of store.statement(`select * from ${table}`).iterate()) {
        const row = value as Record<string, string>;
        if (table === "workers") expect(WORKER_KINDS).toContain(canonicalWorkerKind(row.kind));
        if (table === "projects") parsePolicy(row.policy);
        if (table === "assignments")
          parseReport(row.report, row.blocker_options, row.blocked_on_lead === row.report_seq);
      }
    }
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
  } finally {
    db.close();
  }
});

test.skipIf(!snapshot)("the sidebar can open every live project within its summary budget", async () => {
  const { Reads } = await import("../server/read");
  const { treeSchema } = await import("../shared/contract");
  const { overviewSliceSchema } = await import("../../sidebar/lib/adventure-workers");
  const path = realpathSync(snapshot!);
  expect(path.startsWith(join(homedir(), "scratch", process.env.BB_THREAD_ID!) + sep)).toBe(true);
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const reads = new Reads(new Store(db));
    const tree = reads.tree();
    treeSchema.parse(tree);
    expect(tree.projects.length).toBe(
      db.prepare("select count(*) from projects where archived_at is null").pluck().get(),
    );
    let largest = 0;
    for (const project of tree.projects) {
      const summary = reads.overview(project.id, "summary");
      overviewSliceSchema.parse(summary);
      largest = Math.max(largest, Buffer.byteLength(JSON.stringify(summary)));
      expect(reads.overview(project.id, "full").workers.current.length).toBe(summary.workers.current.length);
    }
    expect(largest).toBeLessThan(10_000);
    console.info(`Verified ${tree.projects.length} Initiatives. Largest sidebar summary: ${largest} bytes.`);
  } finally {
    db.close();
  }
});

test.skipIf(!snapshot)("context routes, record reads and physical schema agree with the snapshot", async () => {
  const { Reads } = await import("../server/read");
  const { Context } = await import("../server/context");
  const { Actions } = await import("../server/tools");
  const { harness } = await import("./helpers");
  const path = realpathSync(snapshot!);
  expect(path.startsWith(join(homedir(), "scratch", process.env.BB_THREAD_ID!) + sep)).toBe(true);
  const db = new Database(path, { readonly: true, fileMustExist: true }),
    h = harness();
  try {
    const reads = new Reads(new Store(db)),
      ctx = new Context(reads);
    const actions = new Actions(Object.assign(h.life, { reads, store: reads.store }), h.actions.records, h.github);
    for (const table of tables)
      expect(db.pragma("table_info(" + table + ")")).toEqual(h.db.pragma("table_info(" + table + ")"));
    expect(ctx.handle("initiatives", new URLSearchParams()).body).toMatchObject({ initiatives: expect.any(Array) });
    for (const p of reads.tree().projects) {
      const params = new URLSearchParams({ initiativeId: p.id, limit: "3" });
      expect(ctx.handle("members", params).status).toBe(200);
      if (p.coordinatorThreadId)
        expect(ctx.handle("thread", new URLSearchParams({ threadId: p.coordinatorThreadId })).body).toMatchObject({
          membership: { initiativeId: p.id },
        });
      for (const row of p.nodes.filter((n) => !!n.worker && n.threadId)) {
        expect(actions.read(p.id, { refs: [row.worker!] })).toMatchObject({ missingRefs: [] });
        const membership = ctx.membership(row.threadId!);
        if (membership?.assignment)
          expect(
            ctx.handle(
              "record",
              new URLSearchParams({ initiativeId: p.id, ref: membership.assignment.ref, part: "brief" }),
            ).status,
          ).toBe(200);
      }
    }
  } finally {
    db.close();
    h.db.close();
  }
});

const rollbackReader = process.env.INITIATIVES_ROLLBACK_READER;
test.skipIf(!rollbackReader)("the rollback build decodes records newly written by vNext", async () => {
  const { harness } = await import("./helpers");
  const { Store: PreviousStore } = await import(/* @vite-ignore */ rollbackReader!);
  const h = harness();
  try {
    const id = await h.create();
    const previous = new PreviousStore(h.db);
    expect(previous.project(id).name).toBe("Test");
    const task = h.life.task(id, { action: "create", title: "Build" });
    expect(previous.task(id, 1).title).toBe("Build");
    const w = await h.life.spawn(
      id,
      { label: "Builder", purpose: "Build", text: "Build the task", tasks: [task.task] },
      "lead",
    );
    expect(previous.worker(id, 1).threadId).toBe(w.threadId);
    expect(previous.assignment(id, 1).state).toBe("running");
    await h.life.report(
      id,
      {
        outcome: "blocked",
        summary: "Choose",
        report: "Details",
        question: "Which?",
        options: [{ label: "A", consequences: "Build A" }],
      },
      w.threadId,
    );
    expect(previous.assignment(id, 1).report.blocker.question).toBe("Which?");
    const { Context } = await import("../server/context");
    const assignment = previous.assignment(id, 1);
    const expectedVersion = createHash("sha256")
      .update(JSON.stringify([assignment.reportSeq, assignment.reportedAt, assignment.report]))
      .digest("hex")
      .slice(0, 16);
    expect(new Context(h.reads).membership(w.threadId)?.assignment?.reportVersion).toBe(expectedVersion);

    h.life.question(
      id,
      { question: "Which?", context: "Choose one", options: [{ label: "A", consequences: "Build A" }] },
      "lead",
    );
    expect(previous.decisionItem(id, 1).body.question).toBe("Which?");
    h.life.question(id, { answered: "D1", choice: "A" }, null);
    expect(previous.decisionItem(id, 1).body.answer.choice).toBe("A");
  } finally {
    h.db.close();
  }
});
