import fs from "node:fs/promises";
import path from "node:path";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountSchema, statusReportSchema } from "./contracts.js";
import {
  createAccountPoolPlugin,
  type AccountPoolPluginOptions,
} from "./server.js";
import { fakeClock } from "./testing/fake-clock.js";

type Host = ReturnType<typeof createFakePluginHost>;

const UPSTREAM = "https://upstream.example";
const EMPTY_USAGE_URL = "data:application/json,{}";
const MINUTE = 60_000;
const SESSION = "6f1d3c1e-1111-4111-8111-111111111111";
const CONTEXT_ROUTE = "http://127.0.0.1:38886/api/v1/plugins/initiatives/http/context/v1/thread";
const QUOTA_HEADERS = {
  "anthropic-ratelimit-unified-7d-utilization": "0.10",
  "anthropic-ratelimit-unified-7d-status": "allowed",
};
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function nativeBody(
  ttl: "5m" | "1h" = "5m",
  turn = "first turn",
  model = "claude-opus-5-5",
  session = SESSION,
): string {
  const cacheControl =
    ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
  return JSON.stringify({
    model,
    max_tokens: 32_000,
    stream: true,
    thinking: { type: "adaptive" },
    system: [{ type: "text", text: "system", cache_control: cacheControl }],
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: turn, cache_control: cacheControl }],
      },
    ],
    metadata: {
      user_id: JSON.stringify({
        device_id: "d",
        account_uuid: "11111111-1111-4111-8111-111111111111",
        session_id: session,
      }),
    },
  });
}

function sseResponse(): Response {
  const start = {
    type: "message_start",
    message: {
      id: "msg",
      model: "claude-opus-5-5",
      usage: {
        input_tokens: 4,
        cache_read_input_tokens: 80_000,
        cache_creation_input_tokens: 20_000,
        cache_creation: { ephemeral_5m_input_tokens: 20_000, ephemeral_1h_input_tokens: 0 },
        output_tokens: 1,
      },
    },
  };
  return new Response(
    `event: message_start\ndata: ${JSON.stringify(start)}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
    { headers: { "content-type": "text/event-stream", ...QUOTA_HEADERS } },
  );
}

// What the ChatGPT Codex backend streams: no content-type, usage in response.completed.
function codexSseResponse(): Response {
  const completed = {
    type: "response.completed",
    response: { id: "resp", usage: { input_tokens: 1_000, input_tokens_details: { cached_tokens: 800 }, output_tokens: 20 } },
  };
  return new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`);
}

interface VendorCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}


function vendor() {
  const native: VendorCall[] = [];
  const refreshes: string[] = [];
  // When set, a native request waits on it before the vendor answers, so tests can overlap requests.
  const control: { holdNative: ((body: Record<string, unknown>) => Promise<void> | null) | null } = {
    holdNative: null,
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === EMPTY_USAGE_URL) return Response.json({});
    if (url.includes("/oauth/token")) {
      refreshes.push(url);
      return Response.json({ access_token: "refreshed", expires_in: 3600 });
    }
    const request = new Request(input, init);
    const bytes = Buffer.from(await request.arrayBuffer());
    const body = JSON.parse(
      String(request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes),
    ) as Record<string, unknown>;
    const call = { url, headers: Object.fromEntries(request.headers), body };
    native.push(call);
    await control.holdNative?.(body);
    return url.endsWith("/responses") ? codexSseResponse() : sseResponse();
  };
  return { native, refreshes, fetch, control };
}

type Membership = Record<string, unknown> | null;

// The Initiatives route answers only its exact v1 path; anything else gets BB's own 404 (no version).
// A context value may be a list, consumed one read at a time (the last one repeats).
function projects(contexts: Record<string, Membership | Membership[]>) {
  const reads: Array<{ url: string; token: string | null }> = [];
  const served = new Map<string, number>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    reads.push({ url: String(input), token: new Headers(init?.headers).get("x-bb-plugin-token") });
    if (`${url.origin}${url.pathname}` !== CONTEXT_ROUTE)
      return Response.json({ ok: false, error: "plugin \"projects\" has no GET route" }, { status: 404 });
    const threadId = url.searchParams.get("threadId") ?? "";
    const entry = contexts[threadId];
    const count = served.get(threadId) ?? 0;
    served.set(threadId, count + 1);
    const membership = Array.isArray(entry)
      ? (entry[Math.min(count, entry.length - 1)] ?? null)
      : (entry ?? null);
    return Response.json({ version: 1, threadId, observedAt: 1, membership });
  };
  return { reads, fetch };
}

