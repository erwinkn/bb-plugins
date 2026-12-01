import { describe, expect, it } from "vitest";
import { fixture, projectFixture, report } from "./fake-native";
import { clearCatalogCache } from "../lib/bb";
import { DEFAULT_COORDINATOR_INSTRUCTIONS, DEFAULT_WORKER_INSTRUCTIONS, GUIDANCE_RESET_FLAG } from "../lib/guidance";
import { MAX_GUIDANCE_CHARACTERS } from "../lib/settings";

// T136: Initiatives as threads, labels and messages. Workers are spawned or messaged; a
// report is the final message; done is closing the task or retiring the worker; a fresh
// coordinator starts from a handover GPT-6 Luna High writes from recent activity.
type Fx = Awaited<ReturnType<typeof projectFixture>>["f"];
const tool = async (f: Fx, name: string, input: unknown, threadId = "coordinator") => JSON.parse(await f.harness.callAgentTool(name, input, { threadId }) as string);
let seq = 100;
/** The latest brief the plugin sent, as BB records a turn's input. */
const latestBrief = (f: Fx) => (f.store.db.prepare("SELECT brief_text FROM assignments ORDER BY rowid DESC LIMIT 1").get() as { brief_text: string } | undefined)?.brief_text ?? "";
/** A turn that received `input` (by default the latest brief) and ends with this final message. */
function finishTurn(f: Fx, text: string, status = "completed", input = latestBrief(f)) {
  const request = `creq_${++seq}`;
  f.history.push({ type: "client/turn/requested", seq: ++seq, createdAt: Date.now(), data: { requestId: request, initiator: "agent", input: [{ type: "text", text: input }] } });
  // The turn began before anything the test filed in it.
  f.history.push({ type: "turn/started", seq: ++seq, createdAt: Date.now() - 60_000 });
  f.history.push({ type: "turn/input/accepted", seq: ++seq, createdAt: Date.now(), data: { clientRequestId: request } });
  f.history.push({ type: "item/completed", seq: ++seq, createdAt: Date.now(), data: { item: { type: "agentMessage", id: `m${seq}`, text } } });
  f.history.push({ type: "turn/completed", seq: ++seq, createdAt: Date.now() + 1, data: { status } });
}
/** Lets the writer's model appear in the native catalog. */
function lunaAvailable(f: Fx) {
  f.execution.set("catalog-probe", { model: "gpt-6-luna", reasoningLevel: "high" });
  clearCatalogCache();
}

describe("T136 giving work: spawn or message, tasks optional", () => {
  it("spawns a worker without any task; the brief is the label, the text and the report line", async () => {
    const { f, project } = await projectFixture();
    const [r] = await tool(f, "initiative_spawn", { label: "Search index", purpose: "search ranking", text: "Index archived records. Verify with npm test." });
    expect(r).toMatchObject({ worker: "W1", assignment: "A1", state: "running" });
    const brief = f.spawn.mock.calls.at(-1)![0].prompt as string;
    // v9: a brief ends with the reviewer command; W578: no standing rules.
    expect(brief).toMatch(/^W1 "Search index" \(search ranking\) · work\n\nIndex archived records\. Verify with npm test\.\n\nAdventure drive: \/[^\n]*\/drives\/[^\n]* (?:It is empty so far|Its file list is loading: ls the folder)\.\n\nExecution: .*\n\nFinish by calling initiative_report with your full report\.\n\nReviewer command \(code-review skill\):\nbb thread spawn [^]*\n\n\[initiatives:op_[a-z0-9]+\]$/);
    expect(brief).not.toMatch(/Standing rules|initiative_rule/);
    // W537: the default fallback reviewer differs from the default reviewer, so its command follows.
    // W584: plus the drive's line, about 300 characters while the drive is empty.
    expect(brief.length).toBeLessThan(2000);
    expect(f.store.assignment(project.id, 1)).toMatchObject({ taskNums: [], role: "work" });
  });

  it("a message with work:true gives an existing worker more work; a plain message gives none", async () => {
    const { f, project } = await projectFixture();
    const [w] = await tool(f, "initiative_spawn", { label: "Search", purpose: "search", text: "First part." });
    await f.service.report(w.threadId, report());
    f.idle(w.threadId);
    await tool(f, "initiative_message", { to: "W1", text: "A question about your report." });
    expect(f.store.assignments(project.id)).toHaveLength(1);
    const [more] = await tool(f, "initiative_message", { to: "W1", text: "Now the second part.", work: true });
    expect(more).toMatchObject({ worker: "W1", assignment: "A2" });
    expect(f.send.mock.calls.at(-1)![0].input[0].text).toMatch(/^W1 "Search" \(search\) · work\n\nNow the second part\./);
    await expect(tool(f, "initiative_message", { to: "coordinator", text: "x", work: true }, w.threadId)).rejects.toThrow(/worker/);
  });

  it("workers cannot give work, and reviewers never take it", async () => {
    const { f } = await projectFixture();
    const [w] = await tool(f, "initiative_spawn", { label: "Search", purpose: "search", text: "Do it." });
    await f.service.report(w.threadId, report());
    await expect(tool(f, "initiative_spawn", { label: "X", purpose: "x", text: "y" }, w.threadId)).rejects.toThrow(/not the current coordinator/);
    // v9: workers run their own reviewers; a lead's review spawn is refused with what replaces it.
    await expect(tool(f, "initiative_spawn", { role: "review", reviews: "W1", label: "Review", purpose: "review W1", text: "Check it." })).rejects.toThrow(/Workers run their own reviews/);
  });
});

