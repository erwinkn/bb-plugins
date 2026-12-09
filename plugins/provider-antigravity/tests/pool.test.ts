import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { BbPluginApi, PluginKvStorage } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultAppDataDir, tokenFileInDir, type UsageRunner } from "../src/agy.js";
import type { UsageSnapshot } from "../src/contract.js";
import { LocalHostResolver, isLocalHostEntry } from "../src/local-host.js";
import { AntigravityPool, selectBestAccount, type StoredAccount } from "../src/pool.js";
import antigravityPlugin from "../server.js";

const AUTH_URL =
  "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=";

function createMemoryKv(): PluginKvStorage {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string): Promise<T | undefined> {
      const value = map.get(key);
      return value === undefined ? undefined : (structuredClone(value) as T);
    },
    async set(key: string, value: unknown): Promise<void> {
      map.set(key, structuredClone(value));
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
    async list(prefix?: string): Promise<string[]> {
      return [...map.keys()].filter((k) => !prefix || k.startsWith(prefix));
    },
  };
}

function fakeChild() {
  const ee = new EventEmitter() as ChildProcess & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    written: string;
    signals: string[];
    onSignal?: (signal: string) => void;
  };
  ee.stdin = new PassThrough();
  ee.stdout = new PassThrough();
  ee.stderr = new PassThrough();
  ee.written = "";
  ee.signals = [];
  ee.kill = ((signal: NodeJS.Signals = "SIGTERM") => {
    ee.signals.push(signal);
    ee.onSignal?.(signal);
    return true;
  }) as ChildProcess["kill"];
  ee.stdin.on("data", (chunk: Buffer) => {
    ee.written += chunk.toString("utf8");
  });
  Object.defineProperty(ee, "pid", { value: undefined });
  return ee;
}

function usageJson(gemini5hRemaining: number, gemini7dRemaining: number, reset5h = "2026-12-05T05:00:00Z", reset7d = "2026-12-10T00:00:00Z") {
  return JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remaining_fraction: gemini5hRemaining, reset_time: reset5h },
              { id: "gemini-weekly", window: "weekly", remaining_fraction: gemini7dRemaining, reset_time: reset7d },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 0, reset_time: reset7d },
              { id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });
}

async function writeToken(dir: string, email: string, refreshToken: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(
    tokenFileInDir(dir),
    JSON.stringify({ token: { refresh_token: refreshToken }, id_token_email: email }),
    "utf8",
  );
}

const dirs: string[] = [];
async function tmpDir(prefix = "agy-pool-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("selectBestAccount (Gemini quota-aware selection)", () => {
  const now = Date.parse("2026-12-05T01:00:00.000Z");

  function acct(id: string, lastAssignedAt: number | null = null, createdAt = 1): StoredAccount {
    return {
      id,
      label: id,
      email: `${id}@example.com`,
      appDataDir: `/tmp/${id}`,
      managed: true,
      enabled: true,
      createdAt,
      lastAssignedAt,
      lastUsedAt: null,
    };
  }

  function okUsage(
    used5h: number,
    used7d: number,
    reset5h: string | null = "2026-12-05T06:00:00.000Z",
    reset7d: string | null = "2026-12-10T00:00:00.000Z",
  ): UsageSnapshot {
    return {
      status: "ok",
      accountEmail: null,
      fetchedAt: new Date(now).toISOString(),
      windows: [
        { id: "gemini-5h", label: "Gemini 5h", kind: "five-hour", group: "gemini", usedPercent: used5h, resetsAt: reset5h },
        { id: "gemini-weekly", label: "Gemini 7d", kind: "weekly", group: "gemini", usedPercent: used7d, resetsAt: reset7d },
      ],
    };
  }

  it("prefers lowest bottleneck max(weekly, 5h), then lowest weekly, then least-recently-assigned", () => {
    const a = acct("a", 100);
    const b = acct("b", 200);
    const c = acct("c", 50);

    // a bottleneck=80 (weekly 80, 5h 10), b bottleneck=60 (weekly 40, 5h 60), c bottleneck=60 (weekly 20, 5h 60)
    expect(
      selectBestAccount(
        [
          { account: a, usage: okUsage(10, 80) },
          { account: b, usage: okUsage(60, 40) },
          { account: c, usage: okUsage(60, 20) },
        ],
        now,
      )?.id,
    ).toBe("c");

    // Tie on both bottleneck and weekly -> least recently assigned wins
    expect(
      selectBestAccount(
        [
          { account: acct("newer", 500), usage: okUsage(30, 30) },
          { account: acct("older", 100), usage: okUsage(30, 30) },
          { account: acct("never", null), usage: okUsage(30, 30) },
        ],
        now,
      )?.id,
    ).toBe("never");
  });

  it("excludes accounts with exhausted Gemini 5h or 7d when another healthy account exists", () => {
    const exhausted5h = acct("ex5h");
    const exhausted7d = acct("ex7d");
    const healthy = acct("healthy");
    expect(
      selectBestAccount(
        [
          { account: exhausted5h, usage: okUsage(99.5, 10) },
          { account: exhausted7d, usage: okUsage(5, 100) },
          { account: healthy, usage: okUsage(70, 85) },
        ],
        now,
      )?.id,
    ).toBe("healthy");
  });

  it("treats exhausted window whose reset time already passed as recovered", () => {
    const pastReset = "2026-12-05T00:30:00.000Z";
    const recovered = acct("recovered");
    const busy = acct("busy");
    expect(
      selectBestAccount(
        [
          { account: recovered, usage: okUsage(100, 20, pastReset, "2026-12-10T00:00:00.000Z") },
          { account: busy, usage: okUsage(50, 50) },
        ],
        now,
      )?.id,
    ).toBe("recovered");
  });

  it("picks earliest unblock reset when all accounts are exhausted", () => {
    const soon = acct("soon");
    const later = acct("later");
    expect(
      selectBestAccount(
        [
          { account: later, usage: okUsage(100, 20, "2026-12-05T08:00:00.000Z") },
          { account: soon, usage: okUsage(100, 20, "2026-12-05T02:00:00.000Z") },
        ],
        now,
      )?.id,
    ).toBe("soon");
  });

  it("treats accounts with no cached usage yet as eligible", () => {
    const fresh = acct("fresh");
    const used = acct("used");
    expect(
      selectBestAccount(
        [
          { account: used, usage: okUsage(40, 40) },
          { account: fresh, usage: null },
        ],
        now,
      )?.id,
    ).toBe("fresh");
  });
});

