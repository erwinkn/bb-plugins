import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { QuestionsStore } from "../server/store";
import { QuestionsService } from "../server/service";
import { emptyAnswer, inboxStateSchema } from "../lib/model";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
});

describe("questions_inbox RPC", () => {
  it("lists active open threads sorted pinned-first then latestAt desc, skips archived/deleted/missing, and caches project names", async () => {
    const threads = new Map<string, ReturnType<typeof makeThreadResponse>>([
      ["thr_old_pin", makeThreadResponse({ id: "thr_old_pin", title: "Pinned Release", projectId: "proj_a", pinnedAt: 100 })],
      ["thr_new", makeThreadResponse({ id: "thr_new", title: "Recent Bugfix", projectId: "proj_b", pinnedAt: null })],
      ["thr_old", makeThreadResponse({ id: "thr_old", title: "Older Feature", projectId: "proj_a", pinnedAt: null })],
      ["thr_archived", makeThreadResponse({ id: "thr_archived", title: "Archived Thread", projectId: "proj_a", archivedAt: 500 })],
      ["thr_deleted", makeThreadResponse({ id: "thr_deleted", title: "Deleted Thread", projectId: "proj_a", deletedAt: 600 })],
      ["thr_child", makeThreadResponse({ id: "thr_child", title: "Child Worker", projectId: "proj_a", parentThreadId: "thr_old_pin" })],
      ["thr_done", makeThreadResponse({ id: "thr_done", title: "Completed Thread", projectId: "proj_b" })],
    ]);
    const listProjects = vi.fn(async () => [
      { id: "proj_a", name: "Equisafe" },
      { id: "proj_b", name: "BB Plugins" },
    ]);

    const host = createFakePluginHost({
      pluginId: "questions",
      sdk: {
        threads: {
          get: async ({ threadId }) => {
            const t = threads.get(threadId);
            if (!t) throw Object.assign(new Error("Missing"), { status: 404 });
            return t;
          },
          send: async () => ({ ok: true, delivery: "sent" }),
        },
        projects: {
          list: listProjects,
        },
      },
    });
    hosts.push(host);
    await plugin(host.bb);

    let clock = 1_000;
    const store = new QuestionsStore(host.bb.storage.database());
    const svc = new QuestionsService(store, {
      sdk: host.bb.sdk,
      log: host.bb.log,
      publish: () => {},
      now: () => (clock += 1_000),
    });

    svc.ask("thr_old_pin", "proj_a", { questions: [{ title: "Cut tag v2?" }, { title: "Notify Slack?" }] });
    svc.ask("thr_old", "proj_a", { questions: [{ title: "Keep legacy endpoint?" }] });
    svc.ask("thr_new", "proj_b", { questions: [{ title: "Add Inbox panel?" }, { title: "Show badge?" }, { title: "Pin first?" }, { title: "Fourth question?" }] });
    svc.ask("thr_archived", "proj_a", { questions: [{ title: "Should be skipped" }] });
    svc.ask("thr_deleted", "proj_a", { questions: [{ title: "Should also be skipped" }] });
    svc.ask("thr_child", "proj_a", { questions: [{ title: "Child thread skipped from global inbox" }] });
    svc.ask("thr_missing", "proj_a", { questions: [{ title: "Thread deleted from BB" }] });
    const doneRound = svc.ask("thr_done", "proj_b", { questions: [{ title: "Already answered?" }] }).round;
    const qDone = doneRound.questions[0]!;
    const saved = await svc.saveDraft({ threadId: "thr_done", questionId: qDone.id, draft: { ...emptyAnswer(), text: "Yes" }, expectedVersion: 0 });
    expect(saved.outcome).toBe("saved");
    await svc.submit({ threadId: "thr_done", submissionId: "00000000-0000-4000-8000-000000000001", items: [{ questionId: qDone.id, expectedVersion: 1 }] });

    const inbox = inboxStateSchema.parse(await host.harness.behavior.callRpc("questions_inbox", {}));
    expect(inbox.totalUnanswered).toBe(2 + 4 + 1);
    expect(inbox.items.map((i) => i.threadId)).toEqual(["thr_old_pin", "thr_new", "thr_old"]);
    expect(inbox.items[0]).toMatchObject({
      threadId: "thr_old_pin",
      title: "Pinned Release",
      projectId: "proj_a",
      projectName: "Equisafe",
      isPinned: true,
      unansweredCount: 2,
      totalOpenCount: 2,
      previewQuestions: ["Cut tag v2?", "Notify Slack?"],
    });
    expect(inbox.items[1]).toMatchObject({
      threadId: "thr_new",
      projectName: "BB Plugins",
      isPinned: false,
      unansweredCount: 4,
      totalOpenCount: 4,
      previewQuestions: ["Add Inbox panel?", "Show badge?", "Pin first?"],
    });

    // Second call uses cached project names (projects.list called only once)
    await host.harness.behavior.callRpc("questions_inbox", {});
    expect(listProjects).toHaveBeenCalledTimes(1);

    // Archiving an active thread caches it out of inbox; unarchiving restores it
    threads.set("thr_old", makeThreadResponse({ id: "thr_old", title: "Older Feature", projectId: "proj_a", archivedAt: 999 }));
    await host.harness.behavior.emitThreadEvent("thread.archived", { thread: threads.get("thr_old")! });
    const afterArchive = inboxStateSchema.parse(await host.harness.behavior.callRpc("questions_inbox", {}));
    expect(afterArchive.items.map((i) => i.threadId)).toEqual(["thr_old_pin", "thr_new"]);

    threads.set("thr_old", makeThreadResponse({ id: "thr_old", title: "Older Feature", projectId: "proj_a", archivedAt: null }));
    await host.harness.behavior.emitThreadEvent("thread.unarchived", { thread: threads.get("thr_old")! });
    const afterUnarchive = inboxStateSchema.parse(await host.harness.behavior.callRpc("questions_inbox", {}));
    expect(afterUnarchive.items.map((i) => i.threadId)).toEqual(["thr_old_pin", "thr_new", "thr_old"]);
  });
});