function assignment(phase: string, ref = "A1") {
  return {
    ref, tasks: ["T1"], role: "work", access: "write", route: "fresh", phase, state: phase,
    cancelRequested: false, outcome: null, reportVersion: null, reportedAt: null,
    updatedAt: 1791189116571, briefChars: 10, handoff: false,
  };
}

function membership(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    initiativeId: "prj_1", initiativeName: "bb-plugins", archived: false, paused: false,
    coordinator: { threadId: "thr_coord", generation: 1 }, kind: "coordinator", role: "coordinator",
    worker: null, generation: 1, currentGeneration: 1, state: "active", former: false,
    retired: false, stopped: false, parent: null, assignment: null, next: null,
    ...overrides,
  };
}

const COORDINATOR = membership();
const WORKER = (phase: string, overrides: Record<string, unknown> = {}) =>
  membership({
    kind: "worker", role: "work", worker: "W1", parent: { forkedFrom: null, nativeParent: true },
    assignment: assignment(phase), ...overrides,
  });

async function fixture(args: {
  seed?: Record<string, unknown>;
  contexts?: Record<string, Membership | Membership[]>;
  accounts?: number;
  // BB's provider session per thread, as its latest thread/identity event reports it.
  sessions?: Record<string, string>;
  // Also add one Codex account.
  codex?: boolean;
} = {}) {
  const sessions = new Map(Object.entries(args.sessions ?? { thr_coord: SESSION }));
  const calls = { listRunning: 0 };
  const start = Date.now();
  const clock = fakeClock(start);
  const upstream = vendor();
  const projectContext = projects(args.contexts ?? { thr_coord: COORDINATOR });
  const dataDir = await mkdtemp(path.join(tmpdir(), "bb-session-routing-"));
  const host = createFakePluginHost({
    pluginId: "account-pool-local",
    dataDir,
    sdk: {
      hosts: { list: async () => [{ id: "host-one", name: "One" }] },
      system: { providerStates: async () => ({ providers: [] }) },
      plugins: {
        list: async () => ({
          plugins: [
            { id: "account-pool-local", enabled: true },
            { id: "initiatives", enabled: true, status: "running" },
          ],
        }),
        token: async ({ pluginId }: { pluginId: string }) => ({ token: `${pluginId}-token` }),
      },
      threads: {
        events: {
          list: async ({ threadId, types }: { threadId: string; types?: string[] }) => {
            const session = sessions.get(threadId);
            if (session === undefined || !types?.includes("thread/identity")) return [];
            return [
              {
                id: "evt_1",
                seq: 17,
                type: "thread/identity",
                createdAt: start,
                threadId,
                scope: { kind: "thread" },
                data: { threadId, providerThreadId: session },
              },
            ];
          },
        },
        list: async () => [...sessions.keys()].map((id) => ({ id })),
        listRunning: async () => {
          calls.listRunning += 1;
          return [...sessions.keys()].map((id) => ({ id, hostId: "host-one" }));
        },
        get: async ({ threadId }: { threadId: string }) => ({
          id: threadId,
          projectId: "project-one",
          environmentId: "env-one",
        }),
      },
    } as never,
  });
  await host.bb.storage.kv.set("config", {
    anthropicUpstreamBaseUrl: UPSTREAM,
    codexUpstreamBaseUrl: UPSTREAM,
  });
  for (const [key, value] of Object.entries(args.seed ?? {}))
    await host.bb.storage.kv.set(key, value);
  const options: AccountPoolPluginOptions = {
    fetch: upstream.fetch,
    now: clock.now,
    sessionTimers: clock.timers,
    projectsFetch: projectContext.fetch,
    usageUrl: EMPTY_USAGE_URL,
    refreshUrl: `${UPSTREAM}/oauth/token`,
    importCredentials: async () => ({
      accessToken: "oauth-access",
      refreshToken: "oauth-refresh",
      expiresAt: start + 24 * 60 * MINUTE,
      subscriptionType: "max",
      rateLimitTier: "max_5x",
      email: "pool@example.com",
      accountUuid: "11111111-1111-4111-8111-111111111111",
    }),
    codexUsageUrl: EMPTY_USAGE_URL,
    codexRefreshUrl: `${UPSTREAM}/oauth/token`,
    importCodexCredentials: async () => ({
      accessToken: "codex-access",
      refreshToken: "codex-refresh",
      idToken: null,
      accountId: "chatgpt-account",
      email: "codex@example.com",
      expiresAt: start + 24 * 60 * MINUTE,
    }),
  };
  await createAccountPoolPlugin(options)(host.bb);
  if (args.codex)
    await host.harness.behavior.callRpc("account.add", {
      provider: "codex",
      source: { kind: "import" },
      label: "codex account",
      priority: 100,
    });
  for (let index = 0; index < (args.accounts ?? 1); index += 1)
    await host.harness.behavior.callRpc("account.add", {
      provider: "claude",
      source: { kind: "import" },
      label: `account ${index}`,
      priority: 100 + index,
    });
  const service = host.harness.behavior.runService("hub");
  await vi.waitFor(async () => {
    const result = await host.harness.behavior.runCli(["status", "--json"]);
    expect(statusReportSchema.parse(JSON.parse(result.stdout)).accepting).toBe(true);
  });
  const stop = async () => {
    service.controller.abort();
    await service.done;
  };
  cleanups.push(async () => {
    await stop();
    await host.harness.lifecycle.dispose();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  return {
    host,
    clock,
    upstream,
    projectReads: projectContext.reads,
    stop,
    calls,
  };
}

async function codexRequest(host: Host, session: string, bareToken = false): Promise<number> {
  const entries = await host.harness.behavior.resolveProviderEnv("codex", {
    threadId: "thr_codex",
    projectId: "project-one",
    hostId: "host-one",
  });
  const token = entries.find((entry) => entry.name === "CODEX_POOL_AUTH_TOKEN")?.value;
  if (typeof token !== "string") throw new Error("no Codex token");
  const response = await host.harness.behavior.fetchHttp("POST", "/v1/responses", {
    headers: {
      authorization: `Bearer ${bareToken ? token.split(";")[0] : token}`,
      "content-type": "application/json",
      "content-encoding": "zstd",
      "thread-id": session,
      "x-codex-turn-metadata": JSON.stringify({ thread_id: session, request_kind: "turn", model: "gpt-6.1-sol" }),
    },
    body: zstdCompressSync(JSON.stringify({ model: "gpt-6.1-sol", stream: true, input: [] })),
  });
  await response.text();
  return response.status;
}

async function env(host: Host, threadId = "thr_coord") {
  return host.harness.behavior.resolveProviderEnv("claude-code", {
    threadId,
    projectId: "project-one",
    hostId: "host-one",
  });
}

async function nativeRequest(
  host: Host,
  options: {
    ttl?: "5m" | "1h";
    path?: string;
    turn?: string;
    model?: string;
    session?: string;
    body?: string;
    // Present the host token alone, as a session started before tokens named a project.
    bareToken?: boolean;
  } = {},
): Promise<number> {
  const token = (await env(host)).find((entry) => entry.name === "ANTHROPIC_AUTH_TOKEN");
  if (token === undefined || typeof token.value !== "string") throw new Error("no token");
  const bearer = options.bareToken === true ? token.value.split(";")[0] : token.value;
  const response = await host.harness.behavior.fetchHttp(
    "POST",
    options.path ?? "/v1/messages",
    {
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14",
        "user-agent": "claude-cli/2.1.287 (external, cli)",
        "x-app": "cli",
        "x-stainless-retry-count": "0",
      },
      body: options.body ?? nativeBody(options.ttl, options.turn, options.model, options.session),
    },
  );
  await response.text();
  return response.status;
}

type Row = Record<string, unknown>;
function rows(f: Awaited<ReturnType<typeof fixture>>, table: string): Row[] {
  return f.host.bb.storage.database().prepare(`SELECT * FROM ${table} ORDER BY at, rowid`).all() as Row[];
}

describe("usage ledger through the plugin", () => {
  it("a failing ledger write never fails or changes a request", async () => {
    const f = await fixture();
    f.host.bb.storage
      .database()
      .exec("CREATE TRIGGER usage_full BEFORE INSERT ON usage_requests BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(await nativeRequest(f.host)).toBe(200);
    expect(await nativeRequest(f.host, { turn: "next" })).toBe(200);
    await vi.waitFor(async () => {
      const report = JSON.parse((await f.host.harness.behavior.runCli(["usage", "report", "--json"])).stdout);
      expect(report.ledger).toMatchObject({ writeErrors: 2, lastError: "disk full" });
    });
    expect(f.upstream.native).toHaveLength(2);
    // Logged once: the second failure falls inside the same minute.
    expect(
      f.host.harness.inspection.logEntries.filter((entry) => entry.message.includes("usage ledger")),
    ).toEqual([{ level: "warn", message: "Account Pooler usage ledger write failed (1 so far): disk full" }]);
  });

  it("retention is shown and set through the CLI with the shared validation", async () => {
    const f = await fixture();
    expect((await f.host.harness.behavior.runCli(["usage", "retention"])).stdout).toBe("retentionDays: 30\n");
    expect((await f.host.harness.behavior.runCli(["usage", "retention", "7"])).stdout).toBe("retentionDays: 7\n");
    expect(await f.host.bb.storage.kv.get("usage-ledger")).toEqual({ retentionDays: 7 });
    const invalid = await f.host.harness.behavior.runCli(["usage", "retention", "0"]);
    expect(invalid).toMatchObject({ exitCode: 1, stderr: "retentionDays: Must be at least 1.\n" });
  });

  it("relinks rows that name no thread through the CLI: a dry run first, then --apply", async () => {
    const f = await fixture();
    const db = f.host.bb.storage.database();
    const insert = db.prepare(
      `INSERT INTO usage_requests (at, kind, provider, session_key, account_id, family, completed, latency_ms)
       VALUES (?, 'native', 'claude', ?, 'acct', 'opus', 1, 10)`,
    );
    insert.run(Date.now() - 60 * MINUTE, `session:${SESSION}`);
    insert.run(Date.now() - 59 * MINUTE, `session:${SESSION}`);
    insert.run(Date.now() - 58 * MINUTE, "session:no-thread-reports-it");
    const labels = () =>
      db.prepare("SELECT session_key AS session, thread_id AS thread, role FROM usage_requests ORDER BY at").all();
    const dryRun = await f.host.harness.behavior.runCli(["usage", "relink"]);
    expect(dryRun.stdout).toBe(
      [
        "Rows with no thread: 3 rows in 2 sessions",
        "  linkable, one thread reports the session: 2 rows in 1 session, 1 thread",
        "  no thread reports the session: 1 row in 1 session",
        "  more than one thread claims the session: 0 rows in 0 sessions",
        "Dry run: nothing changed. Run again with --apply to link them.",
        "",
      ].join("\n"),
    );
    expect(labels()).toEqual([
      { session: `session:${SESSION}`, thread: null, role: null },
      { session: `session:${SESSION}`, thread: null, role: null },
      { session: "session:no-thread-reports-it", thread: null, role: null },
    ]);
    const applied = await f.host.harness.behavior.runCli(["usage", "relink", "--apply"]);
    expect(applied.stdout).toContain("Linked 2 rows; 1 row left with no thread.");
    expect(labels()).toEqual([
      { session: `session:${SESSION}`, thread: "thr_coord", role: "coordinator" },
      { session: `session:${SESSION}`, thread: "thr_coord", role: "coordinator" },
      { session: "session:no-thread-reports-it", thread: null, role: null },
    ]);
  });
});

describe("session lookup", () => {
  it("1: a session lookup is deduped, bounded in time and concurrency, and never delays forwarding", async () => {
    const f = await fixture();
    const signals: AbortSignal[] = [];
    f.host.harness.sdk.stub("threads.listRunning", (input: { signal: AbortSignal }) => {
      signals.push(input.signal);
      return new Promise(() => {});
    });
    expect(await nativeRequest(f.host)).toBe(200);
    expect(await nativeRequest(f.host, { turn: "second" })).toBe(200);
    expect(signals).toHaveLength(1);
    // Two more unknown sessions: only one more lookup fits under the limit of two at once; the
    // other waits for a free slot.
    expect(await nativeRequest(f.host, { session: "7f1d3c1e-2222-4222-8222-222222222222" })).toBe(200);
    expect(await nativeRequest(f.host, { session: "8f1d3c1e-3333-4333-8333-333333333333" })).toBe(200);
    expect(signals).toHaveLength(2);
    // Each lookup has its own signal, aborted at its 5-second deadline, which frees a slot for the
    // waiting session.
    await f.clock.advanceTo(5_000);
    await vi.waitFor(() => expect(signals.map((signal) => signal.aborted)).toEqual([true, true, false]));
    // A session is looked up again only after 30 seconds.
    expect(await nativeRequest(f.host, { turn: "third" })).toBe(200);
    expect(signals).toHaveLength(3);
    await f.clock.advanceTo(30_000);
    expect(await nativeRequest(f.host, { turn: "fourth" })).toBe(200);
    expect(signals).toHaveLength(4);
    // Disposal aborts what is still pending.
    await f.stop();
    await f.host.harness.lifecycle.dispose();
    expect(signals[3]?.aborted).toBe(true);
  });

  it("1: a failed identity read keeps its lookup open until its siblings settle or the deadline aborts them", async () => {
    const f = await fixture({ sessions: { thr_a: SESSION, thr_b: SESSION, thr_c: SESSION } });
    const reads: AbortSignal[] = [];
    f.host.harness.sdk.stub("threads.events.list", ({ threadId, signal }: { threadId: string; signal: AbortSignal }) => {
      if (threadId === "thr_a") return Promise.reject(new Error("BB read failed"));
      reads.push(signal);
      return new Promise(() => {});
    });
    const sessions = [SESSION, "7f1d3c1e-2222-4222-8222-222222222222", "8f1d3c1e-3333-4333-8333-333333333333"];
    for (let second = 0; second <= 90; second += 10) {
      await f.clock.advanceTo(second * 1_000);
      for (const session of sessions) expect(await nativeRequest(f.host, { session, turn: `t${second}` })).toBe(200);
      // At most two lookups at once, each with two reads still running.
      expect(reads.filter((signal) => !signal.aborted).length).toBeLessThanOrEqual(4);
    }
    // The last lookups start as slots free, up to 100 s, and end at their deadlines.
    await f.clock.advanceTo(96_000);
    await f.clock.advanceTo(101_000);
    expect(reads.length).toBeGreaterThan(4);
    expect(reads.every((signal) => signal.aborted)).toBe(true);
    // Nothing is linked from an incomplete answer.
    await f.stop();
    await f.host.harness.lifecycle.dispose();
    expect(reads.every((signal) => signal.aborted)).toBe(true);
  });

  it("7: a Codex thread's compressed requests are labelled with its model, thread and role", async () => {
    const f = await fixture({ codex: true, sessions: { thr_codex: "codex-thread" }, contexts: { thr_codex: WORKER("active") } });
    // The first request is held until the thread link is read, as a real turn outlasts the lookup.
    f.upstream.control.holdNative = () =>
      vi.waitFor(() => expect(f.projectReads).toHaveLength(1), { interval: 1 });
    expect(await codexRequest(f.host, "codex-thread")).toBe(200);
    expect(await codexRequest(f.host, "codex-thread")).toBe(200);
    // The vendor got the bytes as sent: still compressed, with their encoding.
    expect(f.upstream.native.map((call) => [call.headers["content-encoding"], call.body.model])).toEqual([
      ["zstd", "gpt-6.1-sol"],
      ["zstd", "gpt-6.1-sol"],
    ]);
    await vi.waitFor(() => expect(rows(f, "usage_requests")).toHaveLength(2));
    expect(
      rows(f, "usage_requests").map((row) => [row.provider, row.model, row.thread_id, row.role, row.cache_read_tokens]),
    ).toEqual([
      ["codex", "gpt-6.1-sol", "thr_codex", "work", 800],
      ["codex", "gpt-6.1-sol", "thr_codex", "work", 800],
    ]);
    // One lookup links the session for good.
    expect(f.calls.listRunning).toBe(1);
  });

  it("7: concurrent new Codex sessions all link: a lookup over the concurrency limit waits", async () => {
    const threads = { thr_a: "codex-a", thr_b: "codex-b", thr_c: "codex-c" };
    const f = await fixture({
      codex: true,
      sessions: threads,
      contexts: { thr_a: WORKER("active"), thr_b: WORKER("active"), thr_c: WORKER("active") },
    });
    f.upstream.control.holdNative = () =>
      vi.waitFor(() => expect(f.projectReads).toHaveLength(3), { interval: 1 });
    const statuses = await Promise.all(Object.values(threads).map((session) => codexRequest(f.host, session)));
    expect(statuses).toEqual([200, 200, 200]);
    await vi.waitFor(() => expect(rows(f, "usage_requests")).toHaveLength(3));
    expect(rows(f, "usage_requests").map((row) => [row.session_key, row.thread_id]).sort()).toEqual([
      ["session:codex-a", "thr_a"],
      ["session:codex-b", "thr_b"],
      ["session:codex-c", "thr_c"],
    ]);
  });

  it("7: a linked thread whose context read failed is read again for its role, at most every 30 s", async () => {
    const f = await fixture({ codex: true, sessions: { thr_codex: "codex-thread" }, contexts: { thr_codex: WORKER("active") } });
    let tokens = 0;
    f.host.harness.sdk.stub("plugins.token", async ({ pluginId }: { pluginId: string }) => {
      tokens += 1;
      if (tokens === 1) throw new Error("Initiatives is restarting");
      return { token: `${pluginId}-token` };
    });
    // The link's context read fails: the rows name the thread without a role.
    f.upstream.control.holdNative = () => vi.waitFor(() => expect(tokens).toBe(1), { interval: 1 });
    expect(await codexRequest(f.host, "codex-thread")).toBe(200);
    f.upstream.control.holdNative = null;
    expect(await codexRequest(f.host, "codex-thread")).toBe(200);
    await vi.waitFor(() => expect(rows(f, "usage_requests")).toHaveLength(2));
    expect(tokens).toBe(1);
    // 30 s later, a row with no role reads the context again; the rows after it have the role.
    await f.clock.advanceTo(30_000);
    expect(await codexRequest(f.host, "codex-thread")).toBe(200);
    await vi.waitFor(() => expect(f.projectReads).toHaveLength(1));
    await vi.waitFor(() => expect(rows(f, "usage_requests")).toHaveLength(3));
    expect(await codexRequest(f.host, "codex-thread")).toBe(200);
    await vi.waitFor(() => expect(rows(f, "usage_requests")).toHaveLength(4));
    expect(rows(f, "usage_requests").map((row) => [row.thread_id, row.role])).toEqual([
      ["thr_codex", null],
      ["thr_codex", null],
      ["thr_codex", null],
      ["thr_codex", "work"],
    ]);
    expect(f.projectReads).toHaveLength(1);
  });


});

describe("an account scoped to some projects (account.projects), behind its own base URL", () => {
  it("serves a thread of its project from its first request, the project named by its token", async () => {
    const f = await fixture();
    await f.host.harness.behavior.callRpc("account.add", {
      provider: "claude",
      source: { kind: "api-key", apiKey: "sk-gateway.example", baseUrl: "https://gateway.example/llm" },
      label: "gateway",
      priority: 1,
      projects: ["project-one"],
    });
    expect(await nativeRequest(f.host)).toBe(200);
    expect(f.upstream.native.map(({ url }) => url)).toEqual(["https://gateway.example/llm/v1/messages"]);
  });

  it("serves a session started before tokens named a project once its thread's project is known", async () => {
    const f = await fixture();
    const add = async (projects: string[], baseUrl: string) =>
      accountSchema.parse(
        await f.host.harness.behavior.callRpc("account.add", {
          provider: "claude",
          source: { kind: "api-key", apiKey: `sk-${new URL(baseUrl).host}`, baseUrl },
          label: baseUrl,
          priority: 1,
          projects,
        }),
      );
    const gateway = await add(["project-one"], "https://gateway.example/llm");
    await add(["project-two"], "https://other.example/llm");
    // The first request comes before the plugin links its session to a thread: a normal account.
    expect(await nativeRequest(f.host, { bareToken: true })).toBe(200);
    expect(f.upstream.native[0]?.url).toBe(`${UPSTREAM}/v1/messages`);
    await vi.waitFor(async () => {
      expect(await nativeRequest(f.host, { bareToken: true })).toBe(200);
      expect(f.upstream.native.at(-1)?.url).toBe("https://gateway.example/llm/v1/messages");
    });
    expect(f.upstream.native.at(-1)?.headers["x-api-key"]).toBe("sk-gateway.example");
    expect(f.upstream.native.at(-1)?.headers.authorization).toBeUndefined();
    expect(f.upstream.native.some(({ url }) => url.startsWith("https://other.example"))).toBe(false);
    const listed = await f.host.harness.behavior.runCli(["account", "list"]);
    expect(listed.stdout).toContain("api-key via https://gateway.example/llm");
    expect(listed.stdout).toContain("project-one");
    // An empty list unscopes it; a new list applies to the next request.
    const unscoped = await f.host.harness.behavior.runCli(["account", "projects", gateway.id]);
    expect(unscoped.stdout).toBe("https://gateway.example/llm serves every project.\n");
    const rescoped = await f.host.harness.behavior.runCli(["account", "projects", gateway.id, "project-three"]);
    expect(rescoped.stdout).toBe("https://gateway.example/llm serves project-three.\n");
    const before = f.upstream.native.length;
    expect(await nativeRequest(f.host, { bareToken: true })).toBe(200);
    expect(f.upstream.native.slice(before).map(({ url }) => url)).toEqual([`${UPSTREAM}/v1/messages`]);
  });
});
