import test from "node:test";
import Database from "better-sqlite3";
import assert from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { LiveRuntime, liveRpcContract } from "./live-runtime.ts";
import { LIVE_RUNTIME_MIGRATIONS } from "./live-store.ts";
import { readVoiceThreadMetadata } from "./thread-metadata.ts";
import { hash, canonical } from "./operations.ts";
import { liveToolArgs, liveToolSchemas, LIVE_EFFECTS } from "./live-tools.ts";
import { defaultWorkerSettings, WORKER_PROFILE_KEY, readNamedWorkerSettings, NAMED_WORKER_PROFILE_KEY } from "./worker-profiles.ts";
import { WORKER_BASE_PROMPT } from "./worker-prompt.ts";
import plugin from "./server.ts";
import { legacyMigrations } from "./test-fixtures/legacy-migrations.ts";
import { voiceFeatureMigrations } from "./migration-order.ts";
import { CONVERSATION_HISTORY_MIGRATIONS, QUICK_ACTION_MIGRATIONS } from "./legacy-migrations.ts";
import { UI_COMMAND_MIGRATIONS } from "./legacy-migrations.ts";
import { UTTERANCE_EFFECT_MIGRATIONS, LIVE_ACTION_MIGRATIONS } from "./legacy-migrations.ts";
import { PROMPT_MIGRATIONS } from "./prompt-store.ts";
import { SEQUENCE_MIGRATIONS } from "./legacy-migrations.ts";
import { MESSAGE_SEND_MIGRATIONS } from "./legacy-migrations.ts";

type Any = any;
async function fixture() {
  let at = 10000, nonce = "call";
  const world = {
    threads: new Map<string, Any>([["build", makeThreadResponse({ id: "build", projectId: "app", title: "Build Fix", status: "active", updatedAt: 9000 })]]),
    outputs: new Map<string, string>(), events: new Map<string, Any[]>(), interactions: new Map<string, Any[]>(), queue: new Map<string, Any[]>(), executions: new Map<string, Any>(),
    list: null as null | ((args: Any) => Promise<Any[]>), interactionReads: 0, interactionLists: 0,
    sends: [] as Any[], spawns: [] as Any[], archives: [] as string[], resolutions: [] as Any[], answers: [] as Any[], stops: [] as string[], updates: [] as Any[], queueSends: [] as Any[], queueDeletes: [] as Any[], queueUpdates: [] as Any[], pluginCalls: [] as Any[], rounds: new Map<string, Any>(),
    send: null as null | ((args: Any) => Promise<Any>), spawn: null as null | ((args: Any) => Promise<Any>), get: null as null | ((args: Any) => Promise<Any>),
  };
  const sdk: Any = {
    system: { config: async () => ({ primaryHostId: "mac" }) },
    projects: { list: async () => [{ id: "proj_personal", name: "Personal", kind: "personal", sources: [] }, { id: "app", name: "BB Plugins", kind: "standard", sources: [{ hostId: "mac" }] }, { id: "docs", name: "docs-site", kind: "standard", sources: [{ hostId: "mac" }] }] },
    hosts: { list: async () => [{ id: "laptop", name: "Laptop", status: "connected" }, { id: "mac", name: "Desktop", status: "connected" }, { id: "away", name: "Away", status: "disconnected" }] },
    providers: {
      list: async () => [{ id: "codex", displayName: "Codex", available: true }, { id: "claude-code", displayName: "Claude Code", available: true }, { id: "cursor", displayName: "Cursor", available: false }],
      models: async ({ providerId }: Any) => providerId === "codex"
        ? { models: [{ id: "worker", model: "worker", displayName: "Worker", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] }, { id: "gpt-6-astra", model: "gpt-6-astra", displayName: "GPT-6 Astra", isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "xhigh" }] }], providers: [{ id: "codex", serviceTiers: [{ id: "fast" }] }], modelLoadError: null }
        : { models: [{ id: "claude-opus-5", model: "claude-opus-5", displayName: "Opus 5", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }], modelLoadError: null },
    },
    plugins: { callRpc: async (args: Any) => {
      world.pluginCalls.push(args);
      if (args.pluginId !== "questions") throw new Error(`Unknown plugin ${args.pluginId}`);
      if (args.method === "questions_round") { const r = world.rounds.get(args.input.roundId); return r ?? { round: null, answers: [], labels: {} }; }
      if (args.method === "questions_save_draft") { const r = world.rounds.get(args.input.threadId === "build" ? [...world.rounds.keys()][0] : ""); const a = r.answers.find((a: Any) => a.questionId === args.input.questionId); if (a.version !== args.input.expectedVersion) return { outcome: "conflict", state: a }; a.version += 1; a.draft = args.input.draft; return { outcome: "saved", state: a }; }
      if (args.method === "questions_submit") return { outcome: "submitted", submission: { id: "sub-1", state: "delivered" } };
      throw new Error(`Unknown method ${args.method}`);
    } },
    threads: {
      search: async () => ({}),
      defaultExecutionOptions: async ({ threadId }: Any) => world.executions.get(threadId) ?? { providerId: "codex", model: "worker", reasoningLevel: "medium", serviceTier: "default", permissionMode: "accept-edits" },
      get: async (args: Any) => { if (world.get) return world.get(args); const t = world.threads.get(args.threadId); if (!t) throw new Error("Missing thread"); return t; },
      output: async ({ threadId }: Any) => ({ output: world.outputs.get(threadId) ?? null }),
      list: async (args: Any) => world.list ? world.list(args) : [...world.threads.values()].filter(t => (!args.parentThreadId || t.parentThreadId === args.parentThreadId) && (args.hasParent !== false || !t.parentThreadId) && !!t.archivedAt === !!args.archived && (args.includeHidden || t.visibility !== "hidden")).slice(args.offset ?? 0, (args.offset ?? 0) + (args.limit ?? 100)),
      events: { list: async ({ threadId, afterSeq, order, limit, beforeSeq, types }: Any) => {
        // BB 0.43 rejects pages over 100 rows with HTTP 400.
        if (+(limit ?? 100) > 100) throw new Error("HTTP 400: Thread event limit cannot exceed 100");
        const events = (world.events.get(threadId) ?? []).filter(e => (!afterSeq || e.seq > +afterSeq) && (!beforeSeq || e.seq < +beforeSeq) && (!types || types.includes(e.type)));
        return (order === "desc" ? [...events].reverse() : events).slice(0, +(limit ?? 100));
      } },
      queuedMessages: {
        list: async ({ threadId }: Any) => world.queue.get(threadId) ?? [],
        send: async (args: Any) => { world.queueSends.push(args); world.queue.set(args.threadId, (world.queue.get(args.threadId) ?? []).filter((q: Any) => q.id !== args.queuedMessageId)); return { delivery: "sent" }; },
        delete: async (args: Any) => { world.queueDeletes.push(args); world.queue.set(args.threadId, (world.queue.get(args.threadId) ?? []).filter((q: Any) => q.id !== args.queuedMessageId)); return { ok: true }; },
        update: async (args: Any) => { world.queueUpdates.push(args); const q = (world.queue.get(args.threadId) ?? []).find((q: Any) => q.id === args.queuedMessageId); q.content = args.input; q.updatedAt = at; return q; },
      },
      send: async (args: Any) => { world.sends.push(args); if (world.send) return world.send(args); return { delivery: "sent", ok: true }; },
      spawn: async (args: Any) => {
        world.spawns.push(args); if (world.spawn) return world.spawn(args);
        const t = makeThreadResponse({ id: `worker-${world.spawns.length}`, title: args.title, projectId: args.projectId, visibility: args.visibility, status: "active", parentThreadId: null, updatedAt: at }); world.threads.set(t.id, t); return t;
      },
      stop: async ({ threadId }: Any) => { world.stops.push(threadId); return { ok: true }; },
      update: async (args: Any) => { world.updates.push(args); const t = world.threads.get(args.threadId); if (args.title !== undefined) t.title = args.title; return { ok: true }; },
      archive: async ({ threadId }: Any) => { world.archives.push(threadId); const t = world.threads.get(threadId); t.archivedAt = at; return { ok: true, archivedThreadIds: [threadId] }; },
      interactions: {
        list: async ({ threadId }: Any) => { world.interactionLists++; return (world.interactions.get(threadId) ?? []).filter(i => i.status === "pending"); },
        get: async ({ threadId, interactionId }: Any) => { world.interactionReads++; const i = world.interactions.get(threadId)?.find(i => i.id === interactionId); if (!i) throw new Error("Missing interaction"); return i; },
        resolve: async (args: Any) => { world.resolutions.push(args); const i = world.interactions.get(args.threadId)!.find(i => i.id === args.interactionId); i.status = "resolved"; return i; },
        respond: async (args: Any) => { world.answers.push(args); const i = world.interactions.get(args.threadId)!.find(i => i.id === args.interactionId); i.status = "resolved"; return i; },
      },
    },
  };
  const { bb, harness } = createFakePluginHost({ pluginId: "voice-mode", sdk });
  const db = bb.storage.database(); bb.storage.migrate(db, LIVE_RUNTIME_MIGRATIONS);
  db.exec("CREATE TABLE session_events (id INTEGER PRIMARY KEY, session_id TEXT, ts INTEGER, kind TEXT, payload TEXT); CREATE TABLE voice_conversation_calls (call_id TEXT PRIMARY KEY, conversation_id TEXT)");
  const makeRuntime = () => new LiveRuntime(bb, () => ({ nonce, conversationId: "conversation" }), () => at, 20);
  let runtime = makeRuntime();
  const start = () => runtime.callStartContext({ nonce, conversationId: "conversation", view: { threadId: "build", projectId: "app" } });
  await start();
  await runtime.watches.serial("recovery", async () => {});
  const input = (tool: Any, args: Any, overrides: Any = {}) => ({ nonce, conversationId: "conversation", utterance: { id: "u1", version: 1, text: "Please check the build", startedAt: at - 100 }, responseOrigin: "user", tool, args, occurrence: 0, ...overrides });
  const run = (tool: Any, args: Any, overrides: Any = {}): Promise<Any> => runtime.runTool(input(tool, args, overrides));
  const idle = async (threadId = "build", text = "Done", queued = 0) => {
    at += 10; const thread = world.threads.get(threadId); thread.status = "idle"; thread.updatedAt = at; thread.queuedMessageCount = queued; world.outputs.set(threadId, text);
    const events = world.events.get(threadId) ?? []; events.push({ id: `e${events.length + 1}`, threadId, scope: { kind: "thread" }, seq: events.length + 1, type: "turn/completed", createdAt: at, data: { status: "completed", providerThreadId: null } }); world.events.set(threadId, events);
    await runtime.watches.event("thread.idle", { thread, lastAssistantText: text });
  };
  const watch = () => runtime.watches.watch("conversation", "build");
  const drain = (responseId = "r1") => { at += 10; runtime.reportDrain({ nonce, responseId, at }); };
  const approval = (id = "approval") => {
    const i = { id, threadId: "build", createdAt: at, status: "pending", payload: { kind: "approval", reason: "Check build output", subject: { kind: "command", command: "npm test", cwd: "/repo" }, availableDecisions: ["allow_once", "allow_for_session", "deny"] } };
    world.interactions.set("build", [i]); return i;
  };
  const later = (id = "u2") => { at += 10; return { utterance: { id, version: 1, text: "Yes, once", startedAt: at } }; };
  return { bb, harness, db, world, input, run, idle, watch, drain, approval, later, start,
    get runtime() { return runtime; }, tick: (ms = 10) => at += ms, now: () => at,
    switch: async () => { nonce = "new-call"; await start(); },
    // Let call-start's background recovery finish before tests mutate the SDK world.
    restart: async () => { runtime = makeRuntime(); await runtime.initialize(); await start(); await runtime.watches.serial("recovery", async () => {}); },
    // A plugin reload while the call stays live: the process restarts, the client never fetches call-start context again.
    reload: async () => { runtime = makeRuntime(); await runtime.initialize(); },
    close: async () => { await runtime.watches.serial("recovery", async () => {}); await harness.lifecycle.dispose(); } };
}
const message = { thread_id: "build", body: "Check the build", mode: "normal" };
const worker = { profile: "investigate", title: "Build investigation", task: "Find the cause. Do not implement.", project_id: "app" };

test("worker spawn passes each configured profile permission mode to BB", async t => {
  const h = await fixture(); t.after(h.close);
  const settings = await readNamedWorkerSettings(h.bb);
  for (const mode of ["accept-edits", "auto", "full"] as const) {
    settings.profiles.find(p => p.name === "investigate")!.permissionMode = mode;
    await h.bb.storage.kv.set(NAMED_WORKER_PROFILE_KEY, settings);
    const receipt = await h.run("spawn_worker", { ...worker, title: `Investigation ${mode}` });
    assert.equal(receipt.status, "running");
    assert.equal(h.world.spawns.at(-1).permissionMode, mode);
  }
  assert.equal(h.world.spawns.length, 3);
});

test("fresh workers and visible threads defer to their destination project default", async t => {
  const h = await fixture(); t.after(h.close);
  await h.run("spawn_worker", worker);
  await h.run("create_thread", { project_id: "app", title: "Visible", body: "Check tests" });
  assert.equal("permissionMode" in h.world.spawns[0], false);
  assert.equal("permissionMode" in h.world.spawns[1], false);
});

test("callers can override the project default at creation time", async t => {
  const h = await fixture(); t.after(h.close);
  await h.run("create_thread", { project_id: "app", title: "Restricted", body: "Check tests", permission_mode: "accept-edits" });
  assert.equal(h.world.spawns[0].permissionMode, "accept-edits");
});

test("full per-launch overrides require explicit confirmation", async t => {
  assert.throws(() => liveToolArgs.create_thread.parse({ project_id: "app", title: "Full", body: "Check tests", permission_mode: "full" }), /explicit confirmation/);
  const h = await fixture(); t.after(h.close);
  await h.run("create_thread", { project_id: "app", title: "Full", body: "Check tests", permission_mode: "full", permission_confirmed: true });
  assert.equal(h.world.spawns[0].permissionMode, "full");
});

test("live tools expose all nineteen strict argument schemas", () => {
  const schemas = liveToolSchemas(); assert.equal(schemas.length, 19); assert.equal(new Set(schemas.map(s => s.name)).size, 19);
  for (const s of schemas) assert.equal(s.parameters.additionalProperties, false);
  assert.equal(canonical({ z: 2, a: { b: 1 } }), '{"a":{"b":1},"z":2}');
  assert.equal(hash({ a: 1, b: 2 }), hash({ b: 2, a: 1 }));
});

test("receipts for background work carry the follow-up contract", async t => {
  const h = await fixture(); t.after(h.close);
  const sent = await h.run("message_thread", message);
  assert.equal(sent.delivered, true); assert.equal(sent.updates, "automatic");
  const stopped = await h.run("stop_thread", { thread_id: "build" }); assert.equal(stopped.updates, "automatic");
  const spawned = await h.run("spawn_worker", worker); assert.equal(spawned.updates, "automatic");
  const created = await h.run("create_thread", { project_id: "app", title: "Visible", body: "Check tests" }); assert.equal(created.updates, "automatic");
  const receipts = await h.run("read_threads", { thread_ids: ["build"], what: "receipts" });
  assert.ok(receipts.threads[0].receipts.every((r: Any) => r.updates === "automatic"));
});

