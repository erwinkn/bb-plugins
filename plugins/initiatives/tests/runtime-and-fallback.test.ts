import { expect, test } from "vitest";
import { holdWake } from "../server/runtime";
import { classifyReviewerFailure, outageResetAt } from "../server/reviewer";
test("only system wakes for members with background jobs wait", () => {
  for (const source of ["system", "user", "agent", "mixed"])
    for (const member of [true, false])
      for (const job of [true, false])
        expect(holdWake(source, member, job).action).toBe(
          source === "system" && member && job ? "wait" : "proceed",
        );
});
test("quota and unavailable errors switch profiles until the blocked window ends", () => {
  expect(classifyReviewerFailure(null, "model_not_found")?.reason).toBe("unavailable");
  expect(classifyReviewerFailure({ category: "rate-limit", providerCode: null }, "429", true)?.reason).toBe(
    "quota",
  );
  expect(classifyReviewerFailure(null, "rate limit per minute")).toBeNull();
  expect(outageResetAt(null, 7000, 1000)).toBe(7000);
});
import { runtime } from "../server/runtime";
import { Context } from "../server/context";
import { harness } from "./helpers";
import { vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
test("dispatch observes a job started after a sweep and reconciles queues and native children", async () => {
  const h = harness(),
    events = new Map(),
    hooks = new Map();
  const scan = vi.fn(async () => new Map<string, number>()),
    recheck = vi.fn(async () => {});
  const bb = {
    sdk: h.life.sdk,
    log: { warn: vi.fn() },
    events: { on: (n: string, f: unknown) => events.set(n, f) },
    experimental_hooks: { on: (n: string, f: unknown) => hooks.set(n, f), recheck },
  } as unknown as BbPluginApi;
  const rt = runtime(bb, h.life, h.github, () => {}, scan);
  try {
    const id = await h.create();
    const w = await h.life.spawn(id, { label: "Worker", text: "Build", purpose: "Test" }, "lead");
    const notice = {
      initiator: "system",
      thread: { id: w.threadId },
      queuedMessages: [
        { systemNotice: { kind: "child-completed", subject: { kind: "thread", threadId: "child" } } },
      ],
    };
    await rt.sweep();
    scan.mockResolvedValueOnce(new Map([["child", Date.now()]]));
    const hook = hooks.get("message.dispatch");
    expect(await hook({ ...notice, thread: { id: "unmanaged" } })).toMatchObject({ action: "proceed" });
    expect(await hook(notice)).toMatchObject({ action: "wait" });
    await rt.sweep();
    expect(recheck).toHaveBeenCalledWith("message.dispatch");
    const child = {
      id: "child",
      parentThreadId: w.threadId,
      projectId: "repo",
      title: "Audit",
      createdAt: Date.now(),
    };
    await events.get("thread.active")({ thread: child });
    expect(new Context(h.reads).membership(w.threadId)?.review).toMatchObject({ ref: "child", phase: "running" });
    await events.get("thread.archived")({ thread: child });
    expect(new Context(h.reads).membership(w.threadId)?.review).toBeNull();
    expect(
      JSON.parse(String(h.db.prepare("select ended from project_nested_threads").pluck().get())),
    ).toMatchObject({ archived: true });
    for (const [event, state] of [
      ["message.dispatched", "running"],
      ["message.cancelled", "cancelled"],
    ]) {
      h.db.prepare("update assignments set state='queued',queued_message_id='q'").run();
      await events.get(event)({ entry: { id: "q" } });
      expect(h.db.prepare("select state,queued_message_id from assignments").get()).toEqual({
        state,
        queued_message_id: null,
      });
    }
    await events.get("thread.deleted")({ thread: { id: w.threadId } });
    expect(h.life.member(w.threadId)).toBeUndefined();
  } finally {
    rt.dispose();
    h.db.close();
  }
});
test("an untitled acp-fx review failing on a blocked quota reruns once on Antigravity and records outage", async () => {
  const h = harness(), events = new Map(), until = Date.now() + 600000;
  const review = { id: "review", createdAt: Date.now(), parentThreadId: "thr_1", projectId: "repo", title: "Audit", providerId: "acp-fx", archivedAt: null };
  const sdk = h.life.sdk, prompt = [{ type: "text", text: "Review changes", mentions: [] }];
  const list = vi.fn(async ({ types }: { types: string[] }) =>
    types[0] === "client/turn/requested" ? [{ seq: 1, data: { input: prompt } }]
      : types[0] === "provider/error" ? [{ seq: 2, data: { detail: "usage limit reached", willRetry: false } }] : [],
  );
  Object.assign(sdk.threads, { defaultExecutionOptions: vi.fn(async () => ({ model: "gemini-4-neon" })), events: { list } });
  const bb = { sdk, log: { warn: vi.fn() }, events: { on: (n: string, f: unknown) => events.set(n, f) }, experimental_hooks: { on: vi.fn() } } as unknown as BbPluginApi;
  const rt = runtime(bb, h.life, h.github, () => {});
  try {
    const id = await h.create();
    await h.life.spawn(id, { label: "Worker", text: "Build", purpose: "Test" }, "lead");
    h.threads.get.mockResolvedValue(review as never);
    await events.get("turn.failed")({
      threadId: review.id,
      rateLimits: { providerId: "acp-fx", status: "blocked", windows: [{ status: "ok", resetsAtMs: until + 10000000 }, { status: "blocked", resetsAtMs: until }] },
    });
    await events.get("thread.failed")({ thread: review, error: "Provider error" });
    expect(h.threads.spawn).toHaveBeenCalledTimes(2);
    expect(h.threads.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "acp-antigravity", model: "gemini-4-neon", input: prompt }));
    expect(h.threads.send).toHaveBeenCalledWith(expect.objectContaining({ input: [expect.objectContaining({ text: expect.stringContaining("acp-antigravity/gemini-4-neon") })] }));
    expect(h.life.outages.get("acp-fx/gemini-4-neon")).toBe(until);
  } finally { rt.dispose(); h.db.close(); }
});
import { DEFAULT_PROFILES, PROFILE_ROLE_LABELS, canonicalWorkerKind, profileSchema, workerKindSchema } from "../shared/types";
import { formatReviewerGuidance, isTargetHostLocal, modelFamily, resolveReviewerPair, runtimeFallbackTarget } from "../server/reviewer";
import { registerTools } from "../server/tools";
import type { Drives } from "../server/drive";
test("FX->AGY routing, remote host fallback, spawn throw retry, coordinator pinning and philosopher alias", async () => {
  const h = harness();
  const fxOk = { installed: true, accounts: [{ enabled: true, signedIn: true, cooldownUntil: null }] };
  const fxCooling = { installed: true, accounts: [{ enabled: true, signedIn: true, cooldownUntil: Date.now() + 60_000 }] };
  let fxReply: unknown = fxOk;
  h.rpc.mockImplementation(async (arg: { pluginId?: string }) => (arg.pluginId === "provider-fx" ? fxReply : { scope: "ok" }));
  const hosts = [
    { id: "host_1", name: "Linux", type: "persistent", route: null, machineProviderId: null },
    { id: "host_remote", name: "Mac", type: "persistent", route: { relay: true }, machineProviderId: "manual" },
  ];
  (h.life.sdk.hosts.list as ReturnType<typeof vi.fn>).mockResolvedValue(hosts);
  (h.life.sdk.projects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
    id: "repo",
    sources: [{ hostId: "host_1", isDefault: true, path: "/repo" }, { hostId: "host_remote", isDefault: false, path: "/mac" }],
  });
  try {
    expect(DEFAULT_PROFILES.coordinator.providerId).toBe("acp-antigravity");
    expect(DEFAULT_PROFILES.implementation).toMatchObject({ providerId: "acp-fx", model: "gemini-4-neon" });
    expect(DEFAULT_PROFILES.philosopher).toMatchObject({ providerId: "codex", model: "gpt-6.3-astra" });
    expect(profileSchema.parse({ providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "persistent" }).reasoningLevel).toBe("persistent");
    expect(PROFILE_ROLE_LABELS.philosopher).toBe("Senior worker");
    expect(workerKindSchema.parse("philosopher")).toBe("philosopher");
    expect(canonicalWorkerKind("philosopher")).toBe("senior");
    // Coordinator stays on Antigravity even when FX pool is healthy.
    const created = await h.life.create({ action: "create", name: "New", objective: "Ship", memberProjectIds: ["repo"], coordinator: { kind: "new" } });
    expect(h.threads.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "acp-antigravity", model: "gemini-4-neon" }));
    const id = created.project.id, lead = created.project.coordinatorThreadId as string;
    // Healthy FX on local host uses acp-fx.
    await h.life.spawn(id, { label: "W-fx", purpose: "Work", text: "Do it" }, lead);
    expect(h.threads.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "acp-fx", model: "gemini-4-neon" }));
    // Remote host routes acp-fx -> acp-antigravity even while FX pool is healthy.
    await h.life.spawn(id, { label: "W-mac", purpose: "Mac", text: "Mac work", host: "Mac" }, lead);
    expect(h.threads.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "acp-antigravity", model: "gemini-4-neon" }));
    // Cooling-down FX pool routes to acp-antigravity.
    fxReply = fxCooling;
    await h.life.spawn(id, { label: "W-cool", purpose: "Cool", text: "Cool work" }, lead);
    expect(h.threads.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "acp-antigravity", model: "gemini-4-neon" }));
    // Spawn throw on acp-fx disables fx during retry so configure matches brief; double-throw restores fxPoolReady.
    fxReply = fxOk;
    let fxDuringRetry: boolean | undefined;
    h.threads.spawn.mockRejectedValueOnce(Error("acp-fx unavailable")).mockImplementationOnce(async (c: { projectId: string }) => {
      fxDuringRetry = h.life.fxAvailable("gemini-4-neon");
      return { id: "thr_retry", projectId: c.projectId, environmentId: "env" };
    });
    const retried = await h.life.spawn(id, { label: "W-retry", purpose: "Retry", text: "Retry" }, lead);
    expect(fxDuringRetry).toBe(false);
    expect(h.db.prepare("select provider_id,model from workers where thread_id=?").get(retried.threadId)).toEqual({ provider_id: "acp-antigravity", model: "gemini-4-neon" });
    expect(JSON.parse(String(h.db.prepare("select profile from assignments where thread_id=?").pluck().get(retried.threadId)))).toMatchObject({ providerId: "acp-antigravity" });
    h.threads.spawn.mockRejectedValueOnce(Error("disk")).mockRejectedValueOnce(Error("disk"));
    await expect(h.life.spawn(id, { label: "W-err", purpose: "Err", text: "Err" }, lead)).rejects.toThrow("disk");
    expect(h.life.fxPoolReady()).toBe(true);
    // Empty/unknown host fails closed to acp-antigravity; nullable DB columns return null from workerModel.
    expect(isTargetHostLocal([], "host_1")).toBe(false);
    expect(isTargetHostLocal(hosts, undefined)).toBe(false);
    expect(isTargetHostLocal(hosts, "host_unknown")).toBe(false);
    (h.life.sdk.hosts.list as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    await h.life.spawn(id, { label: "W-nohost", purpose: "NoHost", text: "NoHost" }, lead);
    expect(h.threads.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "acp-antigravity" }));
    h.db.prepare("update workers set provider_id=null,model=null where thread_id=?").run(retried.threadId);
    expect(h.life.workerModel(retried.threadId)).toBeNull();
    // Legacy philosopher & senior both spawn GPT-6.3 Astra and store kind='senior'.
    const leg = await h.life.spawn(id, { label: "W-phil", purpose: "Arch", text: "Design", kind: "philosopher" }, lead);
    expect(h.threads.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "codex", model: "gpt-6.3-astra" }));
    expect(h.db.prepare("select kind from workers where thread_id=?").pluck().get(leg.threadId)).toBe("senior");
    // Handover keeps coordinator on Antigravity.
    await h.life.manage(id, { action: "handover", note: "Next" });
    expect(h.threads.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "acp-antigravity", model: "gemini-4-neon" }));
  } finally { h.db.close(); }
});
test("model-aware review pairing and runtime fallback enforce Neon-only rule and Codex self-review", async () => {
  const h = harness(), events = new Map();
  const sdk = h.life.sdk, prompt = [{ type: "text", text: "Review", mentions: [] }];
  Object.assign(sdk.threads, {
    defaultExecutionOptions: vi.fn(async () => ({ model: "gemini-4-neon" })),
    events: {
      list: vi.fn(async ({ types }: { types: string[] }) =>
        types[0] === "client/turn/requested" ? [{ seq: 1, data: { input: prompt } }]
          : types[0] === "provider/error" ? [{ seq: 2, data: { detail: "usage limit reached", willRetry: false } }] : [],
      ),
    },
  });
  const configure = vi.fn();
  const bb = {
    sdk, log: { warn: vi.fn() },
    events: { on: (n: string, f: unknown) => events.set(n, f) },
    experimental_hooks: { on: vi.fn() },
    agents: { registerTool: vi.fn(), configure },
  } as unknown as BbPluginApi;
  registerTools(bb, h.actions, { indexLine: () => "" } as unknown as Drives);
  const rt = runtime(bb, h.life, h.github, () => {});
  try {
    expect(modelFamily("acp-fx", "gemini-4-neon")).toBe("gemini");
    expect(modelFamily("acp-antigravity", "claude-opus-5-5")).toBe("claude");
    expect(modelFamily("claude-code", "claude-opus-5-5")).toBe("claude");
    expect(modelFamily("codex", "gpt-6.3-astra")).toBe("codex");
    // Bounce guard: never fall back to a provider already in outages.
    expect(runtimeFallbackTarget({ providerId: "acp-fx", model: "gemini-4-neon" }, { providerId: "acp-fx", model: "gemini-4-neon" }, DEFAULT_PROFILES, () => true, (p) => p.providerId === "acp-antigravity")).toBeNull();
    const claudePolicy = {
      ...DEFAULT_PROFILES,
      reviewer: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" as const },
      reviewFallback: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" as const },
    };
    // Neon worker overrides non-Gemini reviewer/fallback to Neon only, and omits identical fallback when FX unavailable.
    expect(resolveReviewerPair({ providerId: "acp-fx", model: "gemini-4-neon" }, claudePolicy, { fxAvailable: () => true, isOut: () => false }))
      .toMatchObject({ mode: "gemini-only", primary: { providerId: "acp-fx", model: "gemini-4-neon" }, fallback: { providerId: "acp-antigravity", model: "gemini-4-neon" } });
    const neonNoFx = formatReviewerGuidance({ providerId: "acp-antigravity", model: "gemini-4-neon" }, claudePolicy, { fxAvailable: () => false, isOut: () => false });
    expect(neonNoFx).toContain("Review with Gemini 4 Neon only");
    expect(neonNoFx).not.toContain("claude-opus");
    expect(neonNoFx).not.toContain("Fallback reviewer command");
    // Codex worker gets self-review policy + optional Neon second opinion.
    const codexGuide = formatReviewerGuidance({ providerId: "codex", model: "gpt-6.3-astra" }, DEFAULT_PROFILES, { fxAvailable: () => true, isOut: () => false });
    expect(codexGuide).toContain("Self-review thoroughly before reporting");
    expect(codexGuide).toContain("'acp-fx' '--model' 'gemini-4-neon'");
    expect(codexGuide).not.toContain("Reviewer command");
    // Live Initiative with Claude fallback configured: Neon worker's AGY reviewer NEVER falls back to Claude; Claude worker's AGY reviewer DOES.
    const id = await h.create();
    await h.life.manage(id, { action: "edit", profiles: { reviewFallback: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" } } });
    const wNeon = await h.life.spawn(id, { label: "Neon", purpose: "Core", text: "Work" }, "lead");
    const wUi = await h.life.spawn(id, { label: "Fast", purpose: "Copy", text: "Tweak", kind: "fast" }, "lead");
    const wAstraUi = await h.life.spawn(id, { label: "UI", purpose: "UI", text: "Style", kind: "ui" }, "lead");
    const wSenior = await h.life.spawn(id, { label: "Senior", purpose: "Arch", text: "Arch", kind: "senior" }, "lead");
    const cfg = configure.mock.calls[0][0];
    expect(cfg({ thread: { id: wNeon.threadId } }).instructions).toContain("Review with Gemini 4 Neon only");
    expect(cfg({ thread: { id: wUi.threadId } }).instructions).toContain("claude-opus-5-5");
    expect(cfg({ thread: { id: wSenior.threadId } }).instructions).toContain("Self-review thoroughly before reporting");
    expect(cfg({ thread: { id: wAstraUi.threadId } }).instructions).toContain("Self-review thoroughly before reporting");
    const before = h.threads.spawn.mock.calls.length;
    const neonRev = { id: "rev_neon", createdAt: Date.now(), parentThreadId: wNeon.threadId, projectId: "repo", title: "R1", providerId: "acp-antigravity", archivedAt: null };
    h.threads.get.mockResolvedValueOnce(neonRev as never);
    await events.get("turn.failed")({ threadId: neonRev.id, rateLimits: { status: "blocked", windows: [{ status: "blocked", resetsAtMs: Date.now() + 60_000 }] } });
    expect(h.threads.spawn).toHaveBeenCalledTimes(before); // Neon refused fallback to Claude!
    const uiRev = { id: "rev_ui", createdAt: Date.now(), parentThreadId: wUi.threadId, projectId: "repo", title: "R2", providerId: "acp-antigravity", archivedAt: null };
    h.threads.get.mockResolvedValueOnce(uiRev as never);
    await events.get("turn.failed")({ threadId: uiRev.id, rateLimits: { status: "blocked", windows: [{ status: "blocked", resetsAtMs: Date.now() + 60_000 }] } });
    expect(h.threads.spawn).toHaveBeenCalledTimes(before + 1);
    expect(h.threads.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "claude-code", model: "claude-opus-5-5" }));
    // Bounce guard: while AGY is in outages from uiRev above, fxRev does not bounce back onto AGY.
    const fxHealthy = { installed: true, accounts: [{ enabled: true, signedIn: true, cooldownUntil: null }] };
    const fxEmpty = { installed: true, accounts: [] };
    let fxState: unknown = fxHealthy;
    h.rpc.mockImplementation(async (arg: { pluginId?: string }) => (arg.pluginId === "provider-fx" ? fxState : { scope: "ok" }));
    const fxRev = { id: "rev_fx1", createdAt: Date.now(), parentThreadId: wNeon.threadId, projectId: "repo", title: "R3", providerId: "acp-fx", archivedAt: null };
    h.threads.get.mockResolvedValue(fxRev as never);
    const n0 = h.threads.spawn.mock.calls.length;
    await events.get("thread.failed")({ thread: fxRev, error: "usage limit reached" });
    expect(h.threads.spawn).toHaveBeenCalledTimes(n0);
    h.life.clearOutage("acp-antigravity/gemini-4-neon");
    // Single-account FX failure keeps pool healthy on turn.failed (no outage), falls back on thread.failed, and clears quota outage on recovery while keeping model_not_found outage.
    await events.get("turn.failed")({ threadId: fxRev.id, rateLimits: { providerId: "acp-fx", status: "blocked", windows: [{ status: "blocked", resetsAtMs: Date.now() + 60_000 }] } });
    expect(h.threads.spawn).toHaveBeenCalledTimes(n0);
    expect(h.life.outages.has("acp-fx/gemini-4-neon")).toBe(false);
    await events.get("thread.failed")({ thread: fxRev, error: "usage limit reached" });
    expect(h.threads.spawn).toHaveBeenCalledTimes(n0 + 1);
    expect(h.life.outages.has("acp-fx/gemini-4-neon")).toBe(false);
    fxState = fxEmpty;
    const fxRev2 = { ...fxRev, id: "rev_fx2" };
    h.threads.get.mockResolvedValue(fxRev2 as never);
    await events.get("turn.failed")({ threadId: fxRev2.id, errorInfo: { category: "unauthorized", providerCode: null } });
    expect(h.life.outages.has("acp-fx/gemini-4-neon")).toBe(true);
    fxState = fxHealthy;
    await h.life.refreshFxAvailability();
    expect(h.life.outages.has("acp-fx/gemini-4-neon")).toBe(false);
    const fxRev3 = { ...fxRev, id: "rev_fx3" };
    h.threads.get.mockResolvedValue(fxRev3 as never);
    await events.get("turn.failed")({ threadId: fxRev3.id, errorInfo: { category: "bad-request", providerCode: "model_not_found" } });
    expect(h.life.outages.has("acp-fx/gemini-4-neon")).toBe(true);
    await h.life.refreshFxAvailability();
    expect(h.life.outages.has("acp-fx/gemini-4-neon")).toBe(true);
  } finally { rt.dispose(); h.db.close(); }
});
test("child pages open for every thread the Threads tab lists, and only those", async () => {
  const h = harness();
  const bb = { sdk: h.life.sdk, log: { warn: vi.fn() }, events: { on: vi.fn() }, experimental_hooks: { on: vi.fn() } } as unknown as BbPluginApi;
  const rt = runtime(bb, h.life, h.github, () => {});
  try {
    const id = await h.create();
    const w = await h.life.spawn(id, { label: "Worker", text: "Build", purpose: "Test" }, "lead");
    const worker = String((w as { threadId?: string }).threadId ?? h.db.prepare("select thread_id from workers").pluck().get());
    h.db.prepare("update workers set user_stopped=1").run();
    h.db.prepare("insert into project_threads(project_id,op_id,thread_id,label,state,created_at) values(?,?,?,?,?,?)").run(id, "op", "talk", "Talk", "active", 1);
    for (const t of ["lead", worker, "talk"]) expect(rt.childPage(id, t, 0)).toMatchObject({ rows: [] });
    expect(() => rt.childPage(id, "stranger", 0)).toThrow("Thread outside Initiative");
  } finally { rt.dispose(); h.db.close(); }
});
