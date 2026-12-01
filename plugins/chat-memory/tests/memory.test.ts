import { describe, expect, it, vi } from "vitest";
import { TURN_CONTEXT_TOOL, supportsOptChat, type MemoryStatus } from "../lib/memory";
import { TURN_PROMPT } from "../lib/prompt";
import { fakeLuna, fixture, stuckLuna } from "./fixture";

const fresh = (answer: unknown) => answer as { session: "fresh"; sessionId: string; systemPrompt: string; input: string };
const toolNames = async (f: ReturnType<typeof fixture>, threadId: string, options?: Parameters<ReturnType<typeof fixture>["configureAgent"]>[1]) =>
  (await f.configureAgent(threadId, options)).tools.map((t) => t.name).sort();

describe("T145 scopes", () => {
  it("gives a scope's threads their memory tools, and the hidden turn hook only in an OptChat memory on a provider that supports it", async () => {
    const f = fixture();
    await f.attach("initiatives", "prj_1", f.thread("coord"), f.thread("talk", { providerId: "codex" }), f.thread("agy", { providerId: "acp-antigravity" }));
    expect(await toolNames(f, "coord")).toEqual([TURN_CONTEXT_TOOL, "memory_read", "memory_zoom"]);
    expect(await toolNames(f, "talk", { providerId: "codex" })).toEqual(["memory_read", "memory_zoom"]);
    expect(await toolNames(f, "agy", { providerId: "acp-antigravity" })).toEqual(["memory_read", "memory_zoom"]);
    const config = await f.configureAgent("coord");
    expect(config.instructions).toMatch(/^Memory: every message of this chat is logged/);
    // Any other memory is Regular: tools, no hook.
    f.thread("plain");
    await f.configure("plain", {});
    expect(await toolNames(f, "plain")).toEqual(["memory_read", "memory_zoom"]);
    // A worker carries no memoryScope; a thread nobody attached has nothing.
    f.thread("worker", { originPluginId: "initiatives", metadata: { role: "worker" } });
    expect(await toolNames(f, "worker", { parentThreadId: "coord", origin: "initiatives" })).toEqual([]);
    expect(await toolNames(f, "someone-else")).toEqual([]);
    expect(f.store.thread("worker")).toBeNull();
  });

  it("lets only plugins attach a thread, and nobody switch a mode: it follows the role (D452, R3)", async () => {
    const f = fixture();
    f.thread("coord");
    await expect(f.harness.behavior.callRpc("attach", { threadId: "coord", key: "prj_1" })).rejects.toThrow(/attached to a memory by the plugin that owns it/);
    expect(await f.attach("initiatives", "prj_1", "coord")).toBe("initiatives:prj_1");
    await expect(f.harness.behavior.callRpc("configure", { threadId: "coord", compactTokens: 1 }, { experimental_caller: { kind: "plugin", pluginId: "initiatives" } })).rejects.toThrow(/Only the user/);
    // The RPC has no mode: every request for one is refused, for any caller, and nothing changes.
    for (const mode of ["regular", "hybrid", "optchat"]) {
      await expect(f.configure("coord", { mode })).rejects.toThrow(/rpc input validation failed/);
      await expect(f.harness.behavior.callRpc("configure", { threadId: "coord", mode }, { experimental_caller: { kind: "plugin", pluginId: "initiatives" } })).rejects.toThrow();
    }
    expect(f.store.scope("initiatives:prj_1")!.mode).toBe("optchat");
    expect(((await f.configure("coord", {})) as MemoryStatus).mode).toBe("optchat");
    // No tool or command writes it.
    expect(f.harness.inspection.registrations.agentTools.map((t: { name: string }) => t.name).sort()).toEqual(["memory_read", "memory_zoom", TURN_CONTEXT_TOOL].sort());
    for (const argv of [["configure", "coord"], ["mode", "optchat"], ["set", "regular"], ["import-initiatives"]]) expect((await f.harness.behavior.runCli(argv, { threadId: "coord" })).exitCode).toBe(2);
  });

  it("logs every thread of a scope into one log, a turn at a time as each one completes", async () => {
    const f = fixture();
    f.thread("a", { title: "Coordinator" });
    f.thread("b", { title: "Discussion" });
    f.thread("w", { title: "W12 Fix the parser — parser" });
    await f.attach("initiatives", "prj_1", "a", "b");
    f.say("a", "plan the release");
    f.say("b", "what about docs?");
    f.reply("a", "Release planned.");
    f.say("a", "[bb message from thread:w] done: parser fixed", { initiator: "agent", senderThreadId: "w" });
    f.done("a");
    await f.idle("a");
    await f.idle("a");
    f.reply("b", "Docs are fine.");
    f.done("b");
    await f.idle("b");
    expect(f.store.messages("initiatives:prj_1").map((m) => `${m.threadId} ${m.kind}: ${m.text}`)).toEqual([
      "a user: plan the release",
      "a agent: Release planned.",
      "a work: [W12 Fix the parser — parser] done: parser fixed",
      "b user: what about docs?",
      "b agent: Docs are fine.",
    ]);
    // A tree builds over the shared log.
    expect((await f.memory.status("initiatives:prj_1")).tree.nodes).toBeGreaterThan(0);
  });

  // D527: BB runs several queued agent messages as one turn; senderThreadId names only the first.
  it("names every sender of a turn that carries several agents' messages", async () => {
    const f = fixture();
    f.thread("a", { title: "Coordinator" });
    f.thread("v", { title: "W11 Fix the lexer — lexer" });
    f.thread("w", { title: "W12 Fix the parser — parser" });
    await f.attach("initiatives", "prj_1", "a");
    const group = (sender: string, text: string) => [{ type: "text", text: `[bb message from thread:${sender}; sent 2026-10-14T14:02:11Z]\n\n${text}` }];
    const inputGroups = [group("v", "done: lexer fixed"), group("w", "done: parser fixed")];
    f.say("a", "", { initiator: "agent", senderThreadId: "v", input: inputGroups.flat(), inputGroups });
    f.done("a");
    await f.idle("a");
    expect(f.store.messages("initiatives:prj_1").map((m) => `${m.threadId} ${m.kind}: ${m.text}`)).toEqual([
      "a work: [W11 Fix the lexer — lexer] done: lexer fixed",
      "a work: [W12 Fix the parser — parser] done: parser fixed",
    ]);
  });

  it("logs a plugin's brief as a note, skips /compact, tags BB notices, and marks a stopped turn", async () => {
    const f = fixture();
    await f.attach("initiatives", "prj_1", f.thread("c", { originPluginId: "initiatives" }));
    f.say("c", "This thread is starting as coordinator…", { source: "spawn" });
    f.say("c", "hello");
    f.say("c", "/compact");
    f.say("c", "[bb system] W3 finished", { initiator: "system" });
    f.reply("c", "On it");
    f.done("c", "interrupted");
    await f.idle("c");
    expect(f.log("initiatives:prj_1")).toEqual([
      "note: This thread is starting as coordinator…",
      "user: hello",
      "work: [bb] W3 finished",
      "agent: On it",
      "work: [bb] (stopped) This turn was stopped before it finished.",
    ]);
  });
});