test("ledger retries, reconnects, and device switches never send twice", async t => {
  const h = await fixture(); t.after(h.close);
  const first = await h.run("message_thread", message);
  assert.equal(first.status, "running"); assert.deepEqual(await h.run("message_thread", { mode: "normal", body: message.body, thread_id: "build" }), first);
  await h.switch(); assert.deepEqual(await h.run("message_thread", message), first);
  await h.restart(); assert.deepEqual(await h.run("message_thread", message), first); assert.equal(h.world.sends.length, 1);
});

test("ledger is stored before the first SDK lookup and shares utterance text once", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.get = async ({ threadId }) => { assert.ok(h.db.prepare("SELECT 1 FROM voice_operations").get()); return h.world.threads.get(threadId); };
  await h.run("message_thread", message);
  await h.run("stop_thread", { thread_id: "build" });
  const rows = h.db.prepare("SELECT utterance_text FROM voice_operations").all() as Any[];
  assert.equal(rows.filter(r => r.utterance_text !== null).length, 1);
  assert.equal(h.world.sends[0].input[0].text, "Check the build\nSpoken request: Please check the build");
  assert.equal(h.world.sends[0].mode, "queue-if-active");
  const bad = await h.run("message_thread", message, { utterance: { id: "u1", version: 1, text: "changed", startedAt: h.now() } });
  assert.match(bad.error, /text changed/);
});

test("new utterance, version, and occurrence each permit an intentional repeat", async t => {
  const h = await fixture(); t.after(h.close);
  await h.run("message_thread", message); await h.run("message_thread", message, { occurrence: 1 });
  await h.run("message_thread", message, { utterance: { id: "u1", version: 2, text: "Again", startedAt: h.now() } });
  await h.run("message_thread", message, h.later()); assert.equal(h.world.sends.length, 4);
});

test("background effects and navigation are refused before any SDK effect", async t => {
  const h = await fixture(); t.after(h.close);
  for (const tool of LIVE_EFFECTS) {
    const args: Any = { message_thread: message, spawn_worker: worker, create_thread: { project_id: "app", title: "Work", body: "Do it" }, prepare_draft: { thread_id: "build", text: "Draft", mode: "append" }, control_ui: { action: "show_voice" }, stop_thread: { thread_id: "build" }, queued_messages: { op: "delete", thread_id: "build", queued_message_id: "q1" }, rename_thread: { thread_id: "build", title: "Renamed" }, update_thread: { thread_id: "build", title: "Renamed" }, archive_threads: { preview_id: "fake" }, answer_interaction: { thread_id: "build", interaction_id: "fake", decision: "deny" } };
    assert.match((await h.run(tool, args[tool], { responseOrigin: "background", utterance: null })).error, /Not authorized: background updates cannot act/);
  }
  assert.equal((h.db.prepare("SELECT count(*) n FROM voice_operations").get() as {n:number}).n, 0);
});

test("unknown target IDs and replaced nonces fail, returned IDs permit effects", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.threads.set("other", makeThreadResponse({ id: "other", title: "Other", projectId: "app" }));
  assert.match((await h.run("message_thread", { ...message, thread_id: "other" })).error, /unknown target ID/);
  await h.run("find_targets", { query: "Other" });
  assert.equal((await h.run("message_thread", { ...message, thread_id: "other" })).status, "running");
  assert.match((await h.run("message_thread", message, { nonce: "old" })).error, /stopped or replaced/);
  assert.match((await h.run("message_thread", message, { conversationId: "other-conversation" })).error, /conversation does not own/);
  await assert.rejects(h.runtime.nextUpdateBatch({ nonce: "old" }), /Not authorized/);
});

test("unsubscribe then send stays muted; explicit subscribe re-enables", async t => {
  const h = await fixture(); t.after(h.close); await h.watch(); await h.idle();
  await h.run("subscriptions", { op: "unsubscribe", thread_id: "build" });
  assert.equal(h.runtime.store.inbox("conversation").length, 0);
  const sent = await h.run("message_thread", message); assert.equal(sent.updatesMuted, true); assert.equal(sent.updates, "muted");
  await h.idle("build", "Second result"); assert.equal(h.runtime.store.inbox("conversation").length, 0);
  await h.run("subscriptions", { op: "subscribe", thread_id: "build" });
  assert.equal(h.runtime.store.watches("conversation")[0].state, "active"); assert.equal(h.runtime.store.inbox("conversation").length, 1);
});

test("spawn reserves task and watch before SDK, hidden root finishes once before return", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.spawn = async args => {
    assert.equal(h.runtime.store.tasks()[0].status, "spawning"); assert.match(h.runtime.store.watches()[0].thread_id, /^spawn:/);
    const thread = makeThreadResponse({ id: "fast", title: args.title, projectId: args.projectId, visibility: "hidden", parentThreadId: null, status: "idle", updatedAt: h.tick() });
    h.world.threads.set(thread.id, thread); h.world.outputs.set(thread.id, "Done");
    await h.runtime.watches.event("thread.idle", { thread, lastAssistantText: "Done" }); return thread;
  };
  const result = await h.run("spawn_worker", worker); assert.equal(result.status, "running"); assert.equal(result.launchAccepted, true);
  const spawned = h.world.spawns[0]; assert.equal(spawned.visibility, "hidden"); assert.equal(spawned.parentThreadId, undefined);
  assert.match(spawned.prompt, /Spoken request: Please check the build$/); assert.ok(spawned.prompt.startsWith(WORKER_BASE_PROMPT));
  assert.equal(h.runtime.store.tasks()[0].status, "turn_ended"); assert.equal(h.runtime.store.inbox("conversation").length, 1);
  await h.runtime.watches.event("thread.idle", { thread: h.world.threads.get("fast"), lastAssistantText: "Done" });
  assert.equal(h.runtime.store.inbox("conversation").length, 1);
  assert.deepEqual(await h.run("spawn_worker", worker), result); assert.equal(h.world.spawns.length, 1);
});

test("visible create uses body as prompt and is idempotent across device switch", async t => {
  const h = await fixture(); t.after(h.close); const args = { project_id: "app", title: "Visible", body: "Check tests" };
  const result = await h.run("create_thread", args); assert.equal(result.visibility, "visible"); assert.equal(h.world.spawns[0].prompt, "Check tests");
  await h.switch(); assert.deepEqual(await h.run("create_thread", args), result); assert.equal(h.world.spawns.length, 1);
});

test("worker quota reserves concurrent spawns and keeps unknown launches in the cap", async t => {
  const h = await fixture(); t.after(h.close); const settings = defaultWorkerSettings(); settings.maxActiveWorkers = 1; await h.bb.storage.kv.set(WORKER_PROFILE_KEY, settings);
  const results = await Promise.all([h.run("spawn_worker", worker), h.run("spawn_worker", { ...worker, title: "Second" }, { occurrence: 1 })]);
  assert.equal(h.world.spawns.length, 1); assert.equal(results.filter(r => r.status === "failed").length, 1);
  assert.match(results.find(r => r.error)!.error, /limit of 1/);
});

test("restart catches missed worker completion and never respawns an uncertain launch", async t => {
  const h = await fixture(); t.after(h.close); await h.run("spawn_worker", worker);
  const thread = h.world.threads.get("worker-1"); thread.status = "idle"; thread.updatedAt = h.tick(); h.world.outputs.set(thread.id, "Finished while offline");
  h.world.events.set(thread.id, [{ id: "missed", seq: 1, threadId: thread.id, type: "turn/completed", createdAt: h.now(), data: { status: "completed" } }]);
  h.runtime.watches.reserveTask("uncertain", "conversation", "worker", "Lost spawn", "investigate");
  await h.restart(); assert.equal(h.runtime.store.tasks().find(t => t.op_id === "uncertain")!.status, "unknown");
  assert.equal(h.runtime.store.inbox("conversation").length, 1); assert.equal(h.world.spawns.length, 1);
  await h.restart(); assert.equal(h.runtime.store.inbox("conversation").length, 1);
});

test("queued correlation distinguishes turns before and after dispatch", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.send = async () => ({ delivery: "queued", queuedMessage: { id: "q1" } });
  const sent = await h.run("message_thread", message); assert.equal(sent.queuedMessageId, "q1");
  await h.idle("build", "Old turn", 1);
  assert.match(h.runtime.store.inbox("conversation")[0].detail, /while your message was still queued/);
  assert.equal(h.runtime.store.tasks().length, 0);
  h.tick(); await h.runtime.watches.event("message.dispatched", { entry: { id: "q1", threadId: "build" } as Any });
  assert.equal(h.runtime.operations.get(sent.operationId)!.status, "running");
  await h.idle("build", "Your answer");
  assert.match(h.runtime.store.inbox("conversation").at(-1)!.detail, /turn that included your message/);
  assert.equal(h.runtime.operations.get(sent.operationId)!.status, "succeeded");
});

test("steer uses steer-if-active and reports only that it joined the turn", async t => {
  const h = await fixture(); t.after(h.close); await h.run("message_thread", { ...message, mode: "steer" });
  assert.equal(h.world.sends[0].mode, "steer-if-active"); await h.idle(); assert.match(h.runtime.store.inbox("conversation")[0].detail, /turn your steer joined/);
});

test("SDK failure is failed; timeout stays unknown until matching queued body is found", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.send = async () => { throw new Error("Unavailable"); }; assert.equal((await h.run("message_thread", message)).status, "failed");
  h.world.send = async () => new Promise(() => {}); const unknown = await h.run("message_thread", message, h.later()); assert.equal(unknown.status, "unknown");
  h.world.queue.set("build", [{ id: "accepted-late", content: [{ type: "text", text: "Check the build\nSpoken request: Yes, once" }], createdAt: h.now() }]);
  await h.runtime.watches.reconcileUnknown(); assert.equal(h.runtime.operations.get(unknown.operationId)!.status, "queued");
  assert.equal(h.world.sends.length, 2);
});

test("unknown send reconciles native user events but not assistant quoted bodies", async t => {
  const h = await fixture(); t.after(h.close); h.world.send = async () => { throw new Error("ETIMEDOUT"); };
  const unknown = await h.run("message_thread", message), body = "Check the build\nSpoken request: Please check the build";
  h.world.events.set("build", [{ seq: 1, type: "item/completed", createdAt: h.tick(), data: { item: { type: "agentMessage", content: [{ type: "text", text: body }] } } }]);
  await h.runtime.watches.reconcileUnknown(); assert.equal(h.runtime.operations.get(unknown.operationId)!.status, "unknown");
  h.world.events.get("build")!.push({ seq: 2, type: "item/started", createdAt: h.tick(), data: { item: { type: "userMessage", content: [{ type: "text", text: body }] } } });
  await h.runtime.watches.reconcileUnknown(); assert.equal(h.runtime.operations.get(unknown.operationId)!.status, "running");
});

test("scheduled delivery arguments fail instead of silently queueing", async t => {
  const h = await fixture(); t.after(h.close); const r = await h.run("message_thread", { ...message, send_at: "tomorrow" }); assert.match(r.error, /Sending later is not supported/); assert.equal(h.world.sends.length, 0);
});

test("interrupted offers requeue once, show offered_before, and no-audio is not heard", async t => {
  const h = await fixture(); t.after(h.close); await h.watch(); await h.idle();
  const batch = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any; assert.equal(batch.items[0].offered_before, false);
  assert.equal(await h.runtime.nextUpdateBatch({ nonce: "call" }), null);
  assert.deepEqual(h.runtime.closeOffer({ nonce: "call", offerId: batch.offerId, outcome: "delivered", responseId: "no-audio" }), { closed: true });
  assert.equal(h.runtime.watches.offer(batch.offerId)!.outcome, "not_delivered");
  assert.deepEqual(h.runtime.closeOffer({ nonce: "call", offerId: batch.offerId, outcome: "not_delivered" }), { closed: false });
  assert.equal(h.runtime.store.inbox("conversation")[0].offer_count, 1);
  const retry = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any; assert.equal(retry.items[0].offered_before, true);
  h.drain(); h.runtime.closeOffer({ nonce: "call", offerId: retry.offerId, outcome: "delivered", responseId: "r1" });
  assert.equal(h.runtime.store.inbox("conversation")[0].status, "spoken"); assert.equal(await h.runtime.nextUpdateBatch({ nonce: "call" }), null);
});

test("defer waits for the next exchange, dismiss waits for an event or explicit ask", async t => {
  const h = await fixture(); t.after(h.close); await h.run("message_thread", message); await h.idle();
  h.runtime.finishUserExchange({ nonce: "call", utteranceId: "u1" });
  const batch = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any; h.runtime.closeOffer({ nonce: "call", offerId: batch.offerId, outcome: "deferred" });
  assert.equal(await h.runtime.nextUpdateBatch({ nonce: "call" }), null);
  h.runtime.finishUserExchange({ nonce: "call", utteranceId: "u1" }); assert.equal(await h.runtime.nextUpdateBatch({ nonce: "call" }), null);
  h.runtime.finishUserExchange({ nonce: "call", utteranceId: "u2" }); const retry = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any; assert.ok(retry);
  h.runtime.closeOffer({ nonce: "call", offerId: retry.offerId, outcome: "dismissed" });
  h.runtime.finishUserExchange({ nonce: "call", utteranceId: "u3" }); assert.equal(await h.runtime.nextUpdateBatch({ nonce: "call" }), null);
  await h.run("read_threads", { thread_ids: ["build"], what: "updates" }); assert.ok(await h.runtime.nextUpdateBatch({ nonce: "call" }));
});

test("critical items survive dismiss and are reoffered at resume, not on quiet ticks", async t => {
  const h = await fixture(); t.after(h.close); await h.watch(); const interaction = h.approval();
  await h.runtime.watches.event("interaction.pending", { thread: h.world.threads.get("build"), interaction: interaction as Any });
  const batch = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any; h.runtime.closeOffer({ nonce: "call", offerId: batch.offerId, outcome: "dismissed" });
  assert.equal(h.runtime.store.inbox("conversation")[0].status, "offered"); assert.equal(await h.runtime.nextUpdateBatch({ nonce: "call" }), null);
  h.runtime.finishUserExchange({ nonce: "call", utteranceId: "next" }); assert.equal(await h.runtime.nextUpdateBatch({ nonce: "call" }), null);
  await h.switch(); assert.ok(await h.runtime.nextUpdateBatch({ nonce: "new-call" }));
});

test("offers group child results by root without merging critical items away", async t => {
  const h = await fixture(); t.after(h.close); await h.watch();
  for (const id of ["child1", "child2"]) { h.world.threads.set(id, makeThreadResponse({ id, title: id, projectId: "app", parentThreadId: "build", status: "active" })); await h.idle(id, `Result ${id}`); }
  const batch = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any; assert.equal(batch.items.length, 1); assert.equal(batch.items[0].children.length, 1); assert.equal(batch.items[0].root_thread_id, "build");
  h.runtime.closeOffer({ nonce: "call", offerId: batch.offerId, outcome: "dismissed" });
  await h.runtime.watches.event("thread.failed", { thread: { ...h.world.threads.get("child1"), status: "error", updatedAt: h.tick() }, error: "Failure" });
  const failure = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any; assert.equal(failure.items[0].kind, "failed");
});