describe("AntigravityPool lifecycle, isolation, deduplication, and routing", () => {
  it("auto-imports existing default account in place without copying DB, and keeps ~/.gemini/antigravity-cli on unlink", async () => {
    const home = await tmpDir("agy-home-");
    const dataDir = await tmpDir("agy-data-");
    const defaultDir = defaultAppDataDir(home);
    await writeToken(defaultDir, "erwin@example.com", "rt-default");
    await writeFile(path.join(defaultDir, "conversation_summaries.db"), "big-db", "utf8");

    const kv = createMemoryKv();
    const pool = new AntigravityPool({
      kv,
      pluginDataDir: dataDir,
      home,
      resolveAgy: async () => "/usr/bin/agy",
    });
    await pool.initialize();

    const status = await pool.status();
    expect(status.accounts).toHaveLength(1);
    expect(status.accounts[0]).toMatchObject({
      id: "default",
      label: "Default",
      email: "erwin@example.com",
      managed: false,
      enabled: true,
      signedIn: true,
    });
    expect(pool.getStoredAccount("default")?.appDataDir).toBe(defaultDir);

    // Unlink default account: must NOT delete ~/.gemini/antigravity-cli!
    const afterRemove = await pool.removeAccount("default");
    expect(afterRemove.accounts).toHaveLength(0);
    expect(await readFile(path.join(defaultDir, "conversation_summaries.db"), "utf8")).toBe("big-db");
    expect(await readFile(tokenFileInDir(defaultDir), "utf8")).toContain("rt-default");
    pool.dispose();

    // Re-initializing after explicit unlink does NOT auto-import it back.
    const pool2 = new AntigravityPool({
      kv,
      pluginDataDir: dataDir,
      home,
      resolveAgy: async () => "/usr/bin/agy",
    });
    await pool2.initialize();
    expect((await pool2.status()).accounts).toHaveLength(0);
    pool2.dispose();
  });

  it("adds isolated 0700 account via OAuth, deduplicates duplicate emails, and deletes managed profile dir on remove", async () => {
    const home = await tmpDir("agy-home-");
    const dataDir = await tmpDir("agy-data-");
    const kv = createMemoryKv();
    const children: ReturnType<typeof fakeChild>[] = [];
    const loginDirs: string[] = [];

    const pool = new AntigravityPool({
      kv,
      pluginDataDir: dataDir,
      home,
      resolveAgy: async () => "/usr/bin/agy",
      spawnLogin: async (_cmd, appDataDir) => {
        const child = fakeChild();
        children.push(child);
        loginDirs.push(appDataDir);
        return { child, cleanup: async () => {} };
      },
      runUsage: async () => ({ code: 0, stdout: usageJson(0.9, 0.8), stderr: "" }),
    });
    await pool.initialize();

    // 1. Add first account
    const start1 = pool.signInStart({ label: "Ultra #1" });
    await new Promise((r) => setTimeout(r, 15));
    children[0]!.stdout.write(`${AUTH_URL}state-1\n`);
    const s1 = await start1;
    expect(s1.flow?.phase).toBe("waiting");
    const dir1 = loginDirs[0]!;
    expect((await stat(dir1)).mode & 0o777).toBe(0o700);

    const submit1 = pool.signInSubmit(s1.flow!.id, "code-1");
    await writeToken(dir1, "u1@example.com", "rt-1");
    await writeFile(path.join(dir1, "conversation_summaries.db"), "keep-db", "utf8");
    children[0]!.emit("close", 0);
    const done1 = await submit1;
    expect(done1.accounts).toHaveLength(1);
    const acct1Id = done1.accounts[0]!.id;
    expect(done1.accounts[0]).toMatchObject({
      label: "Ultra #1",
      email: "u1@example.com",
      managed: true,
    });

    // 2. Add another account, but user signs into the SAME email -> deduplicates & updates token atomically
    const start2 = pool.signInStart({ label: "Duplicate Attempt" });
    await new Promise((r) => setTimeout(r, 15));
    children[1]!.stdout.write(`${AUTH_URL}state-2\n`);
    const s2 = await start2;
    const stagingDir2 = loginDirs[1]!;

    const submit2 = pool.signInSubmit(s2.flow!.id, "code-2");
    await writeToken(stagingDir2, "u1@example.com", "rt-1-refreshed");
    children[1]!.emit("close", 0);
    const done2 = await submit2;
    expect(done2.accounts).toHaveLength(1);
    expect(done2.flow?.phase).toBe("succeeded");
    expect(done2.flow?.message).toContain("Updated credentials for existing account");
    // Original DB untouched, token updated, staging dir cleaned up.
    expect(await readFile(path.join(dir1, "conversation_summaries.db"), "utf8")).toBe("keep-db");
    expect(await readFile(tokenFileInDir(dir1), "utf8")).toContain("rt-1-refreshed");
    await expect(access(stagingDir2)).rejects.toThrow();

    // 3. Remove managed account -> deletes its isolated profile directory.
    const removed = await pool.removeAccount(acct1Id);
    expect(removed.accounts).toHaveLength(0);
    await expect(access(dir1)).rejects.toThrow();
    pool.dispose();
  });

  it("routes threads with quota awareness, preserves pins, fails over on disable, and uses shim only for managed accounts", async () => {
    const home = await tmpDir("agy-home-");
    const dataDir = await tmpDir("agy-data-");
    const defaultDir = defaultAppDataDir(home);
    await writeToken(defaultDir, "default@example.com", "rt-def");

    const kv = createMemoryKv();
    let now = Date.parse("2026-12-05T01:00:00.000Z");
    const runUsage = vi.fn<UsageRunner>(async (_cmd, dir) => {
      if (dir === defaultDir) {
        // Default account is 99.5% exhausted on Gemini weekly!
        return { code: 0, stdout: usageJson(0.5, 0.005), stderr: "" };
      }
      // Second account has plenty of headroom
      return { code: 0, stdout: usageJson(0.9, 0.85), stderr: "" };
    });

    const pool = new AntigravityPool({
      kv,
      pluginDataDir: dataDir,
      home,
      now: () => now,
      maxThreadPins: 2,
      basePath: () => "/usr/bin:/bin",
      resolveAgy: async () => "/usr/local/bin/agy",
      spawnLogin: async () => ({ child: fakeChild(), cleanup: async () => {} }),
      runUsage,
    });
    await pool.initialize();

    // Add a second managed account directly via OAuth flow
    let child2!: ReturnType<typeof fakeChild>;
    let dir2 = "";
    const pool2 = new AntigravityPool({
      kv,
      pluginDataDir: dataDir,
      home,
      now: () => now,
      maxThreadPins: 2,
      basePath: () => "/usr/bin:/bin",
      resolveAgy: async () => "/usr/local/bin/agy",
      spawnLogin: async (_cmd, appDataDir) => {
        child2 = fakeChild();
        dir2 = appDataDir;
        return { child: child2, cleanup: async () => {} };
      },
      runUsage,
    });
    await pool2.initialize();
    const st = pool2.signInStart({ label: "Second" });
    await new Promise((r) => setTimeout(r, 15));
    child2.stdout.write(`${AUTH_URL}st-route\n`);
    const started = await st;
    const sub = pool2.signInSubmit(started.flow!.id, "code-r");
    await writeToken(dir2, "second@example.com", "rt-sec");
    child2.emit("close", 0);
    const added = await sub;
    const secondId = added.accounts.find((a) => a.managed)!.id;

    // Poll both so quota cache is populated
    await pool2.refreshUsage({ force: true });

    // New thread should route to `second` (since default is exhausted on Gemini weekly)
    const env1 = await pool2.contributeEnv({ threadId: "thr_1", projectId: "proj_1", hostId: "local" });
    const envMap1 = Object.fromEntries(env1.map((e) => [e.name, e.value]));
    expect(envMap1.ANTIGRAVITY_APP_DATA_DIR).toBe(dir2);
    expect(envMap1.BB_ANTIGRAVITY_GEMINI_DIR).toBe(path.dirname(dir2));
    expect(envMap1.BB_ANTIGRAVITY_APP_DATA_NAME).toBe(path.basename(dir2));
    expect(String(envMap1.PATH)).toContain(pool2.getShimDir());
    expect(pool2.getPinnedAccountId("thr_1")).toBe(secondId);

    // Host-scoped call (threadId: null) picks healthy account without creating a pin
    const envHost = await pool2.contributeEnv({ threadId: null, projectId: null, hostId: "local" });
    expect(envHost.find((e) => e.name === "ANTIGRAVITY_APP_DATA_DIR")?.value).toBe(dir2);

    // Disable `second` -> `thr_1` fails over to `default` (unmanaged: no PATH shim injected)
    await pool2.updateAccount({ accountId: secondId, enabled: false });
    const envFailover = await pool2.contributeEnv({ threadId: "thr_1", projectId: "proj_1", hostId: "local" });
    const envMapFailover = Object.fromEntries(envFailover.map((e) => [e.name, e.value]));
    expect(envMapFailover.ANTIGRAVITY_APP_DATA_DIR).toBe(defaultDir);
    expect(envMapFailover.PATH).toBeUndefined();
    expect(pool2.getPinnedAccountId("thr_1")).toBe("default");

    // Pin eviction at maxThreadPins = 2
    now += 1000;
    await pool2.contributeEnv({ threadId: "thr_2", projectId: "proj_1", hostId: "local" });
    now += 1000;
    await pool2.contributeEnv({ threadId: "thr_3", projectId: "proj_1", hostId: "local" });
    // Flush persist chain via unpinning or status
    await pool2.updateAccount({ accountId: "default", label: "Default" });
    expect(pool2.getPinnedAccountId("thr_1")).toBeNull();
    expect(pool2.getPinnedAccountId("thr_2")).toBe("default");
    expect(pool2.getPinnedAccountId("thr_3")).toBe("default");

    // Health check reports 1 healthy account
    expect(await pool2.contributeEnvHealth()).toEqual({
      label: "1 Antigravity account",
      statusMessage: "Pooled across 1 signed-in Antigravity account.",
    });

    pool.dispose();
    pool2.dispose();
  });

  it("cleans up staging dir on signInCancel, handles reauth, deduplicates concurrent usage reads per account, and marks expired accounts ineligible", async () => {
    const home = await tmpDir("agy-edge-home-");
    const dataDir = await tmpDir("agy-edge-data-");
    const defaultDir = defaultAppDataDir(home);
    await writeToken(defaultDir, "a@example.com", "rt-a");

    const kv = createMemoryKv();
    let releaseUsage!: () => void;
    let usageCallCount = 0;
    let nextUsageResult = { code: 0 as number | null, stdout: usageJson(0.8, 0.7), stderr: "" };
    const runUsage = vi.fn<UsageRunner>(async () => {
      usageCallCount += 1;
      if (usageCallCount === 1) {
        await new Promise<void>((resolve) => {
          releaseUsage = resolve;
        });
      }
      return nextUsageResult;
    });

    const loginChildren: ReturnType<typeof fakeChild>[] = [];
    const loginDirs: string[] = [];
    const pool = new AntigravityPool({
      kv,
      pluginDataDir: dataDir,
      home,
      killGraceMs: 50,
      resolveAgy: async () => "/usr/bin/agy",
      spawnLogin: async (_cmd, appDataDir) => {
        const child = fakeChild();
        loginChildren.push(child);
        loginDirs.push(appDataDir);
        return { child, cleanup: async () => {} };
      },
      runUsage,
    });
    await pool.initialize();

    // 1. Concurrent non-forced usage reads for same account deduplicate to 1 subprocess call
    const u1 = pool.getAccountUsage("default", { force: false });
    const u2 = pool.getAccountUsage("default", { force: false });
    await new Promise((r) => setTimeout(r, 15));
    releaseUsage();
    const [r1, r2] = await Promise.all([u1, u2]);
    expect(r1.snapshot.status).toBe("ok");
    expect(r2.snapshot).toEqual(r1.snapshot);
    expect(runUsage).toHaveBeenCalledTimes(1);

    // 2. Cancel an "add" flow -> staging directory is deleted cleanly
    const startAdd = pool.signInStart({ label: "Cancelled" });
    await new Promise((r) => setTimeout(r, 15));
    loginChildren[0]!.stdout.write(`${AUTH_URL}cancel-st\n`);
    const startedAdd = await startAdd;
    const stagingDir = loginDirs[0]!;
    const cancelPromise = pool.signInCancel(startedAdd.flow!.id);
    await new Promise((r) => setTimeout(r, 15));
    loginChildren[0]!.emit("close", null);
    await cancelPromise;
    await expect(access(stagingDir)).rejects.toThrow();

    // 3. Forced usage poll returning Authentication required marks account expired and ineligible
    nextUsageResult = { code: 1, stdout: "", stderr: "Authentication required: please log in with Google" };
    const expired = await pool.getAccountUsage("default", { force: true });
    expect(expired.snapshot).toEqual({ status: "expired" });
    expect(await pool.contributeEnv({ threadId: "thr_exp", projectId: "p", hostId: "h" })).toEqual([]);
    expect(await pool.contributeEnvHealth()).toBeNull();

    // 4. Re-authenticating the existing account refreshes its token and restores eligibility
    nextUsageResult = { code: 0, stdout: usageJson(0.95, 0.9), stderr: "" };
    const startReauth = pool.signInStart({ accountId: "default" });
    await new Promise((r) => setTimeout(r, 15));
    loginChildren[1]!.stdout.write(`${AUTH_URL}reauth-st\n`);
    const startedReauth = await startReauth;
    expect(startedReauth.flow?.mode).toBe("reauth");
    const submitReauth = pool.signInSubmit(startedReauth.flow!.id, "code-reauth");
    await writeToken(defaultDir, "a@example.com", "rt-a-new");
    loginChildren[1]!.emit("close", 0);
    const reauthed = await submitReauth;
    expect(reauthed.flow?.phase).toBe("succeeded");
    expect(await pool.contributeEnvHealth()).toEqual({
      label: "1 Antigravity account",
      statusMessage: "Pooled across 1 signed-in Antigravity account.",
    });

    pool.dispose();
  });
});