describe("T145 turns (one path per mode, D458)", () => {
  /** A coordinator's memory (OptChat), or a personal one (Regular). */
  async function scoped(mode: "regular" | "optchat" = "optchat") {
    const f = fixture();
    await f.attach(mode === "optchat" ? "initiatives" : "chat-memory", "prj_1", f.thread("a", { title: "Coordinator" }), f.thread("b", { title: "Discussion" }));
    for (let n = 0; n < 3; n++) f.turn("a", `question ${n}`, `answer ${n}`);
    await f.idle("a");
    return f;
  }

  it("lets the session go on in a Regular memory", async () => {
    const f = await scoped("regular");
    expect(await f.ask("a", f.say("a", "next"), "next")).toEqual({});
    // A thread outside every scope: nothing to do.
    expect(await fixture().ask("x", "creq_1", "hi")).toEqual({});
  });

  it("starts an OptChat turn in a fresh session over the whole shared log, which holds completed turns only", async () => {
    const f = await scoped();
    f.turn("b", `a point from the discussion: ${"long ".repeat(200)}`);
    await f.idle("b");
    const answer = fresh(await f.ask("a", f.say("a", "what now?"), "what now?"));
    expect(answer.session).toBe("fresh");
    expect(answer.systemPrompt.startsWith(TURN_PROMPT)).toBe(true);
    const view = `${answer.systemPrompt}\n${answer.input}`;
    // Every message logged so far is summarized here (idle waited for the builds), the discussion's included.
    expect(view).toMatch(/\|summary of \d+/);
    expect(view).not.toMatch(/user: what now\?/);
    // The lines cover every message logged, in order, once.
    let covered = 0;
    for (const [, id, n] of view.matchAll(/^(\d+)\+(\d+)\|/gm)) {
      expect(Number(id)).toBe(covered);
      covered += Number(n);
    }
    expect(covered).toBe(f.store.count("initiatives:prj_1"));
    expect(answer.input).toMatch(/Now: \d{4}-\d\d-\d\d \d\d:\d\dZ\.\n\nNew message:\nwhat now\?$/);
    // The turn ends; nobody announces it. The next turn copies it first, shows it whole (no summary
    // yet), and keeps the frozen lines, so the system prompt (and the fork's seed) is reused.
    f.reply("a", "do X");
    f.done("a");
    f.memory.useSummarizer(stuckLuna);
    const next = fresh(await f.ask("a", f.say("a", "and then?"), "and then?"));
    expect(next.systemPrompt).toBe(answer.systemPrompt);
    expect(next.input).toMatch(/^<chat>\n8\+1\|user: what now\?\n9\+1\|agent: do X\n<\/chat>/);
    f.memory.dispose();
  });

  it("fails the turn visibly when the memory view cannot be built, and refuses an ask that is not protocol 4", async () => {
    const f = await scoped();
    const memory = f.memory as unknown as { tree: () => unknown };
    const tree = memory.tree;
    memory.tree = () => {
      throw new Error("tree store unreadable");
    };
    await expect(f.ask("a", f.say("a", "hi"), "hi")).rejects.toThrow(/OptChat memory unavailable for this turn: tree store unreadable/);
    memory.tree = tree;
    await expect(f.ask("a", f.say("a", "go"), "go", { protocol: 3 })).rejects.toThrow(/called by BB's provider bridges only/);
    await expect(f.harness.behavior.callAgentTool(TURN_CONTEXT_TOOL, { input: "hi" }, { threadId: "a" })).rejects.toThrow(/called by BB's provider bridges only/);
  });

  it("waits for summaries only once more than 32 KB has none (D487), then answers", async () => {
    const f = await scoped();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    f.memory.useSummarizer(async (r) => {
      await gate;
      return fakeLuna(r);
    });
    for (let n = 0; n < 3; n++) f.turn("a", `part ${n}`, "x".repeat(14_000));
    const started = Date.now();
    const turn = f.ask("a", f.say("a", "go on"), "go on");
    setTimeout(release, 300);
    expect(fresh(await turn).session).toBe("fresh");
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  });
});

describe("T145 switching (D452, D458, D460)", () => {
  it("enforces UniiChat only on providers that support it; other providers in an OptChat scope keep memory tools and proceed without refusal", async () => {
    const f = fixture();
    await f.attach(
      "initiatives",
      "prj_1",
      f.thread("a", { providerId: "claude-code" }),
      f.thread("c", { providerId: "codex", title: "Codex talk" }),
      f.thread("g", { providerId: "acp-antigravity", title: "Antigravity coord" }),
      f.thread("u", { providerId: "acp-cursor", title: "Cursor coord" }),
    );
    expect((await f.memory.status("initiatives:prj_1")).problems).toEqual([]);
    expect(await f.harness.behavior.callRpc("status", { threadId: "a" })).toMatchObject({ mode: "regular", compactTokens: 300_000 });
    expect(await f.harness.behavior.callRpc("status", { threadId: "u" })).toMatchObject({ mode: "optchat", compactTokens: 0 });
    // The attach RPC grants tools without configure-time origin metadata.
    expect(await toolNames(f, "a", { providerId: "claude-code" })).toEqual(["memory_read", "memory_zoom"]);
    expect(await toolNames(f, "g", { providerId: "acp-antigravity" })).toEqual(["memory_read", "memory_zoom"]);
    expect(await toolNames(f, "u", { providerId: "acp-cursor" })).toEqual([TURN_CONTEXT_TOOL, "memory_read", "memory_zoom"]);
    expect(await toolNames(f, "c", { providerId: "codex" })).toEqual(["memory_read", "memory_zoom"]);
    expect(await f.dispatch("c", { providerId: "codex" })).toEqual({ action: "proceed" });
    expect(await f.dispatch("g", { providerId: "acp-antigravity" })).toEqual({ action: "proceed" });
    expect(await f.dispatch("c", { attempt: "join-turn" })).toEqual({ action: "proceed" });
    expect(await f.dispatch("a")).toEqual({ action: "proceed" });
    // A Regular memory takes a Codex thread.
    await f.attach("chat-memory", "t", f.thread("x", { providerId: "codex" }));
    expect(await f.dispatch("x", { providerId: "codex" })).toEqual({ action: "proceed" });
    expect((await f.memory.status("chat-memory:t")).problems).toEqual([]);
  });

  it("turns memory on for any thread as its own scope, off again, and on again from where it left", async () => {
    const f = fixture();
    f.thread("plain");
    expect(await f.harness.behavior.callRpc("status", { threadId: "plain" })).toBeNull();
    const on = (await f.configure("plain", {})) as MemoryStatus;
    expect(on).toMatchObject({ scope: { id: "chat-memory:plain", owner: "chat-memory" }, mode: "regular" });
    f.turn("plain", "one");
    await f.idle("plain");
    expect(await toolNames(f, "plain")).toEqual(["memory_read", "memory_zoom"]);
    expect(await f.configure("plain", { enabled: false })).toBeNull();
    expect(await toolNames(f, "plain")).toEqual([]);
    // Off: its turns are not logged; on again, the turns made meanwhile are copied once.
    f.turn("plain", "two");
    await f.idle("plain");
    expect(f.log("chat-memory:plain")).toEqual(["user: one", "agent: re: one"]);
    await f.configure("plain", {});
    await f.memory.settled();
    expect(f.log("chat-memory:plain")).toEqual(["user: one", "agent: re: one", "user: two", "agent: re: two"]);
    // An owner's scope is not the user's to leave.
    await f.attach("initiatives", "prj_1", f.thread("coord"));
    await expect(f.configure("coord", { enabled: false })).rejects.toThrow(/belongs to the initiatives plugin/);
  });
});

describe("T145 compaction", () => {
  it("compacts a Regular memory past its limit, once per snapshot; never in OptChat", async () => {
    const f = fixture();
    await f.attach("chat-memory", "t", f.thread("a"));
    const scope = () => f.store.scope("chat-memory:t")!;
    expect(f.memory.compactLimit(scope())).toBe(300_000);
    await f.configure("a", { compactTokens: 90_000 });
    expect(f.memory.compactLimit(scope())).toBe(90_000);
    f.usage("a", 80_000);
    await f.idle("a");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.compacts).toEqual([]);
    f.usage("a", 95_000);
    await f.idle("a");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.compacts).toEqual(["a"]);
    await f.idle("a");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.compacts).toEqual(["a"]);
    expect(f.memory.compactLimit({ mode: "optchat", compactTokens: 90_000 })).toBe(0);
    expect(f.memory.compactLimit({ mode: "optchat", compactTokens: 90_000 }, "claude-code")).toBe(90_000);
    expect(f.memory.compactLimit({ mode: "optchat", compactTokens: 90_000 }, "acp-antigravity")).toBe(90_000);
    expect(f.memory.compactLimit({ mode: "optchat", compactTokens: null }, "codex")).toBe(300_000);
  });

  it("compacts an oversized Antigravity session in a UniiChat scope, not an OptChat ACP one", async () => {
    const f = fixture();
    await f.attach("initiatives", "prj_1", f.thread("coord"), f.thread("agy", { providerId: "acp-antigravity" }));
    for (const id of ["coord", "agy"]) {
      f.usage(id, 400_000);
      await f.idle(id);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.compacts).toEqual(["agy"]);
    const status = await f.memory.status("initiatives:prj_1");
    expect(status.threads.map((t) => [t.threadId, t.compactTokens])).toEqual([["coord", 0], ["agy", 300_000]]);
  });
});