test("archive rejects an earlier yes, changed scope, and second use; later drained yes succeeds", async t => {
  const h = await fixture(); t.after(h.close);
  const preview = await h.run("prepare_archive", { thread_ids: ["build"] });
  assert.match((await h.run("archive_threads", { preview_id: preview.previewId }, h.later())).error, /not been spoken/);
  h.drain();
  assert.match((await h.run("archive_threads", { preview_id: preview.previewId }, { utterance: { id: "early", version: 1, text: "Yes", startedAt: 1 } })).error, /after the spoken/);
  h.world.threads.get("build").queuedMessageCount = 1;
  assert.match((await h.run("archive_threads", { preview_id: preview.previewId }, h.later("changed"))).error, /scope changed/);
  const next = await h.run("prepare_archive", { thread_ids: ["build"] }, h.later("preview2")); h.drain("r2");
  const yes = h.later("yes"); assert.equal((await h.run("archive_threads", { preview_id: next.previewId }, yes)).status, "succeeded");
  assert.match((await h.run("archive_threads", { preview_id: next.previewId }, h.later("again"))).error, /already used/); assert.equal(h.world.archives.length, 1);
});

test("archive preview includes hidden children and detects changed queued body", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.threads.set("child", makeThreadResponse({ id: "child", parentThreadId: "build", visibility: "hidden", status: "idle", title: "Child" }));
  h.world.queue.set("child", [{ id: "q", content: [{ type: "text", text: "Before" }] }]);
  const preview = await h.run("prepare_archive", { thread_ids: ["build"] }); assert.equal(preview.threads.length, 2); h.drain();
  h.world.queue.get("child")![0].content[0].text = "After";
  assert.match((await h.run("archive_threads", { preview_id: preview.previewId }, h.later())).error, /scope changed/);
});

test("approval requires spoken subject, later utterance, pending status, and user origin", async t => {
  const h = await fixture(); t.after(h.close); await h.watch(); const approval = h.approval();
  await h.runtime.watches.event("interaction.pending", { thread: h.world.threads.get("build"), interaction: approval as Any });
  const batch = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any; assert.match(batch.items[0].detail, /npm test/); assert.match(batch.items[0].detail, /Check build output/);
  const args = { thread_id: "build", interaction_id: approval.id, decision: "allow_once" };
  assert.match((await h.run("answer_interaction", args)).error, /not been spoken/); h.drain();
  assert.match((await h.run("answer_interaction", args, { utterance: { id: "early", version: 1, text: "Yes", startedAt: 1 } })).error, /after the spoken/);
  assert.match((await h.run("answer_interaction", args, { responseOrigin: "background", utterance: null })).error, /background/);
  assert.equal((await h.run("answer_interaction", args, h.later())).status, "succeeded");
  assert.deepEqual(h.world.resolutions[0].resolution, { decision: "allow_once", grantedPermissions: null });
  assert.match((await h.run("answer_interaction", args, h.later("again"))).error, /no longer pending/);
});

test("a provider question is read with its options and answered by spoken label through a user_answer resolution", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.interactions.set("build", [{ id: "question", threadId: "build", createdAt: h.now(), status: "pending", payload: { kind: "user_question", questions: [
    { id: "q1", prompt: "Where should the work go?", multiSelect: false, options: [{ value: "q1:option-1", label: "Merge main into this branch (Recommended)", description: "Conflict-free." }, { value: "q1:option-2", label: "Split across two branches" }, { value: "q1:option-3", label: "Wait for PR 15 to merge" }] } ] } }]);
  const read = await h.run("read_threads", { thread_ids: ["build"], what: "status" });
  const spec = read.threads[0].pendingInteractions[0];
  assert.equal(spec.kind, "question"); assert.equal(spec.questions[0].prompt, "Where should the work go?"); assert.deepEqual(spec.questions[0].options.map((o: Any) => o.label), ["Merge main into this branch (Recommended)", "Split across two branches", "Wait for PR 15 to merge"]);
  h.drain();
  const miss = await h.run("answer_interaction", { thread_id: "build", interaction_id: "question", answers: [{ choices: ["rebase"] }] }, h.later());
  assert.match(miss.error, /No option of "Where should the work go\?" matches "rebase"\. Options: Merge main/); assert.equal(h.world.resolutions.length, 0, "nothing was sent for a mishearing");
  const done = await h.run("answer_interaction", { thread_id: "build", interaction_id: "question", answers: [{ choices: ["merge main"] }] }, h.later("u3"));
  assert.equal(done.status, "succeeded", done.error); assert.deepEqual(done.answered, [{ question: "Where should the work go?", choices: ["Merge main into this branch (Recommended)"] }]);
  assert.deepEqual(h.world.resolutions.at(-1).resolution, { kind: "user_answer", answers: { q1: { selected: ["q1:option-1"] } } });
  assert.equal(h.world.answers.length, 0, "respond is never used for a provider question");
});

test("a Questions-plugin round is read through the plugin and answered with drafts then one submit", async t => {
  const h = await fixture(); t.after(h.close);
  const round = { id: "round-1", threadId: "build", number: 1, intro: null, questions: [
    { id: "color", title: "Which color?", optional: false, help: null, select: "single", options: [{ id: "red", label: "Red" }, { id: "blue", label: "Blue" }] },
    { id: "why", title: "Why?", optional: true, help: null, select: null, options: [] } ] };
  h.world.rounds.set("round-1", { round, answers: [{ questionId: "color", version: 2, submitted: null }, { questionId: "why", version: 0, submitted: null }], labels: {} });
  h.world.interactions.set("build", [{ id: "pint_round", threadId: "build", createdAt: h.now(), status: "pending", origin: { kind: "plugin", pluginId: "questions", rendererId: "round" }, payload: { kind: "plugin", title: "Round 1 — 2 questions", data: { roundId: "round-1" } } }]);
  const read = await h.run("read_threads", { thread_ids: ["build"], what: "status" });
  const spec = read.threads[0].pendingInteractions[0];
  assert.equal(spec.kind, "round"); assert.deepEqual(spec.questions.map((q: Any) => [q.id, q.select, q.optional]), [["color", "single", false], ["why", null, true]]);
  h.drain();
  const partial = await h.run("answer_interaction", { thread_id: "build", interaction_id: "pint_round", answers: [{ question: "why", text: "because" }] }, h.later());
  assert.match(partial.error, /Still unanswered: "Which color\?"/);
  const done = await h.run("answer_interaction", { thread_id: "build", interaction_id: "pint_round", answers: [{ question: "color", choices: ["the second one"] }, { question: "why", text: "because" }] }, h.later("u3"));
  assert.equal(done.status, "succeeded", done.error); assert.equal(done.kind, "round"); assert.equal(done.submissionId, "sub-1");
  assert.deepEqual(h.world.pluginCalls.slice(-4).map((c: Any) => c.method), ["questions_round", "questions_save_draft", "questions_save_draft", "questions_submit"], "drafts then one submit");
  const drafts = h.world.pluginCalls.filter((c: Any) => c.method === "questions_save_draft").map((c: Any) => [c.input.questionId, c.input.draft.selected, c.input.draft.text, c.input.expectedVersion]);
  assert.deepEqual(drafts, [["color", ["blue"], "", 2], ["why", [], "because", 0]]);
  assert.deepEqual(h.world.pluginCalls.at(-1).input.items, [{ questionId: "color", expectedVersion: 3 }, { questionId: "why", expectedVersion: 1 }]);
});

test("a prompt from another plugin is surfaced as unanswerable by voice", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.interactions.set("build", [{ id: "pint_other", threadId: "build", createdAt: h.now(), status: "pending", origin: { kind: "plugin", pluginId: "plans", rendererId: "review" }, payload: { kind: "plugin", title: "Review plan", data: {} } }]);
  const read = await h.run("read_threads", { thread_ids: ["build"], what: "status" });
  assert.match(read.threads[0].pendingInteractions[0].unanswerable, /belongs to the plans plugin/);
  h.drain();
  const attempt = await h.run("answer_interaction", { thread_id: "build", interaction_id: "pint_other", answers: [{ text: "ok" }] }, h.later());
  assert.match(attempt.error, /belongs to the plans plugin/);
});

test("draft begin and finish are idempotent; restart and device switch cannot apply again", async t => {
  const h = await fixture(); t.after(h.close); const args = { thread_id: "build", text: "Draft", mode: "append" };
  const begun = await h.runtime.beginClientEffect(h.input("prepare_draft", args)) as Any; assert.equal(begun.execute, true);
  assert.equal((await h.runtime.beginClientEffect(h.input("prepare_draft", args)) as Any).execute, false);
  const result = h.runtime.finishClientEffect({ nonce: "call", operationId: begun.operationId, status: "succeeded", result: { applied: true } });
  assert.deepEqual((await h.runtime.beginClientEffect(h.input("prepare_draft", args)) as Any).receipt, result);
  await h.switch(); assert.equal((await h.runtime.beginClientEffect(h.input("prepare_draft", args)) as Any).execute, false);
  const pending = await h.runtime.beginClientEffect(h.input("control_ui", { action: "show_voice" })) as Any;
  await h.restart(); assert.equal(h.runtime.operations.get(pending.operationId)!.status, "unknown");
});

test("read output keeps the tail and reads tasks with disabled watches", async t => {
  const h = await fixture(); t.after(h.close); await h.run("spawn_worker", worker);
  await h.run("subscriptions", { op: "unsubscribe", thread_id: "worker-1" });
  h.world.outputs.set("worker-1", "x".repeat(6500) + "The conclusion");
  const read = await h.run("read_threads", { thread_ids: ["worker-1"], what: "output" }); assert.equal(read.threads[0].output.truncated, true); assert.ok(read.threads[0].output.text.endsWith("The conclusion"));
  const targets = await h.run("find_targets", { query: "investigation" }); assert.equal(targets.threads[0].id, "worker-1");
});

test("call start returns bounded history and does not overwrite old worker settings", async t => {
  const h = await fixture(); t.after(h.close); const old = defaultWorkerSettings(); old.profiles.review.model = "custom"; await h.bb.storage.kv.set(WORKER_PROFILE_KEY, old);
  const next = await readNamedWorkerSettings(h.bb); assert.equal(next.profiles.find(p => p.name === "review")!.model, "custom"); assert.equal(next.defaultProfile, "implement");
  assert.deepEqual(await h.bb.storage.kv.get(WORKER_PROFILE_KEY), old); assert.equal(await h.bb.storage.kv.get(NAMED_WORKER_PROFILE_KEY), undefined);
  for (let i = 0; i < 15; i++) h.db.prepare("INSERT INTO session_events(session_id,ts,kind,payload) VALUES ('conversation',?,'user',?)").run(i, JSON.stringify({ text: "x".repeat(500) }));
  const context = await h.start() as Any;
  assert.equal(context.recentTurns.length, 15);
  assert.equal(context.recentTurns.reduce((n: number, r: Any) => n + r.text.length, 0), 7500);
  assert.equal(context.truncated, false);
});