describe("T136 the final message is the report", () => {
  it("v9: a turn end records nothing; only initiative_report finishes work", async () => {
    const { f, project } = await projectFixture();
    const task = f.task(project.id, "Archived search");
    const [w] = await tool(f, "initiative_spawn", { label: "Search", purpose: "search", text: "Do it.", tasks: [task.ref] });
    finishTurn(f, "Reviewer r1 is running; waiting for it.");
    await f.runtime.onThreadIdle(f.idle(w.threadId));
    expect(f.store.assignment(project.id, 1)).toMatchObject({ state: "running", report: null });
    expect(f.store.task(project.id, task.num)).toMatchObject({ status: "in_progress", statusReason: "W1 on A1" });
    await tool(f, "initiative_report", { outcome: "done", summary: "Done after 2 review rounds, last verdict clean.", report: "Done." }, w.threadId);
    expect(f.store.assignment(project.id, 1)).toMatchObject({ state: "reported", report: { outcome: "succeeded" } });
    expect(f.store.task(project.id, task.num)).toMatchObject({ status: "done", statusReason: "W1 reported done, no PR" });
    const read = await tool(f, "initiative_read", { refs: ["W1"] });
    expect(read.items[0].latestReport).toMatchObject({ ref: "A1", outcome: "done" });
  });

  it("an interrupted turn or a turn without a message records nothing", async () => {
    const { f, project } = await projectFixture();
    const [w] = await tool(f, "initiative_spawn", { label: "Search", purpose: "search", text: "Do it." });
    finishTurn(f, "Half-way there", "interrupted");
    await f.runtime.onThreadIdle(f.idle(w.threadId));
    expect(f.store.assignment(project.id, 1)!.report).toBeNull();
  });
});