describe("T145 reads", () => {
  it("reads the view and zooms with timestamps, under both tool names; a thread without memory is told so", async () => {
    const f = fixture();
    await f.attach("initiatives", "prj_1", f.thread("a"));
    f.turn("a", "first", "second");
    await f.idle("a");
    const read = JSON.parse((await f.harness.behavior.callAgentTool("memory_read", {}, { threadId: "a" })) as string);
    expect(read).toMatchObject({ messages: 2, view: expect.stringContaining("|") });
    const zoom = await f.harness.behavior.callAgentTool("memory_zoom", { id: 0, n: 2 }, { threadId: "a" });
    expect(typeof zoom === "string" ? zoom : zoom.content[0]!.type === "text" ? zoom.content[0]!.text : "").toMatch(/^2026-10-08 12:00Z 0\+1\|.+\n2026-10-08 12:00Z 1\+1\|.+$/);
    // The owner's aliases for sessions built before T145 (initiative_zoom, initiative_read {view:"memory"}).
    expect(await f.harness.behavior.callRpc("zoom", { threadId: "a", id: 1, n: 1 }, { experimental_caller: { kind: "plugin", pluginId: "initiatives" } })).toContain("second");
    expect(await f.harness.behavior.callRpc("read", { threadId: "a" }, { experimental_caller: { kind: "plugin", pluginId: "initiatives" } })).toEqual(read);
    await expect(f.harness.behavior.callAgentTool("memory_zoom", { id: 0, n: 1 }, { threadId: "elsewhere" })).rejects.toThrow(/has no chat memory/);
    expect((await f.harness.behavior.runCli(["zoom", "0", "1"], { threadId: "a" })).stdout).toContain("first");
  });
});