test("append-only migration upgrades a database copy with old tables and a running worker", async t => {
  const { bb, harness } = createFakePluginHost({ pluginId: "voice-mode" }); t.after(() => harness.lifecycle.dispose());
  const source = bb.storage.database();
  const common = [...legacyMigrations,
    `CREATE TABLE IF NOT EXISTS voice_call_control (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      sequence INTEGER NOT NULL,
      nonce TEXT
    )`,
    `INSERT OR IGNORE INTO voice_call_control (slot, sequence, nonce) VALUES (1, 0, NULL)`,
    `CREATE TABLE IF NOT EXISTS prompt_proposals (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      id TEXT NOT NULL,
      content TEXT NOT NULL,
      reason TEXT NOT NULL
    )`, ...CONVERSATION_HISTORY_MIGRATIONS, ...UI_COMMAND_MIGRATIONS, ...QUICK_ACTION_MIGRATIONS];
  const old = [...common, ...SEQUENCE_MIGRATIONS, ...MESSAGE_SEND_MIGRATIONS, ...LIVE_ACTION_MIGRATIONS, ...UTTERANCE_EFFECT_MIGRATIONS, ...PROMPT_MIGRATIONS];
  bb.storage.migrate(source, old);
  source.prepare("INSERT INTO session_events(session_id, ts, kind, payload) VALUES ('old-call', 1, 'user', ?)").run(JSON.stringify({text:"Keep this"}));
  source.prepare("INSERT INTO prompt_versions(ts,source,content) VALUES (1,'user','Keep this prompt')").run();
  source.prepare("INSERT INTO voice_workers(request_id,step,conversation_id,thread_id,project_id,host_id,role,model,title,status,created_at,updated_at) VALUES ('old-request',0,'old','old-worker','app','mac','review','saved-model','Running worker','running',1,1)").run();
  const copy = new Database(source.serialize()); t.after(() => copy.close());
  const tables = (source.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as {name:string}[]).map(r=>r.name);
  const before = new Map(tables.map(name=>[name,source.prepare(`SELECT * FROM "${name}"`).all()]));
  bb.storage.migrate(copy, [...common, ...voiceFeatureMigrations(copy, common.length)]);
  for (const name of tables.filter(n=>n!=="_bb_migrations")) assert.deepEqual(copy.prepare(`SELECT * FROM "${name}"`).all(),before.get(name),name);
  assert.deepEqual(copy.prepare("SELECT * FROM _bb_migrations WHERE id < ? ORDER BY id").all(old.length),before.get("_bb_migrations"));
  for (const name of ["voice_operations","voice_watches","voice_tasks","voice_inbox","voice_offers"]) assert.ok(copy.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  bb.storage.migrate(copy, old);
  assert.equal((copy.prepare("SELECT status FROM voice_workers").get() as Any).status,"running");
  assert.equal(source.prepare("SELECT 1 FROM sqlite_master WHERE name='voice_operations'").get(),undefined,"source copy was not changed");
});

test("server registers live RPCs alongside legacy handlers", async t => {
  const { bb, harness } = createFakePluginHost({pluginId:"voice-mode",sdk:{threads:{list:async()=>[]}} as Any}); t.after(()=>harness.lifecycle.dispose());
  await plugin(bb);
  const db=bb.storage.database(); db.prepare("UPDATE voice_call_control SET nonce='new' WHERE slot=1").run();
  db.prepare("INSERT INTO voice_conversation_calls(call_id,conversation_id) VALUES ('new','conversation')").run();
  const context = await harness.behavior.callRpc("callStartContext",{nonce:"new",conversationId:"conversation"}) as Any;
  assert.equal(context.type,"call_start_context");
  assert.deepEqual((await harness.behavior.callRpc("listLiveTasks",{nonce:"new",conversationId:"conversation"}) as Any).items,[]);
  const invalid=await harness.behavior.callRpc("runTool",{nonce:"old",conversationId:"conversation",utterance:null,responseOrigin:"background",tool:"end_call",args:{}}) as Any;
  assert.match(invalid.error,/Not authorized/);
  await assert.rejects(harness.behavior.callRpc("reportDrain",{nonce:"old",responseId:"r",at:Date.now()}),/Not authorized/);
});

test("concurrent confirmations consume an archive preview only once", async t => {
  const h=await fixture();t.after(h.close);const preview=await h.run("prepare_archive",{thread_ids:["build"]});h.drain();
  const results=await Promise.all([h.run("archive_threads",{preview_id:preview.previewId},h.later("a")),h.run("archive_threads",{preview_id:preview.previewId},h.later("b"))]);
  assert.equal(results.filter(r=>r.status==="succeeded").length,1);assert.equal(h.world.archives.length,1);
});

test("dispatch callbacks before send returns are matched after the receipt write", async t => {
  const h=await fixture();t.after(h.close);let dispatched:Promise<void>|undefined;
  h.world.send=async()=>{dispatched=h.runtime.watches.event("message.dispatched",{entry:{id:"q-fast",threadId:"build"} as Any});return {delivery:"queued",queuedMessage:{id:"q-fast"}};};
  const sent=await h.run("message_thread",message);await dispatched;
  assert.equal(h.runtime.operations.get(sent.operationId)!.status,"running");
});

test("a slow parallel read cannot use a drain before its result was returned", async t => {
  const h=await fixture();t.after(h.close);h.approval();h.world.threads.set("slow",makeThreadResponse({id:"slow",title:"Slow"}));
  let release:()=>void=()=>{};const wait=new Promise<void>(resolve=>release=resolve);
  h.world.get=async({threadId})=>{if(threadId==="slow")await wait;return h.world.threads.get(threadId);};
  const read=h.run("read_threads",{thread_ids:["build","slow"],what:"status"});
  await new Promise(resolve=>setImmediate(resolve));h.drain();release();await read;
  const result=await h.run("answer_interaction",{thread_id:"build",interaction_id:"approval",decision:"allow_once"},h.later());
  assert.match(result.error,/not been spoken/);
});

test("critical defer reoffers after the next exchange and resolved native items disappear", async t => {
  const h=await fixture();t.after(h.close);await h.watch();const approval=h.approval();
  await h.runtime.watches.event("interaction.pending",{thread:h.world.threads.get("build"),interaction:approval as Any});
  const batch=await h.runtime.nextUpdateBatch({nonce:"call"}) as Any;
  h.runtime.closeOffer({nonce:"call",offerId:batch.offerId,outcome:"deferred"});
  assert.equal(await h.runtime.nextUpdateBatch({nonce:"call"}),null);
  h.runtime.finishUserExchange({nonce:"call",utteranceId:"next"});
  const retry=await h.runtime.nextUpdateBatch({nonce:"call"}) as Any;assert.ok(retry);
  h.runtime.closeOffer({nonce:"call",offerId:retry.offerId,outcome:"dismissed"});
  approval.status="resolved";
  await h.run("read_threads",{thread_ids:["build"],what:"updates"});
  assert.equal(await h.runtime.nextUpdateBatch({nonce:"call"}),null);
  assert.equal(h.runtime.store.inbox("conversation")[0].status,"resolved");
});

test("restart returns an open offer to queued and preserves offered_before", async t => {
  const h=await fixture();t.after(h.close);await h.watch();await h.idle();
  const batch=await h.runtime.nextUpdateBatch({nonce:"call"}) as Any;await h.restart();
  assert.equal(h.runtime.watches.offer(batch.offerId)!.outcome,"not_delivered");
  const retry=await h.runtime.nextUpdateBatch({nonce:"call"}) as Any;assert.equal(retry.items[0].offered_before,true);assert.equal(retry.items[0].offer_count,1);
});

test("recovery matches a queued send dispatched while the plugin was down", async t => {
  const h=await fixture();t.after(h.close);h.world.send=async()=>({delivery:"queued",queuedMessage:{id:"q"}});
  const sent=await h.run("message_thread",message);
  h.world.events.set("build",[{seq:1,type:"item/started",createdAt:h.tick(),data:{item:{id:"native-user",type:"userMessage",content:[{type:"text",text:"Check the build\nSpoken request: Please check the build"}]}}}]);
  await h.restart();assert.equal(h.runtime.operations.get(sent.operationId)!.status,"running");
  await h.idle();assert.match(h.runtime.store.inbox("conversation").at(-1)!.detail,/included your message/);
});

test("events without a watch are ignored and a later result resolves a failure", async t => {
  const h=await fixture();t.after(h.close);await h.idle();assert.equal(h.runtime.store.inbox("conversation").length,0);
  await h.watch();const thread=h.world.threads.get("build");thread.status="error";thread.updatedAt=h.tick();
  await h.runtime.watches.event("thread.failed",{thread,error:"Build failed"});
  const batch=await h.runtime.nextUpdateBatch({nonce:"call"}) as Any;assert.equal(batch.items[0].kind,"failed");
  h.runtime.closeOffer({nonce:"call",offerId:batch.offerId,outcome:"deferred"});await h.idle("build","Fixed");
  assert.equal(h.runtime.store.inbox("conversation").find(i=>i.kind==="failed")!.status,"resolved");
});

test("failed worker launch and unavailable models cannot silently substitute", async t => {
  const h=await fixture();t.after(h.close);const settings=defaultWorkerSettings();settings.profiles.investigate.model="unavailable";await h.bb.storage.kv.set(WORKER_PROFILE_KEY,settings);
  const missing=await h.run("spawn_worker",worker);assert.match(missing.error,/unavailable/);assert.equal(h.world.spawns.length,0);
  settings.profiles.investigate.model=null;await h.bb.storage.kv.set(WORKER_PROFILE_KEY,settings);
  h.world.spawn=async()=>{throw new Error("Spawn refused");};const failed=await h.run("spawn_worker",worker,{occurrence:1});
  assert.equal(failed.status,"failed");assert.equal(h.runtime.store.tasks()[0].status,"failed");
});

test("call replacement during target lookup prevents the SDK mutation", async t => {
  const h=await fixture();t.after(h.close);let release:()=>void=()=>{};const wait=new Promise<void>(resolve=>release=resolve);let first=true;
  h.world.get=async({threadId})=>{if(first){first=false;await wait;}return h.world.threads.get(threadId);};
  const send=h.run("message_thread",message);await new Promise(resolve=>setImmediate(resolve));await h.switch();release();
  const result=await send;assert.match(result.error,/stopped or replaced/);assert.equal(h.world.sends.length,0);
});

test("recovery preserves each missed turn and its own output, including failures", async t => {
  const h=await fixture();t.after(h.close);await h.watch();
  h.world.events.set("build",[
    {seq:1,type:"item/completed",createdAt:h.tick(),data:{item:{id:"a",type:"agentMessage",text:"First evidence"}}},
    {seq:2,type:"turn/completed",createdAt:h.tick(),data:{status:"completed"}},
    {seq:3,type:"item/completed",createdAt:h.tick(),data:{item:{id:"b",type:"agentMessage",text:"Second evidence"}}},
    {seq:4,type:"turn/completed",createdAt:h.tick(),data:{status:"failed",error:{message:"Second turn failed"}}},
  ]);
  h.world.outputs.set("build","A new turn is running");await h.restart();
  const items=h.runtime.store.inbox("conversation");assert.equal(items.length,2);
  assert.match(items.find(i=>i.kind==="result")!.detail,/First evidence/);assert.match(items.find(i=>i.kind==="failed")!.detail,/Second evidence/);
  assert.ok(items.every(i=>!i.detail.includes("new turn is running")));await h.restart();assert.equal(h.runtime.store.inbox("conversation").length,2);
});

test("a timed-out spawn stays unknown and occupies worker capacity", async t => {
  const h=await fixture();t.after(h.close);const settings=defaultWorkerSettings();settings.maxActiveWorkers=1;await h.bb.storage.kv.set(WORKER_PROFILE_KEY,settings);
  h.world.spawn=async()=>new Promise(()=>{});const first=await h.run("spawn_worker",worker);assert.equal(first.status,"unknown");
  assert.equal(h.runtime.store.tasks()[0].status,"unknown");await h.restart();
  const second=await h.run("spawn_worker",{...worker,title:"Another"},h.later());assert.match(second.error,/limit of 1/);assert.equal(h.world.spawns.length,1);
});

test("offer delivery accepts the documented shape after a natural drain", async t => {
  const h=await fixture();t.after(h.close);await h.watch();await h.idle();const batch=await h.runtime.nextUpdateBatch({nonce:"call"}) as Any;
  h.drain();assert.deepEqual(h.runtime.closeOffer({nonce:"call",offerId:batch.offerId,outcome:"delivered"}),{closed:true});
  assert.equal(h.runtime.watches.offer(batch.offerId)!.response_id,"r1");
});


test("worker quota refresh releases finished muted workers without re-enabling their watch", async t => {
  const h=await fixture();t.after(h.close);const settings=defaultWorkerSettings();settings.maxActiveWorkers=1;await h.bb.storage.kv.set(WORKER_PROFILE_KEY,settings);
  await h.run("spawn_worker",worker);await h.run("subscriptions",{op:"unsubscribe",thread_id:"worker-1"});await h.idle("worker-1","Done");
  const next=await h.run("spawn_worker",{...worker,title:"Next"},h.later());assert.equal(next.status,"running");assert.equal(h.world.spawns.length,2);
  assert.equal(h.runtime.store.watches().find(w=>w.thread_id==="worker-1")!.state,"disabled");assert.equal(h.runtime.store.inbox("conversation").length,0);
});

test("an unknown effect cannot be retried through another tool in the same utterance", async t => {
  const h=await fixture();t.after(h.close);h.world.spawn=async()=>{throw new Error("ETIMEDOUT");};
  const unknown=await h.run("spawn_worker",worker);assert.equal(unknown.status,"unknown");
  assert.deepEqual(await h.run("spawn_worker",worker),unknown);
  const retry=await h.run("create_thread",{project_id:"app",title:worker.title,body:worker.task});assert.match(retry.error,/unknown effect/);assert.equal(h.world.spawns.length,1);
});

test("find_targets ranks title matches with scores and merges bounded SDK search results",async t=>{
  const h=await fixture();t.after(h.close);
  h.world.threads.set("editor",makeThreadResponse({id:"editor",title:"Editor mobile fixes",updatedAt:12000}));
  h.world.threads.set("other",makeThreadResponse({id:"other",title:"Mobile API fixes",updatedAt:13000}));
  const searched=makeThreadResponse({id:"remote-editor",title:"Mobile editor notes",updatedAt:14000});
  const queries:string[]=[];
  h.harness.inspection.sdk.stub("threads.search",async({query}:Any)=>{queries.push(query);return {matches:{total:2,results:[{thread:searched}]}};});
  const result=await h.run("find_targets",{query:"the latest editor mobile thread"});
  assert.deepEqual(result.threads.map((thread:Any)=>[thread.id,thread.match]),[["remote-editor",1],["editor",1],["other",0.5]]);
  assert.equal(result.threads[0].foundInMessages,true);assert.equal(result.threads[1].foundInMessages,undefined);
  assert.deepEqual(queries,["the latest editor mobile thread"]);
  assert.deepEqual(result.searched.words,["editor","mobile"]);
  assert.equal(result.truncated,true);
  const recent=await h.run("find_targets",{query:"the latest threads"});
  assert.deepEqual(recent.threads.map((thread:Any)=>thread.id),["other","editor","build"]);
  assert.equal(recent.threads[2].projectName,"BB Plugins");
  assert.deepEqual(queries,["the latest editor mobile thread"]);
});

test("find_targets resolves misheard descriptions, keeps near misses, and always ranks projects",async t=>{
  const h=await fixture();t.after(h.close);
  h.world.threads.set("parent",makeThreadResponse({id:"parent",title:"Overhaul well plans plugin",updatedAt:15000}));
  h.world.threads.set("child",makeThreadResponse({id:"child",title:"Live plan review trial",parentThreadId:"parent",createdAt:15500,updatedAt:16000}));
  h.world.threads.set("older",makeThreadResponse({id:"older",title:"Plans live review: backend",parentThreadId:"parent",createdAt:13000,updatedAt:17500}));
  h.world.threads.set("voice",makeThreadResponse({id:"voice",title:"Make voice mode more reliable",updatedAt:17000}));
  const spoken=await h.run("find_targets",{query:"planned plugin child thread for new plans feature",include_children:true});
  assert.deepEqual(spoken.threads.map((thread:Any)=>[thread.id,thread.match]),[["parent",0.71],["older",0.46],["child",0.45]]);
  const children=await h.run("find_targets",{query:"",parent_id:"parent"});
  assert.deepEqual(children.threads.map((thread:Any)=>[thread.id,thread.createdAt]),[["child",15500],["older",13000]]);
  assert.equal(children.searched.parentId,"parent");
  const active=await h.run("find_targets",{query:"",include_children:true});
  assert.deepEqual(active.threads.slice(0,2).map((thread:Any)=>thread.id),["older","voice"]);
  const project=await h.run("find_targets",{query:"BB plugin project"});
  assert.deepEqual(project.projects.map((p:Any)=>[p.name,p.match,p.outsideProject]),[["BB Plugins",0.95,false],["Personal",0,true],["docs-site",0,false]]);
  assert.deepEqual(project.threads.map((thread:Any)=>thread.id),["parent"]);
  const spelled=await h.run("find_targets",{query:"BB_plugins"});
  assert.equal(spelled.projects[0].name,"BB Plugins");assert.equal(spelled.projects[0].match,1);
});

test("workers run outside any project on the primary machine unless a project is given",async t=>{
  const h=await fixture();t.after(h.close);
  const receipt=await h.run("spawn_worker",{title:"Find the plans child thread",task:"Find the parent and its newest child."});
  assert.equal(receipt.status,"running");assert.equal(receipt.profile,"implement");assert.equal(receipt.outsideProject,true);
  assert.equal(receipt.projectId,"proj_personal");assert.equal(receipt.hostId,"mac");assert.equal(receipt.hostName,"Desktop");
  const spawn=h.world.spawns.at(-1);
  assert.deepEqual(spawn.environment,{type:"host",hostId:"mac",workspace:{type:"personal"}});
  assert.equal(spawn.projectId,"proj_personal");assert.equal(spawn.visibility,"hidden");
  assert.match(spawn.prompt,/## Profile: implement/);
  const explicit=await h.run("spawn_worker",{title:"Elsewhere",task:"Look around.",host_id:"laptop"},h.later());
  assert.equal(explicit.hostId,"laptop");
  const inProject=await h.run("spawn_worker",{...worker,title:"In project"},h.later("u3"));
  assert.equal(inProject.outsideProject,false);assert.deepEqual(h.world.spawns.at(-1).environment,{type:"host",hostId:"mac",workspace:{type:"managed-worktree",baseBranch:{kind:"default"}}});
  const created=await h.run("create_thread",{title:"Visible",body:"Do it"} as Any,h.later("u4"));
  assert.match(created.error,/project_id/);
});

test("machine discovery refreshes targets and omitted worker hosts use BB's primary rather than project counts", async t => {
  const h = await fixture(); t.after(h.close);
  h.harness.inspection.sdk.stub("system.config", async () => ({ primaryHostId: "laptop" }) as any);
  h.harness.inspection.sdk.stub("hosts.list", async () => [
    { id: "mac", name: "Desktop with repositories", status: "connected" },
    { id: "laptop", name: "Main server", status: "connected" },
    { id: "new-mac", name: "New Mac", status: "connected" },
    { id: "away", name: "Offline Mac", status: "disconnected" },
  ] as any);
  const machines = await h.run("list_machines", {});
  assert.equal(machines.defaultHostId, "laptop");
  assert.deepEqual(machines.machines.map((m: Any) => [m.id, m.status, m.isDefault]), [
    ["mac", "connected", false], ["laptop", "connected", true], ["new-mac", "connected", false], ["away", "disconnected", false],
  ]);
  const local = await h.run("spawn_worker", { title: "Default", task: "Check status." });
  assert.equal(local.hostId, "laptop");
  assert.deepEqual(h.world.spawns.at(-1).environment, { type: "host", hostId: "laptop", workspace: { type: "personal" } });
  assert.equal(h.world.spawns.at(-1).visibility, "hidden");
  const remote = await h.run("spawn_worker", { title: "On the Mac", task: "Inspect the requested app.", host_id: "new-mac", provider: "codex" }, h.later());
  assert.equal(remote.hostId, "new-mac");
  assert.equal(remote.provider, "codex");
  assert.equal(remote.visibility, "hidden");
  assert.deepEqual(h.world.spawns.at(-1).environment, { type: "host", hostId: "new-mac", workspace: { type: "personal" } });
  assert.equal((h.harness.inspection.sdk.callsTo("providers.models").at(-1)![0] as Any).hostId, "new-mac");
  const models = await h.run("list_models", {});
  assert.equal(models.hostId, "laptop");
});

test("worker targeting refuses unknown and disconnected machines without falling back", async t => {
  const h = await fixture(); t.after(h.close);
  const unknown = await h.run("spawn_worker", { title: "Unknown", task: "Inspect.", host_id: "not-enrolled" });
  assert.match(unknown.error, /list_machines/);
  const offline = await h.run("spawn_worker", { title: "Offline", task: "Inspect.", host_id: "away" }, h.later());
  assert.match(offline.error, /not connected/);
  h.harness.inspection.sdk.stub("system.config", async () => ({ primaryHostId: "away" }) as any);
  const defaultOffline = await h.run("spawn_worker", { title: "Default offline", task: "Inspect." }, h.later("u3"));
  assert.match(defaultOffline.error, /primary.*not connected/);
  h.harness.inspection.sdk.stub("system.config", async () => ({ primaryHostId: null }) as any);
  const noDefault = await h.run("spawn_worker", { title: "No default", task: "Inspect." }, h.later("u4"));
  assert.match(noDefault.error, /no primary machine/);
  assert.equal(h.world.spawns.length, 0);
  const explicit = await h.run("spawn_worker", { title: "Explicit", task: "Inspect.", host_id: "laptop" }, h.later("u5"));
  assert.equal(explicit.hostId, "laptop", "an explicit host does not require a configured primary");
});

test("call context exposes machines and the current device without inventing a host mapping", async t => {
  const h = await fixture(); t.after(h.close);
  const device = { platform: "macOS", mobile: false, browser: "Safari", runtime: "browser" };
  const context = await h.runtime.callStartContext({ nonce: "call", conversationId: "conversation", device, view: { threadId: "build", projectId: "app" } }) as Any;
  assert.deepEqual(context.callOwnerDevice, { ...device, source: "client_reported", hostId: null });
  assert.equal(context.defaultHostId, "mac");
  assert.equal(context.machines.length, 3);
  const phone = { platform: "iOS", mobile: true, browser: "Safari", runtime: "pwa" };
  const switched = await h.runtime.callStartContext({ nonce: "call", conversationId: "conversation", device: phone }) as Any;
  assert.deepEqual(switched.callOwnerDevice, { ...phone, source: "client_reported", hostId: null });
  const olderClient = await h.runtime.callStartContext({ nonce: "call", conversationId: "conversation" }) as Any;
  assert.equal(olderClient.callOwnerDevice, null, "never reuse a previous client's device descriptor");
  assert.equal(liveRpcContract.callStartContext.input.safeParse({ nonce: "call", conversationId: "conversation", device: { ...device, hostId: "mac" } }).success, false);
  h.harness.inspection.sdk.stub("system.config", async () => { throw new Error("Temporarily unavailable"); });
  const unavailable = await h.runtime.callStartContext({ nonce: "call", conversationId: "conversation", device }) as Any;
  assert.deepEqual(unavailable.machines, []);
  assert.match(unavailable.error, /list_machines/);
  assert.equal(unavailable.callOwnerDevice.hostId, null);
});

test("worker profiles resolve leniently and unknown names list the configured choices",async t=>{
  const h=await fixture();t.after(h.close);
  const first=await h.run("spawn_worker",{...worker,profile:"default"});assert.equal(first.profile,"implement");
  const settings=await readNamedWorkerSettings(h.bb);settings.profiles.push({...settings.profiles[0],name:"default"});await h.bb.storage.kv.set(NAMED_WORKER_PROFILE_KEY,settings);
  const named=await h.run("spawn_worker",{...worker,profile:"Default",title:"Named default"},h.later("u0"));assert.equal(named.profile,"default");
  settings.profiles.pop();await h.bb.storage.kv.set(NAMED_WORKER_PROFILE_KEY,settings);
  const second=await h.run("spawn_worker",{...worker,profile:"Investigation",title:"Second"},h.later());assert.equal(second.profile,"investigate");
  assert.match(second.hostId,/mac/);assert.match(h.world.spawns.at(-1).prompt,/## Profile: investigate/);
  const unknown=await h.run("spawn_worker",{...worker,profile:"wizard",title:"Third"},h.later("u3"));
  assert.equal(unknown.status,"failed");assert.match(unknown.error,/Unknown worker profile "wizard". Configured profiles: investigate, plan, implement, review. Omit profile for implement./);
  assert.equal(h.world.spawns.length,3);
});

test("call tool schemas enumerate configured profiles",()=>{
  const bare=liveToolSchemas().find(tool=>tool.name==="spawn_worker")!;
  assert.deepEqual((bare.parameters as Any).required,["title","task"]);
  const profiles=[{name:"investigate",instructions:"Gather evidence and explain causes or options. Return sources and uncertainties. Do not implement."},{name:"implement",instructions:"Make the change."}];
  const shown=liveToolSchemas({profiles,defaultProfile:"implement"}).find(tool=>tool.name==="spawn_worker")!;
  assert.deepEqual((shown.parameters as Any).properties.profile.enum,["investigate","implement"]);
  assert.deepEqual((shown.parameters as Any).required,["title","task"]);
  assert.match(shown.description,/Profiles: investigate \(Gather evidence and explain causes or options\. Return sources and uncertainties\. Do not\.\.\.\); implement \(Make the change\.\)\. Default: implement\.$/);
  assert.equal(liveToolSchemas({profiles,defaultProfile:"missing"}).find(tool=>tool.name==="spawn_worker")!.description.endsWith("Default: investigate."),true);
});

test("client file previews resolve the thread workspace into a native UI action",async t=>{
  const h=await fixture();t.after(h.close);
  h.world.threads.get("build").environmentId="workspace";
  const result=await h.runtime.beginClientEffect(h.input("control_ui",{action:"preview_file",thread_id:"build",source:"workspace",path:"README.md"})) as Any;
  assert.equal(result.execute,true);
  assert.deepEqual(result.action,{kind:"preview_file",target:{kind:"workspace",environmentId:"workspace",path:"README.md"}});
});

test("historical coordinator threads cannot be messaged or used as client effect targets",async t=>{
  const h=await fixture();t.after(h.close);
  h.db.exec("CREATE TABLE voice_conversations (id TEXT PRIMARY KEY, coordinator_thread_id TEXT); INSERT INTO voice_conversations VALUES ('history','build')");
  const result=await h.run("message_thread",message);
  assert.equal(result.status,"failed");assert.match(result.error,/historical agent threads/);assert.equal(h.world.sends.length,0);
  await assert.rejects(h.runtime.beginClientEffect(h.input("prepare_draft",{thread_id:"build",text:"Run",mode:"append"})),/historical agent threads/);
});

for (const offset of [-5000, 5000]) test(`drains use the correct clock with a ${offset} ms device offset`, async t => {
  const h = await fixture(); t.after(h.close); await h.watch();
  const preview = await h.run("prepare_archive", { thread_ids: ["build"] });
  const approval = h.approval();
  await h.runtime.watches.event("interaction.pending", { thread: h.world.threads.get("build"), interaction: approval as Any });
  const batch = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any;
  const clientAt = h.tick() + offset;
  h.runtime.reportDrain({ nonce: "call", responseId: "offset", at: clientAt });
  assert.deepEqual(h.runtime.closeOffer({ nonce: "call", offerId: batch.offerId, outcome: "delivered", responseId: "offset" }), { closed: true });
  assert.equal(h.runtime.watches.offer(batch.offerId)!.outcome, "delivered");
  const later = { utterance: { id: "after-device-drain", version: 1, text: "Yes, once", startedAt: clientAt + 1 } };
  assert.equal((await h.run("archive_threads", { preview_id: preview.previewId }, later)).status, "succeeded");
  assert.equal((await h.run("answer_interaction", { thread_id: "build", interaction_id: approval.id, decision: "allow_once" }, later)).status, "succeeded");
});

for (const outcome of ["not_delivered", "deferred", "dismissed"] as const) test(`${outcome} removes offer presentation evidence before unrelated speech`, async t => {
  const h = await fixture(); t.after(h.close); await h.watch();
  const approval = h.approval();
  await h.runtime.watches.event("interaction.pending", { thread: h.world.threads.get("build"), interaction: approval as Any });
  await h.run("read_threads", { thread_ids: ["build"], what: "updates" });
  const batch = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any;
  h.runtime.closeOffer({ nonce: "call", offerId: batch.offerId, outcome });
  const before = h.runtime.store.inbox("conversation").map(row => row.status);
  h.drain("unrelated");
  const args = { thread_id: "build", interaction_id: approval.id, decision: "allow_once" };
  assert.match((await h.run("answer_interaction", args, h.later("unrelated-yes"))).error, /not been spoken/);
  assert.equal(h.world.resolutions.length, 0);
  assert.deepEqual(h.runtime.store.inbox("conversation").map(row => row.status), before);
  await h.run("read_threads", { thread_ids: ["build"], what: "status" }); h.drain("explained");
  assert.equal((await h.run("answer_interaction", args, h.later("explained-yes"))).status, "succeeded");
});

test("new child watches begin at the latest event and report only current output", async t => {
  const h = await fixture(); t.after(h.close); await h.watch();
  h.world.threads.set("child", makeThreadResponse({ id: "child", title: "Child", projectId: "app", parentThreadId: "build", status: "active" }));
  h.world.events.set("child", [1, 2, 3].map(seq => ({ seq, type: "turn/completed", createdAt: seq, data: { status: "completed" } })));
  await h.idle("child", "New result");
  assert.equal(h.runtime.store.watches().find(w => w.thread_id === "child")!.cursor_seq, 4);
  assert.equal(h.runtime.store.inbox("conversation").length, 1);
  assert.match(h.runtime.store.inbox("conversation")[0].detail, /New result/);
  await h.runtime.watches.recover();
  assert.equal(h.runtime.store.inbox("conversation").length, 1);
  await h.idle("child", "Next result");
  assert.equal(h.runtime.store.inbox("conversation").length, 2);
});

test("recovery records untracked children silently and skips archived ones", async t => {
  const h = await fixture(); t.after(h.close); await h.watch();
  // Children that existed before the watch was ever reconciled: one idle with output, one archived.
  h.world.threads.set("old-child", makeThreadResponse({ id: "old-child", title: "Old child", projectId: "app", parentThreadId: "build", status: "idle", updatedAt: 500 }));
  h.world.outputs.set("old-child", "Old result");
  h.world.events.set("old-child", [{ seq: 7, type: "turn/completed", createdAt: 1, data: { status: "completed" } }]);
  h.world.threads.set("gone-child", makeThreadResponse({ id: "gone-child", title: "Gone child", projectId: "app", parentThreadId: "build", status: "idle", updatedAt: 600 }));
  h.world.threads.get("gone-child").archivedAt = 650;
  await h.runtime.watches.recover();
  const watched = h.runtime.store.watches().map(w => w.thread_id).sort();
  assert.deepEqual(watched, ["build", "old-child"]);
  assert.equal(h.runtime.store.watches().find(w => w.thread_id === "old-child")!.last_status, "idle");
  assert.equal(h.runtime.store.inbox("conversation").length, 0);
  // A later change on the discovered child is still reported.
  await h.idle("old-child", "Next result");
  assert.equal(h.runtime.store.inbox("conversation").length, 1);
  assert.match(h.runtime.store.inbox("conversation")[0].detail, /Next result/);
});

test("background end_call is refused while an explicit user end_call remains available", async t => {
  const h = await fixture(); t.after(h.close);
  assert.match((await h.run("end_call", {}, { responseOrigin: "background", utterance: null })).error, /background updates cannot act/);
  assert.deepEqual(await h.run("end_call", {}), { action: "end_call", afterDrain: true });
});

test("archive preview rejects every unreturned ID before reading its scope", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.threads.set("unreturned", makeThreadResponse({ id: "unreturned", title: "Unreturned", projectId: "app" }));
  const reads: string[] = [];
  h.world.get = async ({ threadId }) => { reads.push(threadId); return h.world.threads.get(threadId); };
  assert.match((await h.run("prepare_archive", { thread_ids: ["build", "unreturned"] })).error, /unknown target ID/);
  assert.deepEqual(reads, []);
  await h.run("find_targets", { query: "Unreturned" });
  assert.ok((await h.run("prepare_archive", { thread_ids: ["build", "unreturned"] })).previewId);
});

test("dispatch uses arrival time even while an earlier operation holds the same thread queue", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.send = async () => ({ delivery: "queued", queuedMessage: { id: "delayed" } });
  const operation = await h.run("message_thread", message);
  let release!: () => void;
  const barrier = h.runtime.watches.serial("build", () => new Promise<void>(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  const dispatchAt = h.tick();
  const dispatched = h.runtime.watches.event("message.dispatched", { entry: { id: "delayed", threadId: "build" } as Any });
  const ended = h.idle("build", "Reply to your message");
  h.tick(1000); release(); await Promise.all([barrier, dispatched, ended]);
  const row = h.runtime.operations.get(operation.operationId)!;
  assert.equal(row.dispatched_at, dispatchAt); assert.equal(row.status, "succeeded");
  assert.match(h.runtime.store.inbox("conversation").at(-1)!.detail, /included your message/);
});

test("defer uses the most recent completed exchange even if it ran no tools", async t => {
  const h = await fixture(); t.after(h.close); await h.watch(); await h.idle();
  h.runtime.finishUserExchange({ nonce: "call", utteranceId: "pure-conversation" });
  const batch = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any;
  h.runtime.closeOffer({ nonce: "call", offerId: batch.offerId, outcome: "deferred" });
  assert.equal((h.runtime as Any).call.deferredAfter.get(batch.items[0].id), "pure-conversation");
  h.runtime.finishUserExchange({ nonce: "call", utteranceId: "pure-conversation" });
  assert.equal(await h.runtime.nextUpdateBatch({ nonce: "call" }), null);
  h.runtime.finishUserExchange({ nonce: "call", utteranceId: "next-conversation" });
  assert.ok(await h.runtime.nextUpdateBatch({ nonce: "call" }));
});

test("an idle event reconciles an unknown send before correlating its answer", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.send = async () => { throw new Error("SDK timeout"); };
  const unknown = await h.run("message_thread", message);
  assert.equal(unknown.status, "unknown");
  h.world.events.set("build", [{ seq: 1, type: "item/started", createdAt: h.tick(), data: { item: {
    id: "native-message", type: "userMessage", content: [{ type: "text", text: "Check the build\nSpoken request: Please check the build" }],
  } } }]);
  await h.idle("build", "Your requested answer");
  assert.equal(h.runtime.operations.get(unknown.operationId)!.status, "succeeded");
  assert.match(h.runtime.store.inbox("conversation").at(-1)!.detail, /included your message/);
  assert.equal(h.world.sends.length, 1);
});

test("quiet polls with no eligible inbox item do not refresh interactions", async t => {
  const h = await fixture(); t.after(h.close); await h.watch(); const approval = h.approval();
  await h.runtime.watches.event("interaction.pending", { thread: h.world.threads.get("build"), interaction: approval as Any });
  const batch = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any;
  h.runtime.closeOffer({ nonce: "call", offerId: batch.offerId, outcome: "dismissed" });
  const reads = h.world.interactionReads;
  for (let i = 0; i < 5; i++) { h.tick(2000); assert.equal(await h.runtime.nextUpdateBatch({ nonce: "call" }), null); }
  assert.equal(h.world.interactionReads, reads);
});

test("call context returns saved state while watched-thread recovery is blocked", async t => {
  const h = await fixture(); t.after(h.close); await h.watch(); await h.idle();
  const offered = await h.runtime.nextUpdateBatch({ nonce: "call" }) as Any;
  h.runtime.watches.reserveTask("pending-worker", "conversation", "worker", "Pending", "investigate");
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let reads = 0; h.world.list = async () => { reads++; await blocked; return []; };
  try {
    const nextRuntime = new LiveRuntime(h.bb, () => ({ nonce: "new-call", conversationId: "conversation" }), h.now);
    const context = await Promise.race([
      nextRuntime.callStartContext({ nonce: "new-call", conversationId: "conversation" }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Context waited for thread recovery")), 100)),
    ]) as Any;
    // The context is ready before the queued SDK work can finish.
    assert.equal(h.runtime.watches.offer(offered.offerId)!.outcome, "not_delivered");
    assert.equal(h.runtime.store.tasks().find(task => task.op_id === "pending-worker")!.status, "unknown");
    assert.equal(context.type, "call_start_context");
    assert.equal(context.tasks.find((task: Any) => task.op_id === "pending-worker").status, "unknown");
    assert.ok(reads > 0);
    release(); await nextRuntime.watches.serial("recovery", async () => {});
  } finally { release(); await h.runtime.watches.serial("recovery", async () => {}); }
});

test("startup imports legacy watches and workers once without replay or coordinator subscriptions",async t=>{
  const h=await fixture();t.after(h.close);
  const {importLegacyWatches,LEGACY_WATCH_IMPORT_KEY}=await import("./legacy-watch-import.ts");
  h.db.exec([...CONVERSATION_HISTORY_MIGRATIONS,...LIVE_ACTION_MIGRATIONS].join(";"));
  h.db.prepare("INSERT INTO voice_conversations(id,created_at,updated_at,coordinator_thread_id) VALUES ('conversation',1,1,'coord-id')").run();
  for(const [id,title,parentThreadId] of [["coord-id","Renamed coordinator",null],["coord-title","Voice coordinator old",null],["removed","Removed",null],["worker-active","Active worker","coord-id"],["worker-unknown","Unknown worker",null],["settled","Settled",null],["archived","Archived work",null]] as const)
    h.world.threads.set(id,makeThreadResponse({id,title,parentThreadId,projectId:"app",status:"active"}));
  h.world.threads.get("archived").archivedAt=5;
  h.world.threads.get("build").status="idle";h.world.outputs.set("build","Old result");
  h.world.events.set("build",[{seq:25,type:"turn/completed",createdAt:1,data:{status:"completed"}}]);
  h.world.events.set("worker-active",[{seq:9,type:"turn/completed",createdAt:1,data:{status:"completed"}}]);
  const addWatch=h.db.prepare("INSERT INTO voice_watch(conversation_id,thread_id,reason,added_at,removed_at) VALUES ('conversation',?,'legacy',1,?)");
  for(const id of ["build","coord-id","coord-title","missing","worker-active","archived"])addWatch.run(id,null);
  addWatch.run("removed",2);
  const addWorker=h.db.prepare(`INSERT INTO voice_workers(request_id,step,conversation_id,thread_id,project_id,host_id,role,model,title,status,created_at,updated_at)
    VALUES (?,0,'conversation',?,'app','mac','investigate','worker','Legacy work',?,1,1)`);
  for(const [id,thread,status] of [["active","worker-active","active"],["creating",null,"creating"],["unknown","worker-unknown","unknown"],["missing","gone","active"],["settled","settled","settled"]])addWorker.run(id,thread,status);
  const oldWatches=h.db.prepare("SELECT * FROM voice_watch").all(),oldWorkers=h.db.prepare("SELECT * FROM voice_workers").all();
  const migrations=h.db.prepare("SELECT * FROM _bb_migrations").all();
  await importLegacyWatches(h.bb,h.runtime.watches);
  assert.equal(await h.bb.storage.kv.get(LEGACY_WATCH_IMPORT_KEY),true);
  // A creating worker without a thread id is not imported: the new runtime could never resolve it and it would hold a slot.
  assert.deepEqual(h.runtime.store.tasks().map(task=>[task.op_id,task.status]).sort(),[["legacy:active:0","running"],["legacy:unknown:0","unknown"]]);
  const watched=h.runtime.store.watches();
  assert.deepEqual(watched.map(w=>w.thread_id).sort(),["build","worker-active","worker-unknown"]);
  assert.equal(watched.find(w=>w.thread_id==="build")!.cursor_seq,25);
  assert.equal(watched.find(w=>w.thread_id==="build")!.last_status,"idle");
  assert.equal(watched.find(w=>w.thread_id==="worker-active")!.root_thread_id,"worker-active");
  assert.equal(watched.find(w=>w.thread_id==="worker-active")!.cursor_seq,9);
  await h.runtime.watches.recover();assert.equal(h.runtime.store.inbox("conversation").length,0);
  assert.deepEqual(h.db.prepare("SELECT * FROM voice_watch").all(),oldWatches);
  assert.deepEqual(h.db.prepare("SELECT * FROM voice_workers").all(),oldWorkers);
  assert.deepEqual(h.db.prepare("SELECT * FROM _bb_migrations").all(),migrations);
  h.db.prepare("UPDATE voice_watches SET state='disabled' WHERE thread_id='build'").run();
  const before=h.runtime.store.watches();let reads=0;
  h.world.get=async()=>{reads++;throw new Error("Import ran twice");};
  await importLegacyWatches(h.bb,h.runtime.watches);
  assert.equal(reads,0);assert.deepEqual(h.runtime.store.watches(),before);
});

test("legacy import retries an SDK outage without marking completion",async t=>{
  const h=await fixture();t.after(h.close);
  const {importLegacyWatches,LEGACY_WATCH_IMPORT_KEY}=await import("./legacy-watch-import.ts");
  h.db.exec(CONVERSATION_HISTORY_MIGRATIONS.join(";"));
  h.db.prepare("INSERT INTO voice_watch(conversation_id,thread_id,reason,added_at) VALUES ('conversation','build','legacy',1)").run();
  h.world.get=async()=>{throw new Error("Connection unavailable");};
  await assert.rejects(importLegacyWatches(h.bb,h.runtime.watches),/Connection unavailable/);
  assert.equal(await h.bb.storage.kv.get(LEGACY_WATCH_IMPORT_KEY),undefined);
  assert.equal(h.runtime.store.watches().length,0);
  h.world.get=null;await importLegacyWatches(h.bb,h.runtime.watches);
  assert.equal(h.runtime.store.watches().length,1);
  assert.equal(await h.bb.storage.kv.get(LEGACY_WATCH_IMPORT_KEY),true);
});

test("call resume preserves historical state and omits retired update counts",async t=>{
  const h=await fixture();t.after(h.close);
  const {ConversationRecord}=await import("./conversation-record.ts");
  h.db.exec(CONVERSATION_HISTORY_MIGRATIONS.join(";"));
  const state='{"viewedThreadId":"old-view","topic":"Saved history"}';
  h.db.prepare("INSERT INTO voice_conversations(id,created_at,updated_at,call_started_at,state_json) VALUES ('conversation',1,1,1,?)").run(state);
  const record=new ConversationRecord(h.db,h.now);
  assert.deepEqual(record.startCall({nonce:"new",sequence:2,view:{threadId:"new-view",projectId:"app"},newConversation:false,conversationId:"conversation"}),{conversationId:"conversation",resumed:true});
  assert.equal((h.db.prepare("SELECT state_json FROM voice_conversations WHERE id='conversation'").get() as Any).state_json,state);
  assert.equal(record.getConversation("conversation")!.currentCallNonce,"new");
});

test("rename_thread updates the title and reports both titles", async t => {
  const h = await fixture(); t.after(h.close);
  const receipt = await h.run("rename_thread", { thread_id: "build", title: "Nightly build" });
  assert.equal(receipt.status, "succeeded"); assert.equal(receipt.previousTitle, "Build Fix"); assert.equal(receipt.title, "Nightly build");
  assert.deepEqual(h.world.updates.at(-1), { threadId: "build", title: "Nightly build" });
  assert.match((await h.run("rename_thread", { thread_id: "unseen", title: "X" }, { utterance: { id: "u9", version: 1, text: "rename", startedAt: h.now() } })).error, /unknown target ID/);
});

test("a plugin reload during a live call keeps its authorizations without a new call-start fetch", async t => {
  const h = await fixture(); t.after(h.close);
  // The model saw this thread only through a search before the reload.
  h.world.threads.set("notes", makeThreadResponse({ id: "notes", projectId: "app", title: "Notes cleanup", status: "idle", updatedAt: 9000 }));
  await h.run("find_targets", { query: "notes" });
  await h.reload();
  const found = await h.run("find_targets", { query: "build" });
  assert.ok(found.threads.length > 0, "reads work again without call-start context");
  const sent = await h.run("message_thread", message, { utterance: { id: "u5", version: 1, text: "message the build", startedAt: h.now() } });
  assert.equal(sent.delivered, true, "a target seen before the reload is still authorized");
  const renamed = await h.run("rename_thread", { thread_id: "notes", title: "Notes archive" }, { utterance: { id: "u6", version: 1, text: "rename notes", startedAt: h.now() } });
  assert.equal(renamed.status, "succeeded", "a target found by search before the reload is still authorized");
  // A stopped or replaced call is still refused: the owner check comes first.
  assert.match((await h.run("find_targets", { query: "x" }, { nonce: "stale" })).error, /stopped or replaced/);
});

const brainstorm = { project_id: "app", title: "Brainstorm", body: "Think about the plan." };

test("a spoken model overrides the profile and the receipt states what was resolved", async t => {
  const h = await fixture(); t.after(h.close);
  const receipt = await h.run("create_thread", { ...brainstorm, model: "astra", reasoning: "xhigh" });
  assert.equal(receipt.status, "running"); assert.equal(receipt.provider, "codex"); assert.equal(receipt.model, "gpt-6-astra"); assert.equal(receipt.reasoning, "xhigh"); assert.equal(receipt.workspace, "new_worktree");
  assert.equal(h.world.spawns.at(-1).model, "gpt-6-astra"); assert.equal(h.world.spawns.at(-1).reasoningLevel, "xhigh");
  assert.deepEqual(h.world.spawns.at(-1).environment, { type: "host", hostId: "mac", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } });
  // A model name alone can pick its provider.
  const opus = await h.run("create_thread", { ...brainstorm, title: "Opus brainstorm", model: "opus" }, { utterance: { id: "u2", version: 1, text: "use opus", startedAt: h.now() } });
  assert.equal(opus.provider, "claude-code"); assert.equal(opus.model, "claude-opus-5");
  // Nothing spoken keeps the profile's execution.
  const plain = await h.run("create_thread", { ...brainstorm, title: "Plain" }, { utterance: { id: "u3", version: 1, text: "plain", startedAt: h.now() } });
  assert.equal(plain.model, "worker");
});

test("an unknown model or an unsupported reasoning level fails with the choices instead of launching", async t => {
  const h = await fixture(); t.after(h.close);
  const missing = await h.run("create_thread", { ...brainstorm, model: "gemini" });
  assert.match(missing.error, /No Codex model matches "gemini"/); assert.match(missing.error, /Worker, GPT-6 Astra/);
  const level = await h.run("create_thread", { ...brainstorm, model: "astra", reasoning: "low" }, { utterance: { id: "u2", version: 1, text: "low", startedAt: h.now() } });
  assert.match(level.error, /does not support low reasoning/);
  const provider = await h.run("create_thread", { ...brainstorm, provider: "cursor" }, { utterance: { id: "u3", version: 1, text: "cursor", startedAt: h.now() } });
  assert.match(provider.error, /No available provider matches "cursor"/);
  assert.equal(h.world.spawns.length, 0, "no thread was launched with the wrong setup");
});

test("workspace can be the main folder or another thread's worktree, which must be a seen target", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.threads.get("build").environmentId = "env_build";
  h.world.threads.get("build").environment = { path: "/repo/.worktrees/build", branchName: "bb/build", baseBranch: "origin/main", defaultBranch: "main", isWorktree: true, managed: true, workspaceProvisionType: "managed-worktree", status: "ready", hostId: "mac", pullRequest: null };
  const main = await h.run("create_thread", { ...brainstorm, workspace: "main_folder" });
  assert.equal(main.workspace, "main_folder");
  assert.deepEqual(h.world.spawns.at(-1).environment, { type: "host", hostId: "mac", workspace: { type: "unmanaged", path: null } });
  const reused = await h.run("create_thread", { ...brainstorm, title: "Alongside", workspace: "reuse_thread", reuse_thread_id: "build" }, { utterance: { id: "u2", version: 1, text: "alongside build", startedAt: h.now() } });
  assert.equal(reused.workspace, "reuse_thread"); assert.equal(reused.reusedThreadId, "build"); assert.equal(reused.branch, "bb/build");
  assert.deepEqual(h.world.spawns.at(-1).environment, { type: "reuse", environmentId: "env_build" });
  const unseen = await h.run("create_thread", { ...brainstorm, title: "Nope", workspace: "reuse_thread", reuse_thread_id: "ghost" }, { utterance: { id: "u3", version: 1, text: "ghost", startedAt: h.now() } });
  assert.match(unseen.error, /unknown target ID ghost/);
  h.world.threads.get("build").environment.hostId = "laptop";
  const wrongMachine = await h.run("spawn_worker", { ...worker, title: "Wrong machine", host_id: "mac", workspace: "reuse_thread", reuse_thread_id: "build" }, h.later("u4"));
  assert.match(wrongMachine.error, /different machine/);
  h.world.threads.get("build").projectId = "docs";
  const wrongProject = await h.run("spawn_worker", { ...worker, title: "Wrong project", workspace: "reuse_thread", reuse_thread_id: "build" }, h.later("u5"));
  assert.match(wrongProject.error, /different project/);
  assert.equal(h.world.spawns.length, 2, "reusing a workspace cannot bypass the selected destination");
});

test("list_models reports providers and models on the primary machine, and read_threads shows a thread's environment", async t => {
  const h = await fixture(); t.after(h.close);
  const listed = await h.run("list_models", {});
  assert.equal(listed.hostId, "mac");
  assert.deepEqual(listed.providers.map((p: Any) => [p.id, p.available, p.models.map((m: Any) => m.id)]), [["codex", true, ["worker", "gpt-6-astra"]], ["claude-code", true, ["claude-opus-5"]], ["cursor", false, []]]);
  assert.deepEqual(listed.providers[0].models[1].reasoning, ["high", "xhigh"]); assert.equal(listed.providers[0].models[1].fast, true);
  const one = await h.run("list_models", { provider: "claude" });
  assert.deepEqual(one.providers.map((p: Any) => p.id), ["claude-code"]);
  h.world.threads.get("build").environmentId = "env_build";
  h.world.threads.get("build").environment = { path: "/repo/.worktrees/build", branchName: "bb/build", baseBranch: "origin/main", defaultBranch: "main", isWorktree: true, managed: true, workspaceProvisionType: "managed-worktree", status: "ready", hostId: "mac", pullRequest: { status: "available", pullRequest: { number: 7, title: "Build fix", url: "https://example/pr/7", state: "open" } } };
  const read = await h.run("read_threads", { thread_ids: ["build"], what: "environment" });
  assert.deepEqual(read.threads[0].environment, { path: "/repo/.worktrees/build", branch: "bb/build", baseBranch: "origin/main", defaultBranch: "main", isWorktree: true, kind: "managed-worktree", status: "ready", hostId: "mac", pullRequest: { number: 7, title: "Build fix", url: "https://example/pr/7", state: "open" } });
  const status = await h.run("read_threads", { thread_ids: ["build"], what: "status" });
  assert.equal("environment" in status.threads[0], false, "environment is only read when asked");
});

const queuedItem = (id: string, text: string, extra: Any = {}) => ({ id, threadId: "build", content: [{ type: "text", text }], createdAt: 9500, updatedAt: 9600, editable: true, sendAt: null, waitingOn: { kind: "thread" }, failureReason: null, ...extra });

test("queued messages can be listed, sent now, edited, and deleted, with voice's own send kept in step", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.send = async () => ({ delivery: "queued", queuedMessage: { id: "q-voice" } });
  const sent = await h.run("message_thread", message);
  assert.equal(sent.status, "queued");
  h.world.queue.set("build", [queuedItem("q-user", "From the app"), queuedItem("q-voice", `${message.body}\nSpoken request: Please check the build`)]);
  const listed = await h.run("queued_messages", { op: "list", thread_id: "build" });
  assert.deepEqual(listed.queued.map((q: Any) => [q.position, q.id, q.fromThisConversation]), [[1, "q-user", false], [2, "q-voice", true]]);
  assert.equal(listed.queued[1].operationId, sent.operationId);
  const edited = await h.run("queued_messages", { op: "edit", thread_id: "build", queued_message_id: "q-user", text: "From the app, revised" }, { utterance: { id: "u2", version: 1, text: "change it", startedAt: h.now() } });
  assert.equal(edited.edited, true); assert.equal(edited.previousText, "From the app"); assert.equal(h.world.queueUpdates.at(-1).expectedUpdatedAt, 9600);
  const now = await h.run("queued_messages", { op: "send_now", thread_id: "build", queued_message_id: "q-voice" }, { utterance: { id: "u3", version: 1, text: "send it now", startedAt: h.now() } });
  assert.equal(now.sentNow, true); assert.equal(h.world.queueSends.at(-1).mode, "steer");
  assert.equal(h.runtime.operations.get(sent.operationId)!.status, "running", "voice's queued send is now running");
  const gone = await h.run("queued_messages", { op: "delete", thread_id: "build", queued_message_id: "q-user" }, { utterance: { id: "u4", version: 1, text: "delete it", startedAt: h.now() } });
  assert.equal(gone.deleted, true); assert.deepEqual(h.world.queue.get("build"), []);
  const missing = await h.run("queued_messages", { op: "delete", thread_id: "build", queued_message_id: "q-user" }, { utterance: { id: "u5", version: 1, text: "again", startedAt: h.now() } });
  assert.match(missing.error, /gone/);
});