describe("LocalHostResolver and server remote-host gating", () => {
  it("identifies local host by route === null and skips remote hosts in contributeEnv / contributeEnvHealth", async () => {
    expect(isLocalHostEntry({ id: "h1", name: "hetzner", route: null })).toBe(true);
    expect(isLocalHostEntry({ id: "h2", name: "MacBook", route: { providerId: "connect" } })).toBe(false);

    const resolver = new LocalHostResolver(async () => [
      { id: "host_local", name: "hetzner", route: null },
      { id: "host_mac", name: "MacBook", route: { providerId: "connect", kind: "relay" } },
    ]);
    expect(await resolver.isLocalHostId("host_local")).toBe(true);
    expect(await resolver.isLocalHostId("host_mac")).toBe(false);

    // Wire full server plugin and verify remote host gets [] and null
    const dataDir = await tmpDir("agy-srv-data-");
    const kv = createMemoryKv();
    let contributeEnvFn!: (ctx: { threadId: string | null; projectId: string | null; hostId: string }) => Promise<readonly unknown[]>;
    let contributeHealthFn!: (ctx: { hostId: string }) => Promise<unknown>;
    let disposeHook: (() => void) | undefined;

    const fakeBb = {
      pluginId: "provider-antigravity",
      server: { experimental_dataDir: dataDir },
      storage: { kv },
      realtime: { publish: vi.fn() },
      log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      providers: {
        register: vi.fn(() => {
          throw new Error("must not register acp-antigravity provider!");
        }),
        experimental_contributeEnv: vi.fn((_id, fn) => {
          contributeEnvFn = fn;
        }),
        experimental_contributeEnvHealth: vi.fn((_id, fn) => {
          contributeHealthFn = fn;
        }),
      },
      events: { on: vi.fn() },
      rpc: { register: vi.fn() },
      cli: { register: vi.fn() },
      background: { service: vi.fn() },
      onDispose: vi.fn((fn) => {
        disposeHook = fn;
      }),
      sdk: {
        hosts: {
          list: async () => [
            { id: "host_local", name: "hetzner", route: null },
            { id: "host_mac", name: "MacBook", route: { providerId: "connect" } },
          ],
        },
      },
    } as unknown as BbPluginApi;

    await antigravityPlugin(fakeBb);
    expect(fakeBb.providers.register).not.toHaveBeenCalled();

    // Remote MacBook host MUST receive [] and null even if local host has accounts.
    expect(await contributeEnvFn({ threadId: "thr_x", projectId: "proj_x", hostId: "host_mac" })).toEqual([]);
    expect(await contributeHealthFn({ hostId: "host_mac" })).toBeNull();
    disposeHook?.();
  });

  it("rejects remote direct-connected or ephemeral hosts and recovers quickly from empty startup host list", async () => {
    expect(
      isLocalHostEntry({ id: "h1", name: "direct-remote", route: null, machineProviderId: "manual", type: "persistent" }),
    ).toBe(false);
    expect(
      isLocalHostEntry({ id: "h2", name: "sandbox", route: null, machineProviderId: null, type: "ephemeral" }),
    ).toBe(false);
    expect(
      isLocalHostEntry({ id: "h3", name: "hetzner", route: null, machineProviderId: null, type: "persistent" }),
    ).toBe(true);

    let now = 1_000;
    let hosts: Array<{ id: string; name: string; route: null; machineProviderId: null; type: "persistent" }> = [];
    const resolver = new LocalHostResolver(async () => hosts, () => now);
    expect(await resolver.get()).toBeNull();

    // After 2.5s (not 60s), empty cache refreshes and picks up the local host.
    hosts = [{ id: "host_local", name: "hetzner", route: null, machineProviderId: null, type: "persistent" }];
    now += 2_500;
    expect(await resolver.isLocalHostId("host_local")).toBe(true);
  });
});

