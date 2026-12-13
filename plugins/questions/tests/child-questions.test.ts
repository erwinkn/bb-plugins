import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { MIGRATIONS, QuestionsStore } from "../server/store";
import { CHILD_QUESTION_STEER, registerChildQuestionForwarding } from "../server/child-questions";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
});

async function setupChildRouting() {
  const threads = new Map<string, ReturnType<typeof makeThreadResponse>>([
    ["thr_root", makeThreadResponse({ id: "thr_root", title: "Root Thread", parentThreadId: null })],
    ["thr_parent", makeThreadResponse({ id: "thr_parent", title: "Parent Coordinator", parentThreadId: null })],
    ["thr_child", makeThreadResponse({ id: "thr_child", title: "Worker Child", parentThreadId: "thr_parent" })],
  ]);
  const send = vi.fn(async (_args: unknown) => ({ ok: true, delivery: "sent" }));
  const resolve = vi.fn(async (_args: unknown) => ({ ok: true }));
  const cancel = vi.fn(async (_args: unknown) => ({ ok: true }));
  const listInteractions = vi.fn(async (_args: { threadId: string }) => [] as unknown[]);

  const host = createFakePluginHost({
    pluginId: "questions",
    sdk: {
      threads: {
        get: async ({ threadId }) => {
          const t = threads.get(threadId);
          if (!t) {
            const err = Object.assign(new Error("Not found"), { status: 404 });
            throw err;
          }
          return t;
        },
        send,
      },
    },
  });
  hosts.push(host);
  host.harness.sdk.stub("threads.interactions.resolve", resolve);
  host.harness.sdk.stub("threads.interactions.cancel", cancel);
  host.harness.sdk.stub("threads.interactions.list", listInteractions);

  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, MIGRATIONS);
  const store = new QuestionsStore(db);
  const handle = registerChildQuestionForwarding(host.bb, store, { sweepIntervalMs: 60_000 });
  host.bb.onDispose(() => handle.dispose());

  return { ...host, threads, store, handle, send, resolve, cancel, listInteractions };
}