test("queued message changes need an ID from a list in this call and refuse a locked edit", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.queue.set("build", [queuedItem("q-locked", "Locked", { editable: false })]);
  const unseen = await h.run("queued_messages", { op: "send_now", thread_id: "build", queued_message_id: "q-locked" });
  assert.match(unseen.error, /unknown target ID q-locked/);
  await h.run("queued_messages", { op: "list", thread_id: "build" });
  const locked = await h.run("queued_messages", { op: "edit", thread_id: "build", queued_message_id: "q-locked", text: "New" }, { utterance: { id: "u2", version: 1, text: "edit", startedAt: h.now() } });
  assert.match(locked.error, /cannot be edited now/);
  assert.equal(h.world.queueUpdates.length, 0);
});

test("recovery context separates interrupted speech from completed actions", async t => {
  const h = await fixture(); t.after(h.close);
  h.db.prepare("INSERT INTO session_events(session_id,ts,kind,payload) VALUES ('conversation',1,'assistant',?)")
    .run(JSON.stringify({text:"I sent the message.",responseId:"reply"}));
  h.db.prepare("INSERT INTO session_events(session_id,ts,kind,payload) VALUES ('conversation',2,'speech.lifecycle',?)")
    .run(JSON.stringify({responseId:"reply",state:"interrupted"}));
  const input = {nonce:"call",conversationId:"conversation",utterance:{id:"u",version:1,text:"Send this",startedAt:0},responseOrigin:"user" as const,tool:"message_thread",args:{},occurrence:0};
  const operation = h.runtime.operations.begin(input);
  h.runtime.operations.finish(operation.row.id,"succeeded");
  const context = await h.start() as Any;
  assert.equal(context.recentTurns[0].delivery,"interrupted");
  assert.equal(context.recentActions[0].operationId,operation.row.id);
  assert.equal(context.recentActions[0].status,"succeeded");
  assert.match(context.recoveryInstruction,/Do not repeat prior actions/);
});


