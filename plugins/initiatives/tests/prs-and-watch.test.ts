import Database from "better-sqlite3";
import { expect, test } from "vitest";
import { PullRequests } from "../server/prs";
import { Store } from "../server/db";
test("note alone updates the record and notes append independently in the same transaction", () => {
  const db = new Database(":memory:");
  try {
    const prs = new PullRequests(new Store(db)),
      actor = { projectId: "p", worker: "W1", threadId: "w" };
    prs.record(actor, { prs: [{ url: "o/r#1", stage: "ready-for-erwin" }] });
    prs.record(actor, {
      prs: [{ url: "o/r#1", note: "Clean review", notes: [{ text: "Which release?", kind: "question" }] }],
    });
    expect(db.prepare("select stage,note,worker from pr_records").get()).toEqual({
      stage: "ready-for-erwin",
      note: "Clean review",
      worker: "W1",
    });
    expect(db.prepare("select n,text from pr_notes").get()).toEqual({ n: 1, text: "Which release?" });
    expect(() => prs.record({ ...actor, worker: "W2" }, { prs: [{ url: "o/r#1", note: "x" }] })).toThrow("belongs");
    expect(() => prs.record(actor, { prs: [{ url: "o/r#1", category: "x" }] })).toThrow();
  } finally {
    db.close();
  }
});

import { harness } from "./helpers";
import { GithubPrs } from "../server/prs";
import { vi } from "vitest";
test("a batched watch poll baselines existing checks and delivers a later conflict", async () => {
  const h = harness();
  try {
    const id = await h.create(),
      at = Date.now() - 200000;
    h.db
      .prepare(
        "insert into pr_watches(url,project_id,node_id,muted,since,gen,watcher_thread_id,updated_at) values(?,?,?,0,?,1,'lead',?)",
      )
      .run("https://github.com/o/r/pull/1", id, "node", at, at);
    let mergeable = "MERGEABLE";
    const graph = vi.fn(async (_query: string, vars: Record<string, unknown>) => {
      expect(vars).toEqual({ i0: "node" });
      return { viewer: { login: "me" }, p0: { headRefOid: "abc", title: "Test", state: "OPEN", mergeable } };
    });
    const prs = new GithubPrs(h.reads, h.life.sdk, () => {}, graph);
    await prs.poll();
    expect(h.threads.send).not.toHaveBeenCalled();
    h.db.prepare("update pr_watches set state=json_set(state,'$.readAt',0)").run();
    mergeable = "CONFLICTING";
    await prs.poll();
    expect(h.threads.send).toHaveBeenCalledTimes(1);
    expect(h.db.prepare("select state from pr_wakes").pluck().get()).toBe("sent");
  } finally {
    h.db.close();
  }
});
test("an active watch can only be reassigned by its Initiative lead", async () => {
  const h = harness();
  try {
    const id = await h.create(),
      url = "https://github.com/o/r/pull/42";
    h.github.dispose();
    h.github.watch(id, url, "owner");
    expect(() => h.github.watch("elsewhere", url, "another", false, true)).toThrow("already watched");
    expect(() => h.github.watch(id, url, "another")).toThrow("already watched");
    h.github.watch(id, url, "another", false, true);
    h.github.watch(id, url, "another", true);
    expect(h.db.prepare("select muted,watcher_thread_id from pr_watches").get()).toEqual({
      muted: 1,
      watcher_thread_id: null,
    });
  } finally {
    h.db.close();
  }
});
test.each(["worker", "assignment"])("merged watch closes its %s's task", async (link) => {
  const h = harness();
  try {
    const id = await h.create(), url = "https://github.com/o/r/pull/42";
    h.life.task(id, { action: "create", title: "Ship" });
    const w = await h.life.spawn(id, { label: "W", purpose: "Build", text: "Ship", tasks: ["T1"] }, "lead");
    new PullRequests(h.store).record({ projectId: id, worker: null, threadId: "lead" },
      { prs: [{ url, [link]: link === "assignment" ? w.assignment : w.worker }] });
    h.db.prepare("insert into pr_watches(url,project_id,node_id,muted,since,gen,updated_at) values(?,?,'node',0,0,1,0)").run(url, id);
    let state = "OPEN";
    const schedule = vi.fn(), prs = new GithubPrs(h.reads, h.life.sdk, vi.fn(), async () =>
      ({ viewer: { login: "me" }, p0: { headRefOid: "abc", state, mergeable: "MERGEABLE" } }), schedule);
    await prs.poll();
    state = "MERGED";
    h.db.exec("update pr_watches set state=json_set(state,'$.readAt',0)");
    await prs.poll();
    expect(h.db.prepare("select status,accepted_assignment from tasks").get()).toEqual({ status: "done", accepted_assignment: 1 });
    expect(schedule).toHaveBeenCalledExactlyOnceWith(id);
  } finally { h.db.close(); }
});