describe("universal child-thread question forwarding", () => {
  it("ignores questions on top-level root threads", async () => {
    const h = await setupChildRouting();
    await h.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: h.threads.get("thr_root")!,
      interaction: {
        id: "int_root",
        threadId: "thr_root",
        status: "pending",
        origin: { kind: "provider", providerId: "claude" },
        payload: {
          kind: "user_question",
          questions: [{ id: "q1", prompt: "Deploy now?", allowFreeText: true, required: true }],
        },
      } as any,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it("auto-dismisses free-text native user_question on child threads, forwards to parent, and deduplicates", async () => {
    const h = await setupChildRouting();
    const interaction = {
      id: "int_native_free",
      threadId: "thr_child",
      status: "pending",
      origin: { kind: "provider", providerId: "claude" },
      payload: {
        kind: "user_question",
        questions: [
          {
            id: "q1",
            prompt: "Which database driver?",
            allowFreeText: true,
            required: true,
            options: [{ id: "o1", label: "pg" }, { id: "o2", label: "mysql" }],
          },
        ],
      },
    } as any;

    await h.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: h.threads.get("thr_child")!,
      interaction,
    });
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));

    expect(h.resolve).toHaveBeenCalledWith({
      threadId: "thr_child",
      interactionId: "int_native_free",
      resolution: { kind: "user_answer", answers: { q1: { selected: [], freeText: CHILD_QUESTION_STEER } } },
    });
    const sent = h.send.mock.calls[0]![0] as { threadId: string; senderThreadId: string; input: Array<{ text: string }> };
    expect(sent.threadId).toBe("thr_parent");
    expect(sent.senderThreadId).toBe("thr_child");
    expect(sent.input[0]!.text).toContain('Child thread "Worker Child" (@thread:thr_child)');
    expect(sent.input[0]!.text).toContain("auto-dismissed");
    expect(sent.input[0]!.text).toContain("Which database driver? (pg / mysql)");
    expect(sent.input[0]!.text).toContain("bb thread tell thr_child");

    // Duplicate event is ignored
    await h.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: h.threads.get("thr_child")!,
      interaction,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.resolve).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("leaves required fixed-choice native user_question pending and warns parent explicitly", async () => {
    const h = await setupChildRouting();
    await h.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: h.threads.get("thr_child")!,
      interaction: {
        id: "int_fixed",
        threadId: "thr_child",
        status: "pending",
        origin: { kind: "provider", providerId: "codex" },
        payload: {
          kind: "user_question",
          questions: [
            {
              id: "q1",
              prompt: "Approve destructive migration?",
              allowFreeText: false,
              required: true,
              options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
            },
          ],
        },
      } as any,
    });
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));

    expect(h.resolve).not.toHaveBeenCalled();
    const sent = h.send.mock.calls[0]![0] as { input: Array<{ text: string }> };
    expect(sent.input[0]!.text).toContain("still pending");
    expect(sent.input[0]!.text).toContain("Approve destructive migration? (Yes / No)");
  });

  it("reads questions/round directly from store, cancels the prompt, and forwards plugin prompts", async () => {
    const h = await setupChildRouting();
    h.store.createRound({
      id: "rnd_child_1",
      threadId: "thr_child",
      projectId: "proj_1",
      mode: "panel",
      intro: null,
      questions: [
        {
          id: "q_c1",
          title: "Target branch name?",
          help: null,
          select: "single",
          options: [{ id: "o1", label: "main" }, { id: "o2", label: "dev" }],
          cites: [],
          attachments: false,
          references: false,
          confidence: false,
        },
      ],
      createdAt: 1000,
    });
    h.store.setOpenHold("thr_child", "rnd_child_1", 1000);

    await h.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: h.threads.get("thr_child")!,
      interaction: {
        id: "int_round",
        threadId: "thr_child",
        status: "pending",
        origin: { kind: "plugin", pluginId: "questions", rendererId: "round" },
        payload: { kind: "plugin", title: "Round 1", data: { roundId: "rnd_child_1" } },
      } as any,
    });
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));

    expect(h.cancel).toHaveBeenCalledWith({ threadId: "thr_child", interactionId: "int_round" });
    expect(h.store.getOpenHoldRound("thr_child")).toBeNull();
    const sent1 = h.send.mock.calls[0]![0] as { input: Array<{ text: string }> };
    expect(sent1.input[0]!.text).toContain("Target branch name? (main / dev)");

    // Also handles provider-codex/async-question
    await h.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: h.threads.get("thr_child")!,
      interaction: {
        id: "int_codex",
        threadId: "thr_child",
        status: "pending",
        origin: { kind: "plugin", pluginId: "provider-codex", rendererId: "async-question" },
        payload: {
          kind: "plugin",
          title: "Clarification",
          data: { questions: [{ prompt: "Run e2e suite?", options: [{ label: "Yes" }, { label: "Skip" }] }] },
        },
      } as any,
    });
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(2));
    expect(h.cancel).toHaveBeenCalledWith({ threadId: "thr_child", interactionId: "int_codex" });
    const sent2 = h.send.mock.calls[1]![0] as { input: Array<{ text: string }> };
    expect(sent2.input[0]!.text).toContain("Run e2e suite? (Yes / Skip)");
  });

  it("retries transient parent delivery on sweep and cleans up notices when parent is archived", async () => {
    const h = await setupChildRouting();
    h.send.mockRejectedValueOnce(new Error("temporary outage"));

    await h.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: h.threads.get("thr_child")!,
      interaction: {
        id: "int_retry",
        threadId: "thr_child",
        status: "pending",
        origin: { kind: "plugin", pluginId: "ask-user-question", rendererId: "ask-user-question" },
        payload: {
          kind: "plugin",
          title: "Need input",
          data: { questions: [{ title: "Continue with fallback?" }] },
        },
      } as any,
    });
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    expect(h.store.listPendingChildQuestionNoticeIds()).toEqual(["int_retry"]);

    // Sweep retries and delivers
    await h.handle.sweep();
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(h.store.listPendingChildQuestionNoticeIds()).toEqual([]);

    // Notice queued for a parent that then archives gets closed (body=NULL) while preserving tombstone
    h.store.insertChildQuestionNotice({
      interactionId: "int_archived_parent",
      parentThreadId: "thr_parent",
      childThreadId: "thr_child",
      body: "Pending notice",
      createdAt: Date.now(),
    });
    await h.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: "thr_parent", archivedAt: Date.now() }),
    });
    expect(h.store.listPendingChildQuestionNoticeIds()).toEqual([]);
    expect(h.store.hasChildQuestionNotice("int_archived_parent")).toBe(true);
  });

  it("inspects child threads on experimental_thread.events and does not loop or double-forward when parent is archived/unarchived", async () => {
    const h = await setupChildRouting();
    h.threads.set("thr_parent", makeThreadResponse({ id: "thr_parent", title: "Archived Parent", archivedAt: 1000 }));
    h.listInteractions.mockResolvedValue([
      {
        id: "int_fixed_archived",
        threadId: "thr_child",
        status: "pending",
        origin: { kind: "provider", providerId: "codex" },
        payload: {
          kind: "user_question",
          questions: [
            {
              id: "q1",
              prompt: "Proceed?",
              allowFreeText: false,
              required: true,
              options: [{ id: "y", label: "Yes" }],
            },
          ],
        },
      },
    ]);

    await h.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: h.threads.get("thr_child")!,
    } as any);
    await vi.waitFor(() => expect(h.store.hasChildQuestionNotice("int_fixed_archived")).toBe(true));
    expect(h.send).not.toHaveBeenCalled();
    expect(h.store.listPendingChildQuestionNoticeIds()).toEqual([]);

    // Parent unarchives and another child event fires -> tombstone prevents duplicate forward
    h.threads.set("thr_parent", makeThreadResponse({ id: "thr_parent", title: "Unarchived Parent", archivedAt: null }));
    await h.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: h.threads.get("thr_child")!,
    } as any);
    await new Promise((r) => setTimeout(r, 20));
    expect(h.send).not.toHaveBeenCalled();
  });
});