test("restored transcript keeps the newest text and reports omitted history", async t => {
  const h = await fixture(); t.after(h.close);
  const insert = h.db.prepare("INSERT INTO session_events(session_id,ts,kind,payload) VALUES ('conversation',?,'user',?)");
  for (let i = 0; i < 120; i++) insert.run(i, JSON.stringify({text: String(i)}));
  let context = await h.start() as Any;
  assert.equal(context.recentTurns.length, 100);
  assert.equal(context.recentTurns[0].text, "20");
  assert.equal(context.recentTurns.at(-1).text, "119");
  assert.equal(context.truncated, true);
  insert.run(121, JSON.stringify({text:"x".repeat(40000) + "most recent words"}));
  context = await h.start() as Any;
  assert.equal(context.recentTurns.length, 1);
  assert.equal(context.recentTurns[0].text.length, 32000);
  assert.ok(context.recentTurns[0].text.endsWith("most recent words"));
  assert.equal(context.truncated, true);
  assert.equal(context.recentTurns[0].truncated, true);
});

function sourceEnvironment(h: Awaited<ReturnType<typeof fixture>>, overrides: Any = {}) {
  const source = h.world.threads.get("build");
  source.providerId = "codex";
  source.environmentId = "env_build";
  source.environment = { path: "/repo/.worktrees/build", branchName: "bb/build", baseBranch: "origin/main", defaultBranch: "main", isWorktree: true, managed: true, workspaceProvisionType: "managed-worktree", status: "ready", hostId: "mac", ...overrides };
  return source;
}
const sourceMessage = (seq: number, item: Any) => ({ id: `e${seq}`, threadId: "build", seq, createdAt: seq, type: "item/completed", scope: { kind: "thread" }, data: { item: { id: `i${seq}`, ...item } } });
const handoffRequest = { handoff_from_thread_id: "build", title: "Continue build", body: "Continue the approved implementation." };