describe("T136 coordinator handover written by GPT-6 Luna High", () => {
  it("writes the handover in a short-lived Codex thread, then starts the new coordinator with it", async () => {
    const { f, project } = await projectFixture();
    lunaAvailable(f);
    f.idle("coordinator");
    const spawns = f.spawn.mock.calls.length;
    const started = await f.service.replaceCoordinator(project.id, { reason: "Fresh context" });
    expect(started).toMatchObject({ state: "writing-handover" });
    const writer = f.spawn.mock.calls.at(-1)![0];
    expect(f.spawn.mock.calls.length).toBe(spawns + 1);
    expect(writer).toMatchObject({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: "high", title: "Handover · Search", pluginMetadata: { role: "handover-writer", projectId: project.id } });
    expect(writer).not.toHaveProperty("parentThreadId");
    expect(writer.prompt).toContain('Write a short handover for the new coordinator of the Initiative "Search" from this dated snapshot.');
    expect(writer.prompt).toMatch(/Snapshot captured at \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
    expect(writer.prompt).toContain("Objective: Make historical search useful");
    // The writer gets no Initiative tools.
    const writerThread = [...f.threads.keys()].at(-1)!;
    const { makePluginAgentConfigurationContext } = await import("@get-bb/plugin-sdk/testing");
    expect((await f.harness.resolveAgentConfiguration(makePluginAgentConfigurationContext({ thread: f.threads.get(writerThread)!, pluginMetadata: f.metadata.get(writerThread) as never }))).tools).toEqual([]);
    expect(f.store.project(project.id)!.coordinatorThreadId).toBe("coordinator");
    const before = f.history.length;
    finishTurn(f, "Objective: historical search. In flight: nothing. Next: index archived rows.");
    // The writer's turn is in the writer's thread (W188: coordinator activity would make it stale).
    for (const row of f.history.slice(before)) row.threadId = writerThread;
    await f.runtime.onThreadIdle(f.idle(writerThread));
    const seed = f.spawn.mock.calls.at(-1)![0];
    expect(seed.title).toBe("Search · coordinator");
    // W188 (F1): the handover is dated by its capture, and the replacement says it is complete.
    expect(seed.prompt).toMatch(/Handover from the previous coordinator:\n\nWritten from a snapshot captured at \d{4}-\d\d-\d\d \d\d:\d\d UTC; anything later is not in it\. Read the overview first \(initiative_read\): things may have moved since the capture time\.\n\nObjective: historical search\. In flight: nothing\. Next: index archived rows\./);
    expect(seed.prompt).toContain("this replacement is complete");
    expect(f.store.project(project.id)!.coordinatorThreadId).not.toBe("coordinator");
    expect(f.archive).toHaveBeenCalledWith(expect.objectContaining({ threadId: writerThread }));
    expect(f.store.handoverDraft(project.id)).toBeNull();
    // Nothing persistent: the overview never injects a checkpoint.
    expect(f.store.project(project.id)!.checkpoint).toBeNull();
  });

  it("falls back to a plain listing at once when Luna is unavailable, so a replacement never blocks", async () => {
    const { f, project } = await projectFixture();
    clearCatalogCache();
    f.idle("coordinator");
    await f.service.replaceCoordinator(project.id, { reason: "Fresh context" });
    const seed = f.spawn.mock.calls.at(-1)![0].prompt as string;
    expect(seed).toMatch(/Handover from the previous coordinator:\n\nWritten from a snapshot captured at [^\n]+\n\n\(Generated without Luna: GPT-6 Luna is not available/);
    expect(seed).toContain('# Initiative "Search"');
    expect(f.store.project(project.id)!.coordinatorThreadId).not.toBe("coordinator");
  });

  it("uses the handover the user reviewed, as written", async () => {
    const { f, project } = await projectFixture();
    f.idle("coordinator");
    await f.service.replaceCoordinator(project.id, { reason: "Fresh context", handover: "Edited by Erwin: start with T4." });
    expect(f.spawn.mock.calls.at(-1)![0].prompt).toContain("Handover from the previous coordinator:\n\nEdited by Erwin: start with T4.");
  });

  it("a writer that runs too long is replaced by the plain listing", async () => {
    const { f, project } = await projectFixture();
    lunaAvailable(f);
    await f.service.startHandoverDraft(project.id, {});
    const draft = f.store.handoverDraft(project.id)!;
    expect(draft.state).toBe("generating");
    f.store.db.prepare("UPDATE handover_drafts SET updated_at=? WHERE project_id=?").run(0, project.id);
    await f.service.sweepHandoverDrafts();
    expect(f.store.handoverDraft(project.id)).toMatchObject({ state: "ready", source: "fallback", detail: "the writer took longer than 10 minutes" });
  });

  it("recreate-coordinators --dry-run writes and prints handovers without starting anything; the real run starts them", async () => {
    const { f, project } = await projectFixture();
    f.idle("coordinator");
    const spawns = f.spawn.mock.calls.length;
    const dry = await f.harness.runCli(["recreate-coordinators", "--all", "--dry-run", "--wait=0"]);
    expect(dry.exitCode).toBe(0);
    const [entry] = JSON.parse(dry.stdout!);
    expect(entry).toMatchObject({ initiative: project.id, name: "Search", state: "ready", source: "fallback" });
    expect(entry.handover).toContain('# Initiative "Search"');
    expect(f.spawn.mock.calls.length).toBe(spawns);
    expect(f.store.project(project.id)!.coordinatorThreadId).toBe("coordinator");
    const real = await f.harness.runCli(["recreate-coordinators", project.id, "--wait=0"]);
    expect(real.exitCode).toBe(0);
    expect(f.store.project(project.id)!.coordinatorThreadId).not.toBe("coordinator");
    expect(f.spawn.mock.calls.at(-1)![0].prompt).toContain("Reason: Coordinator recreated after the BB restart.");
    expect((await f.harness.runCli(["recreate-coordinators"])).exitCode).toBe(1);
  });
});

describe("T136 instructions", () => {
  it("defaults are short, within the bound, and say what the brief now leaves out", () => {
    // W198 added PR stages and batching (one line).
    // Erwin (2026-10-07) added the per-role model line.
    // W210 (D417) added the stuck-worker line.
    // W215: reports arrive as summaries; read the full report only when needed.
    // W224 (D437, D438): PR records (category, where each PR stands), in the PR line.
    // W259: one PR per worker, model by difficulty, fresh fix workers.
    // Erwin (2026-10-10): slow hands-on work goes to a worker, so the coordinator answers fast.
    // W488: record the user's chat answer on its Inbox card before continuing the worker.
    // W534 (rule R8, Erwin 2026-10-20): the clean-review rule and the second-reviewer line grew both texts.
    // Oracle for Erwin (2026-11-13): the expert reviewer is rare and named by its question.
    expect(DEFAULT_COORDINATOR_INSTRUCTIONS.length).toBeLessThan(3100);
    // Erwin (2026-10-07) added the no-narration rule to the worker text.
    // W210 (D417): reports go through initiative_report; stop background work first.
    // W215: the summary stands on its own (outcome, PR and head, merge order, what is needed).
    // v9: the worker owns its review loop; the reviewer command moved to briefs.
    // Erwin (2026-10-15): trivial changes skip review; 6 converging review rounds.
    // W498 (Erwin, 2026-10-17): rule R5 replaced the round caps; questions go in blocked reports.
    // W548: never wait on CI, the plugin wakes you (the cap is MAX_GUIDANCE_CHARACTERS, 3,584).
    // W554: watch your PR after opening or pushing it, unwatch it once handed off.
    // Muse Wonder Full as an optional expert reviewer next to Fable (Erwin, 2026-11-02).
    // Oracle for Erwin (2026-11-13): never pick an expert reviewer yourself.
    expect(DEFAULT_WORKER_INSTRUCTIONS.length).toBeLessThan(3400);
    for (const text of [DEFAULT_COORDINATOR_INSTRUCTIONS, DEFAULT_WORKER_INSTRUCTIONS]) expect(text.length).toBeLessThanOrEqual(MAX_GUIDANCE_CHARACTERS);
    expect(DEFAULT_COORDINATOR_INSTRUCTIONS).toContain("One worker per PR (or a few small related ones) with initiative_spawn. Don't start reviewers: workers do.");
    expect(DEFAULT_WORKER_INSTRUCTIONS).toContain("Keep reviewing while P1s and P2s converge");
    expect(DEFAULT_WORKER_INSTRUCTIONS).toContain("Finish with initiative_report");
  });

  it("replaces saved instructions with the new defaults once, outright; later edits stay", async () => {
    const f = fixture({ coordinatorInstructions: "Old agent-upgraded coordinator text.", workerInstructions: "Old agent-upgraded worker text." });
    await f.preferences.ready;
    expect(f.preferences.configuration()).toMatchObject({ coordinatorInstructions: DEFAULT_COORDINATOR_INSTRUCTIONS, workerInstructions: DEFAULT_WORKER_INSTRUCTIONS });
    expect(await f.preferences.handle.get()).toMatchObject({ coordinatorInstructions: DEFAULT_COORDINATOR_INSTRUCTIONS, workerInstructions: DEFAULT_WORKER_INSTRUCTIONS });
    expect(f.store.hasFlag(GUIDANCE_RESET_FLAG)).toBe(true);
    await f.preferences.handle.experimental_set({ workerInstructions: "Erwin's own edit." });
    expect(f.preferences.configuration().workerInstructions).toBe("Erwin's own edit.");
    expect(f.send).not.toHaveBeenCalled();
  });
});

describe("T136 sessions constructed before the change", () => {
  it("older payloads still run, and removed actions answer with what replaces them", async () => {
    const { f, project } = await projectFixture();
    const task = f.task(project.id);
    const [d] = await tool(f, "initiative_delegate", { action: "delegate", route: "fresh", tasks: [task.ref], label: "Old", area: "old" });
    expect(d).toMatchObject({ worker: "W1" });
    await tool(f, "initiative_report", report(), d.threadId);
    expect(f.store.assignment(project.id, 1)).toMatchObject({ state: "reported", report: { outcome: "succeeded" } });
    expect(await tool(f, "initiative_progress", { note: "Half-way" }, d.threadId)).toMatchObject({ note: expect.stringMatching(/no longer recorded/) });
    await expect(tool(f, "initiative_task", { action: "task-accept", task: task.ref })).rejects.toThrow(/follows its work/);
    await expect(tool(f, "initiative_task", { action: "assignment-reject", assignment: "A1", reason: "x" })).rejects.toThrow(/message the worker/);
    await expect(tool(f, "initiative_delegate", { action: "delegate", route: "fork", worker: "W1" })).rejects.toThrow(/spawn a fresh worker/i);
    expect(await tool(f, "initiative_task", { action: "task-create", title: "Old style", summary: "Created by an older session." })).toMatchObject({ title: "Old style" });
    expect(await tool(f, "initiative_manage", { action: "pause", paused: true })).toBeTruthy();
    expect(f.store.project(project.id)!.paused).toBe(true);
  });
});
