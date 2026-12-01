import Database from "better-sqlite3";
import { expect, test } from "vitest";
import { Store } from "../server/db";
import { Reads } from "../server/read";

test("cached reads survive a PR tick and coordinator lookup uses an index", () => {
  const db = new Database(":memory:");
  try {
    const store = new Store(db);
    const reads = new Reads(store);
    const sql = "select * from projects where coordinator_thread_id=?";
    const stmt = store.statement(sql);
    expect(store.statement(sql)).toBe(stmt);
    for (const [table, column, index] of [
      ["projects", "coordinator_thread_id", "projects_by_coordinator"],
      ["workers", "thread_id", "workers_thread"],
      ["assignments", "thread_id", "assignments_thread"],
      ["generations", "thread_id", "generations_thread"],
    ]) {
      expect(
        JSON.stringify(store.statement(`explain query plan select * from ${table} where ${column}=?`).all("t")),
      ).toContain(index);
    }
    const before = reads.tree();
    store.atomic(false, () => store.statement("update pr_watches set updated_at=0").run());
    expect(reads.tree()).toBe(before);
    store.atomic(true, () =>
      store
        .statement(
          "insert into projects(id,name,objective,member_project_ids,policy,created_at,updated_at) values('p','project','objective','[]','{}',0,0)",
        )
        .run(),
    );
    expect(reads.tree().projects).toHaveLength(1);
  } finally {
    db.close();
  }
});