test("update_thread rename-only needs no environment, profile, or provider catalog and is replayed once", async t => {
  const h = await fixture(); t.after(h.close);
  h.harness.inspection.sdk.stub("providers.list", async () => { throw new Error("offline"); });
  const args = { thread_id: "build", title: "Nightly build" };
  const result = await h.run("update_thread", args);
  assert.equal(result.status, "succeeded"); assert.equal(result.previousTitle, "Build Fix"); assert.equal(result.title, "Nightly build");
  assert.deepEqual(h.world.updates, [{ threadId: "build", title: "Nightly build" }]);
  await h.reload(); assert.deepEqual(await h.run("update_thread", args), result); assert.equal(h.world.updates.length, 1);
});

test("update_thread can rename and select a same-provider model and reasoning for the next turn", async t => {
  const h = await fixture(); t.after(h.close); sourceEnvironment(h);
  const result = await h.run("update_thread", { thread_id: "build", title: "Astra build", provider: "Codex", model: "astra", reasoning: "xhigh" });
  assert.equal(result.status, "succeeded"); assert.equal(result.provider, "codex"); assert.equal(result.model, "gpt-6-astra"); assert.equal(result.reasoning, "xhigh"); assert.equal(result.executionApplies, "next_turn");
  assert.deepEqual(h.world.updates, [{ threadId: "build", title: "Astra build", model: "gpt-6-astra", reasoningLevel: "xhigh" }]);
  assert.equal(h.world.threads.get("build").status, "active");
  assert.deepEqual(h.harness.inspection.sdk.callsTo("providers.models")[0][0], { environmentId: "env_build", providerId: "codex" });
});

test("reasoning-only uses the thread's execution, and model-only clears unsupported sticky reasoning", async t => {
  const h = await fixture(); t.after(h.close); sourceEnvironment(h);
  const reasoning = await h.run("update_thread", { thread_id: "build", reasoning: "high" });
  assert.equal(reasoning.model, "worker"); assert.deepEqual(h.world.updates[0], { threadId: "build", reasoningLevel: "high" });
  const model = await h.run("update_thread", { thread_id: "build", model: "astra" }, h.later());
  assert.equal(model.status, "succeeded"); assert.equal(model.reasoningReset, true);
  assert.deepEqual(h.world.updates[1], { threadId: "build", model: "gpt-6-astra", reasoningLevel: null });
});

for (const args of [{ provider: "claude", model: "opus" }, { model: "opus" }]) test(`cross-provider update is rejected before renaming: ${JSON.stringify(args)}`, async t => {
  const h = await fixture(); t.after(h.close); sourceEnvironment(h);
  const result = await h.run("update_thread", { thread_id: "build", title: "Must not rename", ...args });
  assert.equal(result.status, "failed"); assert.match(result.error, /cannot switch providers/); assert.match(result.error, /handoff/);
  assert.equal(h.world.updates.length, 0); assert.equal(h.world.threads.get("build").title, "Build Fix"); assert.equal(h.world.spawns.length, 0);
});

test("invalid, unavailable and cross-routed execution updates do not mutate the title", async t => {
  const h = await fixture(); t.after(h.close); sourceEnvironment(h);
  for (const [i, args] of [{}, { model: "invented" }, { model: "astra", reasoning: "low", title: "No" }].entries()) {
    assert.equal((await h.run("update_thread", { thread_id: "build", ...args }, h.later(`invalid${i}`))).status, "failed");
  }
  h.harness.inspection.sdk.stub("providers.models", async () => ({ models: [{ id: "opus", model: "opus", displayName: "Opus", routeProviderId: "claude-code", supportedReasoningEfforts: [] }], modelLoadError: null }));
  assert.match((await h.run("update_thread", { thread_id: "build", model: "opus", title: "No" }, h.later("routed"))).error, /cannot switch providers/);
  h.harness.inspection.sdk.stub("providers.models", async () => ({ models: [], modelLoadError: { code: "offline" } }));
  assert.match((await h.run("update_thread", { thread_id: "build", model: "astra", title: "No" }, h.later("offline"))).error, /catalog could not load/);
  assert.equal(h.world.updates.length, 0);
});

test("handoff copies bounded root conversation context, reuses the worktree and persists its relationship", async t => {
  const h = await fixture(); t.after(h.close); sourceEnvironment(h);
  h.world.events.set("build", [sourceMessage(1, { type: "userMessage", content: [{ type: "text", text: "Keep the existing API." }] }),
    sourceMessage(2, { type: "agentMessage", text: "The parser is ready." }),
    sourceMessage(3, { type: "commandExecution", command: "private tool data" }),
    sourceMessage(4, { type: "agentMessage", parentToolCallId: "child", text: "Private child message" })]);
  const args = { ...handoffRequest, model: "astra", reasoning: "xhigh", handoff_context: "The user approved implementation only." };
  const result = await h.run("create_thread", args);
  assert.equal(result.status, "running"); assert.equal(result.workspace, "handoff"); assert.equal(result.model, "gpt-6-astra");
  assert.deepEqual(result.handoff, { sourceThreadId: "build", sourceTitle: "Build Fix", sourceSeqEnd: 4, contextMode: "recent_messages", messageCount: 2, truncated: false, hasSuppliedContext: true });
  const spawn = h.world.spawns[0]; assert.equal(spawn.prompt, undefined); assert.equal(spawn.parentThreadId, undefined); assert.equal(spawn.originKind, undefined);
  assert.deepEqual(spawn.environment, { type: "reuse", environmentId: "env_build" });
  assert.equal(spawn.input[0].visibility, "agent-only"); assert.match(spawn.input[0].text, /Keep the existing API/); assert.match(spawn.input[0].text, /The parser is ready/); assert.match(spawn.input[0].text, /approved implementation only/);
  assert.doesNotMatch(spawn.input[0].text, /private tool data|Private child message/);
  assert.deepEqual(spawn.input[1], { type: "text", text: handoffRequest.body, mentions: [] });
  assert.equal(h.world.stops.length, 0); assert.equal(spawn.visibility, "visible"); assert.equal(result.updates, "automatic");
  await h.reload(); assert.deepEqual(await h.run("create_thread", args), result); assert.equal(h.world.spawns.length, 1);
  const read = await h.run("read_threads", { thread_ids: [result.threadId], what: "status" });
  assert.deepEqual(read.threads[0].handoff, result.handoff);
});