describe("OptChat admission with a failing history view", () => {
  it("refuses an OptChat ACP turn but lets an Antigravity one proceed", async () => {
    const f = fixture();
    f.memory.ceiling = 300;
    const scope = await f.attach("initiatives", "p", f.thread("cc"), f.thread("agy", { providerId: "acp-antigravity" }));
    f.memory.useSummarizer(async () => ({ ok: false, reason: "failed", error: "permanent failure" }));
    f.turn("cc", "first", "x".repeat(1000));
    f.memory.kick("cc");
    await f.memory.settled();
    expect((await f.memory.status(scope)).tree.requiredFailure).toContain("permanent failure");
    expect(await f.dispatch("cc")).toMatchObject({ action: "reject", message: expect.stringContaining("permanent failure") });
    expect(await f.dispatch("agy", { providerId: "acp-antigravity" })).toEqual({ action: "proceed" });
  });
});

describe("OptChat on ACP providers", () => {
  it("supports every ACP agent but Antigravity, by its acp- id or its family in BB's provider list", () => {
    expect(supportsOptChat("claude-code")).toBe(false);
    expect(supportsOptChat("acp-cursor")).toBe(true);
    expect(supportsOptChat("acp-antigravity")).toBe(false);
    expect(supportsOptChat("acp-antigravity", new Set(["acp-antigravity"]))).toBe(false);
    expect(supportsOptChat("acp-cursor", new Set(["acp-antigravity", "acp-cursor"]))).toBe(true);
    expect(supportsOptChat("my-agent")).toBe(false);
    expect(supportsOptChat("my-agent", new Set(["my-agent"]))).toBe(true);
    expect(supportsOptChat("codex", new Set(["my-agent"]))).toBe(false);
    expect(supportsOptChat(null)).toBe(false);
  });

  it("gives a custom ACP agent registered under another id the hook once BB's provider list names it", async () => {
    const f = fixture();
    await f.attach("initiatives", "prj_1", f.thread("custom", { providerId: "my-agent" }), f.thread("talk", { providerId: "codex" }));
    expect(await toolNames(f, "custom", { providerId: "my-agent" })).toEqual(["memory_read", "memory_zoom"]);
    expect(await f.dispatch("custom", { providerId: "my-agent" })).toEqual({ action: "proceed" });

    f.providers.push({ id: "my-agent", family: "acp" }, { id: "codex", family: "codex" });
    const service = f.harness.behavior.runService("chat-memory-acp-providers");
    await vi.waitFor(async () => expect(await toolNames(f, "custom", { providerId: "my-agent" })).toEqual([TURN_CONTEXT_TOOL, "memory_read", "memory_zoom"]));
    expect(await toolNames(f, "talk", { providerId: "codex" })).toEqual(["memory_read", "memory_zoom"]);
    service.controller.abort();
    await service.done;
  });

  it("keeps Antigravity out of the hook even when BB's provider list names it as an ACP agent", async () => {
    const f = fixture();
    await f.attach("initiatives", "prj_1", f.thread("agy", { providerId: "acp-antigravity" }));
    f.providers.push({ id: "acp-antigravity", family: "acp" });
    const service = f.harness.behavior.runService("chat-memory-acp-providers");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await toolNames(f, "agy", { providerId: "acp-antigravity" })).toEqual(["memory_read", "memory_zoom"]);
    expect(await f.dispatch("agy", { providerId: "acp-antigravity" })).toEqual({ action: "proceed" });
    service.controller.abort();
    await service.done;
  });
});