describe("Review r1 hardening regressions", () => {
  it("preserves last-known exhausted state across transient usage errors and ranks never-ok errored accounts behind healthy ones", async () => {
    const home = await tmpDir("agy-err-home-");
    const dataDir = await tmpDir("agy-err-data-");
    const defaultDir = defaultAppDataDir(home);
    const secondDir = path.join(dataDir, "profiles", "acct_healthy");
    await writeToken(defaultDir, "exhausted@example.com", "rt-ex");
    await writeToken(secondDir, "healthy@example.com", "rt-ok");

    const kv = createMemoryKv();
    await kv.set("antigravity:accounts:v1", {
      version: 1,
      defaultUnlinked: false,
      accounts: [
        {
          id: "default",
          label: "Default",
          email: "exhausted@example.com",
          appDataDir: defaultDir,
          managed: false,
          enabled: true,
          createdAt: 1,
          lastUsedAt: null,
          lastAssignedAt: null,
        },
        {
          id: "acct_healthy",
          label: "Healthy",
          email: "healthy@example.com",
          appDataDir: secondDir,
          managed: true,
          enabled: true,
          createdAt: 2,
          lastUsedAt: null,
          lastAssignedAt: null,
        },
      ],
      usageCache: {},
    });

    let defaultFails = false;
    const pool = new AntigravityPool({
      kv,
      pluginDataDir: dataDir,
      home,
      now: () => Date.parse("2026-12-05T01:00:00.000Z"),
      resolveAgy: async () => "/usr/bin/agy",
      runUsage: async (_cmd, dir) => {
        if (dir === defaultDir) {
          if (defaultFails) return { code: 1, stdout: "", stderr: "temporary network error" };
          return { code: 0, stdout: usageJson(0.5, 0.005), stderr: "" }; // 99.5% weekly used (exhausted)
        }
        return { code: 0, stdout: usageJson(0.6, 0.6), stderr: "" }; // 40% used
      },
    });
    await pool.initialize();

    await pool.refreshUsage({ force: true });
    // Now default hits a transient usage error; its last-known exhausted state MUST be preserved.
    defaultFails = true;
    await pool.getAccountUsage("default", { force: true });

    const env = await pool.contributeEnv({ threadId: "thr_err_test", projectId: "p", hostId: "h" });
    expect(env.find((e) => e.name === "ANTIGRAVITY_APP_DATA_DIR")?.value).toBe(secondDir);
    expect((await pool.status()).accounts.find((a) => a.id === "default")?.exhausted).toBe(true);
    pool.dispose();
  });

  it("refuses to route managed accounts if shim creation fails, and recovers once shim succeeds", async () => {
    const home = await tmpDir("agy-shimfail-home-");
    const dataDir = await tmpDir("agy-shimfail-data-");
    const managedDir = path.join(dataDir, "profiles", "acct_m1");
    await writeToken(managedDir, "m1@example.com", "rt-m1");

    const kv = createMemoryKv();
    await kv.set("antigravity:accounts:v1", {
      version: 1,
      defaultUnlinked: true,
      accounts: [
        {
          id: "acct_m1",
          label: "Managed",
          email: "m1@example.com",
          appDataDir: managedDir,
          managed: true,
          enabled: true,
          createdAt: 1,
          lastUsedAt: null,
          lastAssignedAt: null,
        },
      ],
      usageCache: {},
    });

    let failShim = true;
    const pool = new AntigravityPool({
      kv,
      pluginDataDir: dataDir,
      home,
      resolveAgy: async () => "/usr/bin/agy",
      ensureShim: async (dir) => {
        if (failShim) throw new Error("EACCES");
        return path.join(dir, "agy");
      },
    });
    await pool.initialize();
    expect(await pool.contributeEnv({ threadId: "thr_m", projectId: "p", hostId: "h" })).toEqual([]);
    expect(await pool.contributeEnvHealth()).toBeNull();

    failShim = false;
    const env = await pool.contributeEnv({ threadId: "thr_m", projectId: "p", hostId: "h" });
    expect(env.find((e) => e.name === "BB_ANTIGRAVITY_APP_DATA_NAME")?.value).toBe("acct_m1");
    expect(await pool.contributeEnvHealth()).not.toBeNull();
    pool.dispose();
  });

  it("propagates AbortSignal from refreshUsage into active runUsage and guards duplicate signInSubmit", async () => {
    const home = await tmpDir("agy-abort-home-");
    const dataDir = await tmpDir("agy-abort-data-");
    const defaultDir = defaultAppDataDir(home);
    await writeToken(defaultDir, "a@example.com", "rt-a");

    let observedAborted = false;
    const child = fakeChild();
    const onChanged = vi.fn();
    const pool = new AntigravityPool({
      kv: createMemoryKv(),
      pluginDataDir: dataDir,
      home,
      resolveAgy: async () => "/usr/bin/agy",
      onChanged,
      spawnLogin: async () => ({ child, cleanup: async () => {} }),
      runUsage: async (_cmd, _dir, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            observedAborted = true;
            resolve({ code: null, stdout: "", stderr: "" });
          });
        }),
    });
    await pool.initialize();

    const ac = new AbortController();
    const refreshP = pool.refreshUsage({ force: true, signal: ac.signal });
    await new Promise((r) => setTimeout(r, 15));
    ac.abort();
    await refreshP;
    expect(observedAborted).toBe(true);

    // Late OAuth URL triggers onChanged, and duplicate signInSubmit while verifying is rejected
    const startP = pool.signInStart({ accountId: "default" });
    await new Promise((r) => setTimeout(r, 15));
    child.stdout.write(`${AUTH_URL}dup-state\n`);
    const started = await startP;
    expect(onChanged).toHaveBeenCalled();

    const sub1 = pool.signInSubmit(started.flow!.id, "code-1");
    await expect(pool.signInSubmit(started.flow!.id, "code-1")).rejects.toThrow(/No active sign-in is waiting/i);
    child.emit("close", 1);
    await sub1;
    pool.dispose();
  });

  it("rolls back added account and cleans staging dir when persistAccounts rejects, and keeps shared usageInFlight on caller abort", async () => {
    const home = await tmpDir("agy-r2-home-");
    const dataDir = await tmpDir("agy-r2-data-");
    const defaultDir = defaultAppDataDir(home);
    await writeToken(defaultDir, "a@example.com", "rt-a");

    const baseKv = createMemoryKv();
    let failSet = false;
    const kv: PluginKvStorage = {
      ...baseKv,
      async set(key, value) {
        if (failSet) throw new Error("disk full");
        await baseKv.set(key, value);
      },
    };

    let releaseUsage!: () => void;
    const runUsage = vi.fn<UsageRunner>(async () => {
      await new Promise<void>((resolve) => {
        releaseUsage = resolve;
      });
      return { code: 0, stdout: usageJson(0.8, 0.8), stderr: "" };
    });

    const child = fakeChild();
    let stagingDir = "";
    const pool = new AntigravityPool({
      kv,
      pluginDataDir: dataDir,
      home,
      resolveAgy: async () => "/usr/bin/agy",
      spawnLogin: async (_cmd, dir) => {
        stagingDir = dir;
        return { child, cleanup: async () => {} };
      },
      runUsage,
    });
    await pool.initialize();

    // 1. Aborting one non-forced waiter does NOT delete shared usageInFlight while run is active
    const ac1 = new AbortController();
    const p1 = pool.getAccountUsage("default", { force: false, signal: ac1.signal });
    await new Promise((r) => setTimeout(r, 15));
    ac1.abort();
    await expect(p1).rejects.toThrow(/aborted/i);

    const p2 = pool.getAccountUsage("default", { force: false });
    releaseUsage();
    await p2;
    expect(runUsage).toHaveBeenCalledTimes(1);

    // 2. If persistAccounts throws during add finalization, account is rolled back and staging dir is removed
    failSet = true;
    const startP = pool.signInStart({ label: "WillFailSave" });
    await new Promise((r) => setTimeout(r, 15));
    child.stdout.write(`${AUTH_URL}rollback-st\n`);
    const started = await startP;
    const submitP = pool.signInSubmit(started.flow!.id, "code-rb");
    await writeToken(stagingDir, "new@example.com", "rt-new");
    child.emit("close", 0);
    const done = await submitP;
    expect(done.flow?.phase).toBe("failed");
    expect(done.flow?.message).toContain("disk full");
    expect(done.accounts.map((a) => a.id)).toEqual(["default"]);
    await expect(access(stagingDir)).rejects.toThrow();

    pool.dispose();
  });
});