test("handoff defaults to the source execution and machine and permits selecting a new provider", async t => {
  const h = await fixture(); t.after(h.close); sourceEnvironment(h, { hostId: "laptop" });
  h.harness.inspection.sdk.stub("projects.list", async () => [{ id: "proj_personal", kind: "personal", sources: [] }, { id: "app", name: "App", kind: "standard", sources: [{ hostId: "mac" }, { hostId: "laptop" }] }]);
  h.world.executions.set("build", { model: "gpt-6-astra", reasoningLevel: "xhigh", serviceTier: "fast", permissionMode: "accept-edits" });
  const inherited = await h.run("create_thread", handoffRequest);
  assert.equal(inherited.hostId, "laptop"); assert.equal(inherited.model, "gpt-6-astra"); assert.equal(inherited.reasoning, "xhigh");
  assert.equal(h.world.spawns[0].permissionMode, "accept-edits");
  assert.deepEqual(h.harness.inspection.sdk.callsTo("providers.models")[0][0], { environmentId: "env_build", providerId: "codex" });
  const switched = await h.run("create_thread", { ...handoffRequest, model: "opus", reasoning: "high" }, h.later());
  assert.equal(switched.provider, "claude-code"); assert.equal(switched.model, "claude-opus-5");
  assert.equal(h.world.spawns[1].serviceTier, "default"); assert.equal(h.world.spawns[1].permissionMode, "accept-edits");
});

for (const [sourceMode, profileMode, override, expected] of [
  ["auto", "inherit", undefined, "auto"],
  ["full", "accept-edits", undefined, "accept-edits"],
  ["accept-edits", "full", undefined, "accept-edits"],
  ["full", "inherit", "auto", "auto"],
  ["accept-edits", "inherit", "full", "full"],
] as const) test(`handoff permissions: source ${sourceMode}, profile ${profileMode}, override ${override}`, async t => {
  const h = await fixture(); t.after(h.close); sourceEnvironment(h);
  const settings = await readNamedWorkerSettings(h.bb);
  settings.profiles.find(p => p.name === settings.defaultProfile)!.permissionMode = profileMode;
  await h.bb.storage.kv.set(NAMED_WORKER_PROFILE_KEY, settings);
  h.world.executions.set("build", { model: "worker", reasoningLevel: "medium", serviceTier: "default", permissionMode: sourceMode });
  const result = await h.run("create_thread", { ...handoffRequest, ...(override ? { permission_mode: override, permission_confirmed: override === "full" } : {}) });
  assert.equal(result.status, "running");
  assert.equal(h.world.spawns[0].permissionMode, expected);
  assert.equal(result.permissionMode, expected);
});

test("handoffs require confirmation before a full permission override", async t => {
  const h = await fixture(); t.after(h.close); sourceEnvironment(h);
  const result = await h.run("create_thread", { ...handoffRequest, permission_mode: "full" });
  assert.match(result.error, /explicit confirmation/);
  assert.equal(h.world.spawns.length, 0);
});

for (const [extra, expected] of [
  [{ handoff_from_thread_id: "unseen" }, /unknown target ID/],
  [{ project_id: "docs" }, /source thread's project/],
  [{ workspace: "new_worktree" }, /omit workspace/],
  [{ reuse_thread_id: "build" }, /omit workspace/],
] as const) test(`handoff rejects invalid placement: ${JSON.stringify(extra)}`, async t => {
  const h = await fixture(); t.after(h.close); sourceEnvironment(h);
  await h.run("find_targets", { query: "" });
  const result = await h.run("create_thread", { ...handoffRequest, ...extra });
  assert.match(result.error, expected); assert.equal(h.world.spawns.length, 0);
});

test("handoff refuses an unavailable source and a conflicting machine before launch", async t => {
  const h = await fixture(); t.after(h.close); const source = sourceEnvironment(h);
  await h.run("find_targets", { query: "" });
  assert.match((await h.run("create_thread", { ...handoffRequest, host_id: "laptop" })).error, /source thread's machine/);
  source.environment.status = "pending";
  assert.match((await h.run("create_thread", handoffRequest, h.later())).error, /ready environment/);
  source.environment.status = "ready"; source.archivedAt = 1;
  assert.match((await h.run("create_thread", handoffRequest, h.later("archived"))).error, /unarchived/);
  assert.equal(h.world.spawns.length, 0);
});

test("handoff reports truncation and never retries an uncertain creation", async t => {
  const h = await fixture(); t.after(h.close); sourceEnvironment(h);
  h.world.events.set("build", Array.from({ length: 50 }, (_, n) => sourceMessage(n + 1, { type: "agentMessage", text: `${n}: ${"x".repeat(5000)}` })));
  h.world.spawn = async () => new Promise(() => {});
  const result = await h.run("create_thread", handoffRequest);
  assert.equal(result.status, "unknown"); assert.equal(result.handoff.truncated, true); assert.equal(result.handoff.sourceSeqEnd, 50);
  assert.ok(h.world.spawns[0].input[0].text.length < 14000);
  await h.reload(); assert.equal((await h.run("create_thread", handoffRequest)).status, "unknown"); assert.equal(h.world.spawns.length, 1);
});

test("handoff includes canonical user requests without provider echoes or agent-only and system input", async t => {
  const h = await fixture(); t.after(h.close); sourceEnvironment(h);
  const request = { id: "request", seq: 1, type: "client/turn/requested", scope: { kind: "thread" }, data: { initiator: "user", input: [{ type: "text", text: "Preserve the original API." }, { type: "text", text: "private seed", visibility: "agent-only" }, { type: "localFile", path: "/private" }] } };
  h.world.events.set("build", [request, sourceMessage(2, { type: "userMessage", content: [{ type: "text", text: "Preserve the original API." }] }), sourceMessage(3, { type: "agentMessage", text: "ACK" }), { ...request, id: "system", seq: 4, data: { initiator: "system", input: [{ type: "text", text: "private system request" }] } }]);
  const result = await h.run("create_thread", handoffRequest);
  assert.equal(result.status, "running"); assert.equal(result.handoff.messageCount, 2);
  const context = h.world.spawns[0].input[0].text;
  assert.equal(context.match(/Preserve the original API/g).length, 1);
  assert.doesNotMatch(context, /private seed|private system request|\/private/);
});

test("handoff refuses a source that moves environments during context preparation", async t => {
  const h = await fixture(); t.after(h.close); const source = sourceEnvironment(h);
  let reads = 0;
  h.world.get = async ({ threadId }) => { const thread = h.world.threads.get(threadId); return threadId === source.id && ++reads > 1 ? { ...thread, environmentId: "env_other" } : thread; };
  const result = await h.run("create_thread", handoffRequest);
  assert.match(result.error, /source changed/); assert.equal(h.world.spawns.length, 0);
});

test("spawned workers and handoffs seed voice provenance metadata on the new thread", async t => {
  const h = await fixture(); t.after(h.close);
  const receipt = await h.run("spawn_worker", worker);
  assert.equal(receipt.status, "running");
  const seed = h.world.spawns.at(-1).pluginMetadata;
  assert.deepEqual(seed, { version: 1, conversationId: "conversation", operationId: receipt.operationId, profileId: "investigate" });
  assert.deepEqual(readVoiceThreadMetadata(seed), seed);
  assert.equal(readVoiceThreadMetadata({ ...seed, conversationId: 5 }), null, "metadata is untrusted and validated on read");
  sourceEnvironment(h);
  await h.run("find_targets", { query: "" }, h.later("u2"));
  const handoff = await h.run("create_thread", handoffRequest, h.later("u3"));
  assert.equal(handoff.status, "running");
  assert.deepEqual(h.world.spawns.at(-1).pluginMetadata, { version: 1, conversationId: "conversation", operationId: handoff.operationId, profileId: readVoiceThreadMetadata(h.world.spawns.at(-1).pluginMetadata)!.profileId,
    handoff: { sourceThreadId: "build", contextBoundary: handoff.handoff.sourceSeqEnd } });
});

test("a cancelled queued message closes its operation, updates the task, and tells the caller once", async t => {
  const h = await fixture(); t.after(h.close);
  const spawned = await h.run("spawn_worker", worker); const workerId = spawned.threadId;
  h.world.send = async () => ({ delivery: "queued", queuedMessage: { id: "q1" } });
  const sent = await h.run("message_thread", { thread_id: workerId, body: "Also check the tests", mode: "normal" }, h.later("u2"));
  assert.equal(sent.status, "queued");
  await h.idle(workerId, "Working", 1);
  assert.equal(h.runtime.store.tasks().find(task => task.thread_id === workerId)!.follow_ups_queued, 1);
  const entry = { id: "q1", threadId: workerId, content: [{ type: "text", text: "Also check the tests", mentions: [] }] } as Any;
  h.world.threads.get(workerId).queuedMessageCount = 0; h.tick();
  await h.runtime.watches.event("message.cancelled", { entry });
  const operation = h.runtime.operations.get(sent.operationId)!;
  assert.equal(operation.status, "cancelled"); assert.ok(operation.completed_at);
  assert.equal(h.runtime.operations.receipt(operation).delivery, "cancelled");
  assert.equal(h.runtime.store.tasks().find(task => task.thread_id === workerId)!.follow_ups_queued, 0);
  const notices = h.runtime.store.inbox("conversation").filter(item => item.event_key === "cancelled:q1");
  assert.equal(notices.length, 1); assert.equal(notices[0].kind, "milestone"); assert.match(notices[0].detail, /message_cancelled/);
  await h.runtime.watches.event("message.cancelled", { entry });
  assert.equal(h.runtime.store.inbox("conversation").filter(item => item.event_key === "cancelled:q1").length, 1, "a repeated event adds nothing");
  await h.runtime.watches.event("message.cancelled", { entry: { ...entry, id: "someone-elses" } });
  assert.equal(h.runtime.store.inbox("conversation").filter(item => item.event_key.startsWith("cancelled:")).length, 1, "messages Ada did not send are not news");
});

test("unarchiving a watched thread drops stale archived news and restores the task", async t => {
  const h = await fixture(); t.after(h.close);
  const spawned = await h.run("spawn_worker", worker); const workerId = spawned.threadId;
  const thread = h.world.threads.get(workerId);
  h.tick(); thread.archivedAt = h.now(); thread.updatedAt = h.now();
  await h.runtime.watches.event("thread.archived", { thread });
  const archived = h.runtime.store.inbox("conversation").find(item => item.thread_id === workerId && item.kind === "archived")!;
  assert.equal(archived.status, "queued");
  assert.equal(h.runtime.store.watches().find(w => w.thread_id === workerId)?.state, "disabled");
  assert.equal(h.runtime.store.tasks().find(task => task.thread_id === workerId)!.status, "stopped");
  h.tick(); thread.archivedAt = null; thread.status = "idle"; thread.updatedAt = h.now(); h.world.outputs.set(workerId, "Finished");
  await h.runtime.watches.event("thread.unarchived", { thread });
  assert.equal(h.runtime.store.inbox("conversation").find(item => item.id === archived.id)!.status, "resolved", "the archived notice is no longer news");
  const restored = h.runtime.store.inbox("conversation").find(item => item.event_key === `unarchived:${thread.updatedAt}`)!;
  assert.equal(restored.kind, "milestone"); assert.match(restored.detail, /"event":"unarchived"/);
  assert.equal(h.runtime.store.tasks().find(task => task.thread_id === workerId)!.status, "turn_ended");
  await h.runtime.watches.event("thread.unarchived", { thread: { ...thread, id: "unwatched" } });
  assert.equal(h.runtime.store.inbox("conversation").filter(item => item.thread_id === "unwatched").length, 0);
});

test("lifecycle events rely on interaction.pending and re-read only the inbox's open prompts", async t => {
  const h = await fixture(); t.after(h.close); await h.watch();
  const approval = h.approval(); h.world.interactionLists = 0; h.world.interactionReads = 0;
  await h.idle("build", "Need a decision");
  assert.equal(h.world.interactionLists, 0, "a lifecycle event does not list interactions");
  assert.equal(h.runtime.store.inbox("conversation").filter(item => item.interaction_id).length, 0, "prompts arrive through interaction.pending");
  await h.runtime.watches.event("interaction.pending", { thread: h.world.threads.get("build"), interaction: approval as Any });
  const prompt = h.runtime.store.inbox("conversation").find(item => item.interaction_id === approval.id)!;
  assert.equal(prompt.status, "queued");
  approval.status = "resolved";
  await h.idle("build", "Decided");
  assert.equal(h.world.interactionLists, 0); assert.equal(h.world.interactionReads, 1, "only the open prompt is re-read");
  assert.equal(h.runtime.store.inbox("conversation").find(item => item.id === prompt.id)!.status, "resolved");
  await h.restart();
  assert.ok(h.world.interactionLists > 0, "startup and reconnect still read the full list");
});

test("delivery reconciliation reads the latest 200 events in pages BB accepts", async t => {
  const h = await fixture(); t.after(h.close);
  h.world.send = async () => new Promise(() => {});
  const sent = await h.run("message_thread", message);
  assert.equal(sent.status, "unknown");
  const body = "Check the build\nSpoken request: Please check the build";
  const events = Array.from({ length: 250 }, (_, n) => ({ id: `e${n + 1}`, threadId: "build", scope: { kind: "thread" }, seq: n + 1, type: "item/completed", createdAt: h.now() + n,
    data: { item: { id: `item-${n + 1}`, type: "userMessage", content: [{ type: "text", text: n === 59 ? body : `noise ${n}` }] } } }));
  h.world.events.set("build", events);
  await h.runtime.watches.reconcileUnknown("build");
  assert.equal(h.runtime.operations.get(sent.operationId)!.status, "running", "the match in a later page is found");
});

test("unrelated lifecycle and message events skip storage, SDK reads and queued work", async t => {
  const h = await fixture(); t.after(h.close); await h.watch();
  let release!: () => void;
  const barrier = h.runtime.watches.serial("build", () => new Promise<void>(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  const prepare = t.mock.method(h.db, "prepare");
  h.world.get = async () => { throw new Error("unrelated SDK read"); };
  const thread = makeThreadResponse({ id: "elsewhere", parentThreadId: "unrelated" });
  try {
    await h.runtime.watches.event("thread.archived", { thread });
    await h.runtime.watches.event("message.cancelled", { entry: { threadId: thread.id } as Any });
    assert.equal(prepare.mock.callCount(), 0);
  } finally { release(); await barrier; }
});

test("follows grandchildren present at subscription and descendants announced concurrently", async t => {
  const h = await fixture(); t.after(h.close);
  const child = (id: string, parentThreadId: string) => {
    const thread = makeThreadResponse({ id, parentThreadId, status: "active", projectId: "app" });
    h.world.threads.set(id, thread);
    return thread;
  };
  child("middle", "build"); child("leaf", "middle");
  await h.watch();
  await h.idle("leaf", "Existing grandchild");
  const parent = child("new-middle", "build"); child("new-leaf", parent.id);
  await Promise.all([
    h.runtime.watches.event("thread.created", { thread: parent }),
    h.idle("new-leaf", "Concurrent grandchild"),
  ]);
  assert.deepEqual(h.runtime.store.inbox("conversation").map(item => item.thread_id).sort(), ["leaf", "new-leaf"]);
});
