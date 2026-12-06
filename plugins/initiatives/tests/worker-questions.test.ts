import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, expect, test, vi } from "vitest";
import { harness } from "./helpers";
import { syncQuestionTools } from "../server/question-tools";
import { workerQuestions } from "../server/worker-questions";

const close: (() => void)[] = [];
afterEach(() => {
  for (const fn of close.splice(0)) fn();
  vi.useRealTimers();
});
async function setup() {
  const h = harness();
  close.push(() => h.db.close());
  const id = await h.create();
  const { threadId } = await h.life.spawn(id, { label: "Worker", purpose: "Test", text: "Build" }, "lead");
  const events = new Map(), list = vi.fn(async (): Promise<unknown[]> => []);
  const cancel = vi.fn(), resolve = vi.fn(), log = { info: vi.fn(), warn: vi.fn() };
  Object.assign(h.threads, { interactions: { list, cancel, resolve } });
  const register = () => workerQuestions({
    sdk: h.life.sdk, log, events: { on: (name: string, handler: unknown) => events.set(name, handler) },
  } as unknown as BbPluginApi, h.life);
  const sweep = register();
  const event = (id = threadId) => events.get("experimental_thread.events")({ thread: { id }, sequence: 10 });
  const pending = (interaction: unknown) => events.get("interaction.pending")({ thread: { id: threadId }, interaction });
  const prompt = {
    threadId, id: "q", status: "pending",
    origin: { kind: "plugin", pluginId: "provider-codex", rendererId: "async-question" },
    payload: { kind: "plugin", title: "Question", data: { questions: [{ title: "Which database?", options: ["SQLite", "Postgres"] }] } },
  };
  h.threads.send.mockClear();
  return { ...h, id, threadId, event, pending, list, cancel, resolve, prompt, log, register, sweep };
}
test("checks again after Codex opens the prompt and claims concurrent notices once", async () => {
  const h = await setup();
  await h.event(); // Extension state arrived before requestInput.
  h.list.mockResolvedValue([h.prompt]);
  await Promise.all([h.event(), h.pending(h.prompt), h.event()]);
  expect(h.cancel).toHaveBeenCalledExactlyOnceWith({ threadId: h.threadId, interactionId: "q" });
  expect(h.threads.send).toHaveBeenCalledExactlyOnceWith({
    threadId: "lead", senderThreadId: h.threadId, mode: "queue-if-active",
    input: [{ type: "text", mentions: [], text: expect.stringMatching(/W1.*auto-dismissed.*Which database\? \(SQLite \/ Postgres\).*initiative_message.*initiative_question/s) }],
  });
});
test("suppresses a recent matching lead message, but forwards different or older questions", async () => {
  const h = await setup();
  vi.useFakeTimers();
  await h.life.message(h.id, { to: "lead", text: "Build is ready. Which database? SQLite or Postgres?" }, h.threadId);
  await h.pending(h.prompt);
  expect(h.threads.send).toHaveBeenCalledTimes(1);
  await h.pending({ ...h.prompt, id: "different", payload: { ...h.prompt.payload, data: { questions: [{ title: "Which region?" }] } } });
  vi.advanceTimersByTime(60_001);
  await h.pending({ ...h.prompt, id: "later" });
  expect(h.cancel).toHaveBeenCalledTimes(3);
  expect(h.threads.send).toHaveBeenCalledTimes(3);
});
test("resolves native questions with the coordinator steer and forwards their choices", async () => {
  const h = await setup();
  const native = { id: "native", status: "pending", threadId: h.threadId, payload: { kind: "user_question", questions: [
    { id: "db", prompt: "Which database?", required: true, allowFreeText: true, options: [{ label: "Postgres", value: "pg" }] },
    { id: "why", prompt: "Why?", required: true, allowFreeText: true },
  ] } };
  await h.pending(native);
  const answer = { selected: [], freeText: expect.stringContaining("Routed to your Initiative coordinator.") };
  expect(h.resolve).toHaveBeenCalledExactlyOnceWith({ threadId: h.threadId, interactionId: "native",
    resolution: { kind: "user_answer", answers: { db: answer, why: answer } } });
  expect(h.threads.send).toHaveBeenCalledWith(expect.objectContaining({ input: [expect.objectContaining({ text: expect.stringMatching(/Which database\? \(Postgres\).*Why\?/s) })] }));
  await h.pending({ ...native, id: "fixed", payload: { ...native.payload, questions: [{ ...native.payload.questions[0], allowFreeText: false }] } });
  expect(h.resolve).toHaveBeenCalledTimes(1);
  expect(h.cancel).not.toHaveBeenCalled();
  expect(h.threads.send).toHaveBeenLastCalledWith(expect.objectContaining({ input: [expect.objectContaining({ text: expect.stringContaining("still pending") })] }));
});
test("preserves approvals, permissions, plans, other plugins and non-pending questions", async () => {
  const h = await setup();
  h.list.mockResolvedValue([
    ...["command", "permission_grant", "plan"].map(kind => ({ ...h.prompt, payload: { kind: "approval", subject: { kind } } })),
    { ...h.prompt, origin: { ...h.prompt.origin, rendererId: "macos-permission" } },
    { ...h.prompt, origin: { ...h.prompt.origin, pluginId: "unrelated" } },
    { ...h.prompt, status: "resolving" },
  ]);
  await h.event();
  expect(h.cancel).not.toHaveBeenCalled();
  expect(h.resolve).not.toHaveBeenCalled();
  expect(h.threads.send).not.toHaveBeenCalled();
});
test("leaves coordinators, adhoc threads and stopped workers alone", async () => {
  const h = await setup();
  h.db.prepare("update workers set user_stopped=1 where thread_id=?").run(h.threadId);
  for (const id of ["lead", "adhoc", h.threadId]) {
    await h.event(id);
    await h.pending({ ...h.prompt, threadId: id });
  }
  expect(h.list).not.toHaveBeenCalled();
  expect(h.cancel).not.toHaveBeenCalled();
  expect(h.threads.send).not.toHaveBeenCalled();
});
test("recovers an existing Questions round at startup and retries delivery after reload", async () => {
  const h = await setup();
  h.list.mockResolvedValue([{ ...h.prompt, origin: { kind: "plugin", pluginId: "questions", rendererId: "round" },
    payload: { kind: "plugin", title: "Round 1", data: { roundId: "round" } } }]);
  h.life.sdk.plugins.callRpc = vi.fn(async ({ outputSchema }) => outputSchema.parse({
    round: { questions: [{ title: "Choose a host", options: [{ id: "a", label: "Linux" }] }] },
  }));
  h.threads.send.mockRejectedValue(new Error("Coordinator unavailable"));
  await h.sweep();
  expect(h.cancel).toHaveBeenCalledTimes(1);
  h.list.mockResolvedValue([]);
  h.threads.send.mockReset().mockResolvedValue({ delivery: "sent" });
  const reload = h.register();
  await reload();
  await reload();
  expect(h.threads.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    input: [expect.objectContaining({ text: expect.stringContaining("Choose a host (Linux)") })],
  }));
});
test("routes BB's blocking AskUserQuestion plugin with its rendered prompts and option labels", async () => {
  const h = await setup();
  await h.pending({ ...h.prompt, origin: { kind: "plugin", pluginId: "ask-user-question", rendererId: "ask-user-question" },
    payload: { kind: "plugin", title: "Question", data: { questions: [
      { prompt: "Which package?", shortLabel: "Package", options: [{ value: "one", label: "React" }] },
    ] } } });
  expect(h.cancel).toHaveBeenCalledExactlyOnceWith({ threadId: h.threadId, interactionId: "q" });
  expect(h.threads.send).toHaveBeenCalledWith(expect.objectContaining({
    input: [expect.objectContaining({ text: expect.stringContaining("Which package? (React)") })],
  }));
});
test("sweep retries a failed pending event with no more activity on the worker", async () => {
  const h = await setup();
  await h.sweep(); // Consume the startup scan before this prompt exists.
  h.cancel.mockRejectedValueOnce(Error("offline"));
  await h.pending(h.prompt);
  expect(h.threads.send).not.toHaveBeenCalled();
  h.list.mockResolvedValue([h.prompt]);
  await h.sweep();
  expect(h.cancel).toHaveBeenCalledTimes(2);
  expect(h.threads.send).toHaveBeenCalledTimes(1);
});
test("closes failed deliveries when their Initiative has been archived", async () => {
  const h = await setup();
  h.threads.send.mockRejectedValueOnce(Error("offline"));
  await h.pending(h.prompt);
  await h.life.manage(h.id, { action: "archive" });
  await h.sweep();
  expect(h.threads.send).toHaveBeenCalledTimes(1);
  expect(h.db.prepare("select body from worker_question_notices where interaction_id='q'").get()).toEqual({ body: null });
});

test("publishes active membership into Questions metadata and removes only its own flag on retirement", async () => {
  const h = await setup();
  const update = vi.fn().mockResolvedValue({});
  Object.assign(h.threads, { updatePluginMetadata: update });
  const flush = syncQuestionTools(h.life);
  await flush();
  expect(update).toHaveBeenCalledExactlyOnceWith({
    threadId: h.threadId, pluginId: "questions", set: { initiativeWorker: true },
  });
  await syncQuestionTools(h.life)(); // Reload with the same stored roles.
  expect(update).toHaveBeenCalledTimes(1);
  h.life.retire(h.id, 1, h.threadId, "finished");
  await flush();
  expect(update).toHaveBeenLastCalledWith({
    threadId: h.threadId, pluginId: "questions", remove: ["initiativeWorker"],
  });
  await flush();
  expect(update).toHaveBeenCalledTimes(2);
});