describe("agy error output", () => {
  const VERIFY_URL = "https://accounts.google.com/v3/signin/continue?plt=abc&continue=https://developers.google.com/x";

  it("stores the eligibility message and verification link, and restores them from the persisted cache", async () => {
    const home = await tmpDir("agy-verify-home-");
    const dataDir = await tmpDir("agy-verify-data-");
    await writeToken(defaultAppDataDir(home), "second@example.com", "rt-v");
    const kv = createMemoryKv();
    const deps = {
      kv,
      pluginDataDir: dataDir,
      home,
      resolveAgy: async () => "/usr/bin/agy",
      runUsage: (async () => ({
        code: 1,
        stdout: "",
        stderr: [
          "Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.",
          "",
          "Alternatively, try signing in with another personal Google account.",
          "",
          "Please verify your account in your browser to continue:",
          VERIFY_URL,
        ].join("\n"),
      })) satisfies UsageRunner,
    };
    const expected: UsageSnapshot = {
      status: "error",
      message:
        "Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.",
      verificationUrl: VERIFY_URL,
    };

    const pool = new AntigravityPool(deps);
    await pool.initialize();
    await pool.refreshUsage({ force: true });
    expect((await pool.status()).accounts[0]?.usage).toEqual(expected);
    pool.dispose();

    const reopened = new AntigravityPool(deps);
    await reopened.initialize();
    expect((await reopened.status()).accounts[0]?.usage).toEqual(expected);
    reopened.dispose();
  });

  it("omits verificationUrl when agy printed no link", async () => {
    const home = await tmpDir("agy-plainerr-home-");
    const dataDir = await tmpDir("agy-plainerr-data-");
    await writeToken(defaultAppDataDir(home), "a@example.com", "rt-a");
    const pool = new AntigravityPool({
      kv: createMemoryKv(),
      pluginDataDir: dataDir,
      home,
      resolveAgy: async () => "/usr/bin/agy",
      runUsage: async () => ({ code: 1, stdout: "", stderr: "temporary network error" }),
    });
    await pool.initialize();
    await pool.refreshUsage({ force: true });
    expect((await pool.status()).accounts[0]?.usage).toEqual({
      status: "error",
      message: "temporary network error",
    });
    pool.dispose();
  });

  it("reports a failed sign-in by its text, not by the URL it printed", async () => {
    const home = await tmpDir("agy-signfail-home-");
    const dataDir = await tmpDir("agy-signfail-data-");
    await writeToken(defaultAppDataDir(home), "a@example.com", "rt-a");
    const child = fakeChild();
    const pool = new AntigravityPool({
      kv: createMemoryKv(),
      pluginDataDir: dataDir,
      home,
      resolveAgy: async () => "/usr/bin/agy",
      spawnLogin: async () => ({ child, cleanup: async () => {} }),
      runUsage: async () => ({ code: 0, stdout: usageJson(0.5, 0.5), stderr: "" }),
    });
    await pool.initialize();

    const startP = pool.signInStart({ accountId: "default" });
    await new Promise((r) => setTimeout(r, 15));
    child.stdout.write(`${AUTH_URL}fail-state\n`);
    await startP;
    child.stderr.write(`Error: Login was cancelled.\nRetry at ${AUTH_URL}retry\n`);
    child.emit("close", 1);
    await new Promise((r) => setTimeout(r, 15));

    const flow = (await pool.status()).flow;
    expect(flow?.phase).toBe("failed");
    expect(flow?.message).toBe("Login was cancelled.");
    pool.dispose();
  });
});
