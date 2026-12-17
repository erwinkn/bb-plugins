import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OAUTH_LIFETIME_MS, REAUTH_AFTER_MS, accountState, reauthInfo } from "../src/account-state.js";
import { createFxCli } from "../src/cli.js";
import { defaultFxHome, type RunResult } from "../src/fx.js";
import {
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  FxPool,
  MAX_RATE_LIMIT_COOLDOWN_MS,
  isAuthFailure,
  rateLimitFromTurnFailure,
  selectAccount,
  type FxPoolDeps,
  type StoredAccount,
} from "../src/pool.js";
import { sessionDir } from "../src/session-carryover.js";
import fxPlugin from "../server.js";
import {
  CALLBACK,
  LOGIN_BANNER,
  MISSING_STATUS,
  OK_STATUS,
  cleanupDirs,
  fakeChild,
  flush,
  memoryKv,
  signIn,
  statusJson,
  tmpDir,
  type FakeChild,
} from "./helpers.js";

afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupDirs();
});

// Real time: the pool compares its clock with credential files' mtimes.
const T0 = Date.now();

interface Harness {
  pool: FxPool;
  home: string;
  dataDir: string;
  clock: { now: number };
  statusRuns: string[];
  children: FakeChild[];
  changed: ReturnType<typeof vi.fn>;
  env: (threadId: string | null) => Promise<string | undefined>;
}

async function harness(overrides: Partial<FxPoolDeps> & { statusFor?: (fxHome: string) => RunResult } = {}): Promise<Harness> {
  const home = await tmpDir("fx-home-");
  const dataDir = await tmpDir("fx-data-");
  const clock = { now: Date.now() };
  const statusRuns: string[] = [];
  const children: FakeChild[] = [];
  const changed = vi.fn();
  const pool = new FxPool({
    kv: memoryKv(),
    pluginDataDir: dataDir,
    home,
    now: () => clock.now,
    baseEnv: () => ({}),
    resolveFx: async () => "/usr/bin/fx",
    runStatus: async (_cmd, fxHome) => {
      statusRuns.push(fxHome);
      return overrides.statusFor?.(fxHome) ?? OK_STATUS;
    },
    spawnLogin: () => {
      const child = fakeChild();
      children.push(child);
      setImmediate(() => child.stdout.write(LOGIN_BANNER));
      return child;
    },
    onChanged: changed,
    ...overrides,
  });
  await pool.initialize();
  const env = async (threadId: string | null) =>
    (await pool.contributeEnv({ threadId, projectId: "p", hostId: "h" })).find((e) => e.name === "FX_HOME")
      ?.value as string | undefined;
  return { pool, home, dataDir, clock, statusRuns, children, changed, env };
}

/** Adds a managed account and drops a credential into it. */
async function addSignedIn(h: Harness, label: string): Promise<StoredAccount> {
  h.clock.now += 1;
  await h.pool.addAccount({ label });
  const account = h.pool.listAccounts().at(-1)!;
  await signIn(account.fxHome);
  return account;
}

describe("account registry", () => {
  it("imports ~/.fx as the default account, points it at Google, and refuses to remove it", async () => {
    const home = await tmpDir("fx-home-");
    await signIn(defaultFxHome(home), T0 - 2 * 86_400_000);
    const h = await harness({ home });
    const [account] = (await h.pool.status()).accounts;
    expect(account).toMatchObject({
      id: "default",
      label: "Default",
      fxHome: path.join(home, ".fx"),
      fxHomeDisplay: "~/.fx",
      managed: false,
      signedIn: true,
      auth: "unknown",
      lastSignedInAt: T0 - 2 * 86_400_000,
      signedInAtEstimated: true,
    });
    expect(JSON.parse(await readFile(path.join(home, ".fx", "settings.json"), "utf8"))).toEqual({
      provider: "google",
      credential_source: "google_subscription",
    });
    await expect(h.pool.removeAccount("default")).rejects.toThrow(/can't be removed/u);
  });

  it("leaves a user's explicit non-Google provider in ~/.fx alone", async () => {
    const home = await tmpDir("fx-home-");
    await mkdir(path.join(home, ".fx"));
    await writeFile(path.join(home, ".fx", "settings.json"), '{"provider":"gateway"}');
    await harness({ home });
    expect(await readFile(path.join(home, ".fx", "settings.json"), "utf8")).toBe('{"provider":"gateway"}');
  });

  it("adds isolated 0700 profiles set to Google with shared skills, renames, disables, and removes them", async () => {
    const home = await tmpDir("fx-home-");
    await mkdir(path.join(home, ".fx", "skills"), { recursive: true });
    const h = await harness({ home });
    const status = await h.pool.addAccount({ label: "  AI 2 " });
    const added = status.accounts[1]!;
    expect(added).toMatchObject({ label: "AI 2", managed: true, signedIn: false, auth: "missing" });
    expect(added.fxHome.startsWith(path.join(h.dataDir, "profiles"))).toBe(true);
    expect((await stat(added.fxHome)).mode & 0o777).toBe(0o700);
    expect(JSON.parse(await readFile(path.join(added.fxHome, "settings.json"), "utf8"))).toMatchObject({
      provider: "google",
    });
    expect((await lstat(path.join(added.fxHome, "skills"))).isSymbolicLink()).toBe(true);

    await h.pool.updateAccount({ accountId: added.id, label: "Ultra B", enabled: false });
    expect(h.pool.resolveAccount("ultra b")?.id).toBe(added.id);
    expect(h.pool.getAccount(added.id)?.enabled).toBe(false);

    await h.pool.removeAccount(added.id);
    await expect(stat(added.fxHome)).rejects.toThrow();
    expect((await h.pool.status()).accounts.map((a) => a.id)).toEqual(["default"]);
  });

  it("persists accounts and pins across a reload, without any token", async () => {
    const kv = memoryKv();
    const h = await harness({ kv });
    const a = await addSignedIn(h, "AI 1");
    expect(await h.env("thr_1")).toBe(a.fxHome);
    await flush();
    expect(JSON.stringify([...kv.map.values()])).not.toMatch(/placeholder/u);

    const reloaded = new FxPool({ kv, pluginDataDir: h.dataDir, home: h.home, resolveFx: async () => "/usr/bin/fx" });
    await reloaded.initialize();
    expect(reloaded.getPinnedAccountId("thr_1")).toBe(a.id);
    expect(reloaded.listAccounts().map((x) => x.label)).toEqual(["Default", "AI 1"]);
  });
});

describe("routing", () => {
  it("alternates new threads across signed-in accounts and keeps each thread on its account", async () => {
    const h = await harness();
    const a = await addSignedIn(h, "AI 1");
    const b = await addSignedIn(h, "AI 2");
    const homes: (string | undefined)[] = [];
    for (const thread of ["t1", "t2", "t3", "t4"]) {
      h.clock.now += 1_000;
      homes.push(await h.env(thread));
    }
    expect(homes).toEqual([a.fxHome, b.fxHome, a.fxHome, b.fxHome]);
    h.clock.now += 1_000;
    expect(await h.env("t1")).toBe(a.fxHome);
    expect(await h.env("t2")).toBe(b.fxHome);

    const entries = await h.pool.contributeEnv({ threadId: "t1", projectId: null, hostId: "h" });
    expect(entries.map((e) => [e.name, e.value])).toEqual([
      ["FX_HOME", a.fxHome],
      ["FX_DISABLE_KEYCHAIN", "1"],
      ["GH_PROMPT_DISABLED", "1"],
      ["GIT_TERMINAL_PROMPT", "0"],
      ["PAGER", "cat"],
      ["GIT_PAGER", "cat"],
    ]);
    const counts = Object.fromEntries((await h.pool.status()).accounts.map((x) => [x.label, x.pinnedThreadCount]));
    expect(counts).toEqual({ Default: 0, "AI 1": 2, "AI 2": 2 });
  });

  it("injects non-interactive CLI env defaults and preserves pre-existing overrides", async () => {
    let hostEnv: NodeJS.ProcessEnv = {};
    const h = await harness({ baseEnv: () => hostEnv });
    const a = await addSignedIn(h, "AI 1");

    const defaults = await h.pool.contributeEnv({ threadId: "t_ni", projectId: null, hostId: "h" });
    const defaultMap = Object.fromEntries(defaults.map((e) => [e.name, e.value]));
    expect(defaultMap).toEqual({
      FX_HOME: a.fxHome,
      FX_DISABLE_KEYCHAIN: "1",
      GH_PROMPT_DISABLED: "1",
      GIT_TERMINAL_PROMPT: "0",
      PAGER: "cat",
      GIT_PAGER: "cat",
    });
    expect(defaultMap.CI).toBeUndefined();

    // Explicit host env values are not overwritten; unset ones are still injected.
    hostEnv = { GH_PROMPT_DISABLED: "0", PAGER: "less -R", GIT_PAGER: "" };
    const partial = await h.pool.contributeEnv({ threadId: "t_ni", projectId: null, hostId: "h" });
    expect(partial.map((e) => [e.name, e.value])).toEqual([
      ["FX_HOME", a.fxHome],
      ["FX_DISABLE_KEYCHAIN", "1"],
      ["GIT_TERMINAL_PROMPT", "0"],
    ]);

    hostEnv = { GH_PROMPT_DISABLED: "0", GIT_TERMINAL_PROMPT: "1", PAGER: "less", GIT_PAGER: "delta" };
    const allOverridden = await h.pool.contributeEnv({ threadId: "t_ni", projectId: null, hostId: "h" });
    expect(allOverridden.map((e) => [e.name, e.value])).toEqual([
      ["FX_HOME", a.fxHome],
      ["FX_DISABLE_KEYCHAIN", "1"],
    ]);
  });

  it("rotates cleanly even when an idle account has a refreshable stale access token or same-ms bursts", async () => {
    const home = await tmpDir("fx-home-");
    await signIn(defaultFxHome(home), T0 - 10_000);
    const staleRefreshable = statusJson({
      auth: "Google AI Ultra plan",
      connected_providers: ["google"],
      auth_refreshable: true,
      auth_expired: true,
    });
    const h = await harness({ home, statusFor: () => staleRefreshable });
    const ai1 = await addSignedIn(h, "AI 1");
    await h.pool.refreshStatus();
    const summaries = (await h.pool.status()).accounts;
    expect(summaries.map((x) => [x.id, x.signedIn, x.auth])).toEqual([
      ["default", true, "ok"],
      [ai1.id, true, "ok"],
    ]);
    // Even without advancing clock.now, successive threads strictly alternate.
    const assigned = [
      await h.env("burst-1"),
      await h.env("burst-2"),
      await h.env("burst-3"),
      await h.env("burst-4"),
    ];
    expect(assigned).toEqual([defaultFxHome(home), ai1.fxHome, defaultFxHome(home), ai1.fxHome]);
  });

  it("respects refresh_token_expires_at_s from google-auth.json for sign-in state and routing", async () => {
    const h = await harness();
    const expired = await addSignedIn(h, "Expired");
    const valid = await addSignedIn(h, "Valid");
    const pastSec = Math.floor((h.clock.now - 60_000) / 1000);
    const futureSec = Math.floor((h.clock.now + 3 * 86_400_000) / 1000);
    await writeFile(
      path.join(expired.fxHome, "google-auth.json"),
      JSON.stringify({
        schema_version: 1,
        active_account_sub: "sub-exp",
        accounts: { "sub-exp": { refresh_token_expires_at_s: pastSec, refresh_token: "do-not-expose" } },
      }),
    );
    await writeFile(
      path.join(valid.fxHome, "google-auth.json"),
      JSON.stringify({
        schema_version: 1,
        active_account_sub: "sub-ok",
        accounts: { "sub-ok": { refresh_token_expires_at_s: futureSec, refresh_token: "do-not-expose" } },
      }),
    );
    const status = await h.pool.status();
    expect(JSON.stringify(status)).not.toContain("do-not-expose");
    expect(status.accounts.find((x) => x.id === expired.id)).toMatchObject({
      signedIn: false,
      auth: "expired",
      authMessage: "The Google sign-in expired.",
      refreshExpiresAt: null,
    });
    const validSummary = status.accounts.find((x) => x.id === valid.id)!;
    expect(validSummary).toMatchObject({
      signedIn: true,
      refreshExpiresAt: futureSec * 1000,
    });
    expect(reauthInfo(validSummary, h.clock.now)).toEqual({ needed: false, text: "Re-auth due in ~3d" });
    expect(await h.env("t-exp-check")).toBe(valid.fxHome);
  });

  it("serves host-scoped calls from the best account without pinning, and falls back to ~/.fx", async () => {
    const h = await harness();
    expect(await h.env(null)).toBe(path.join(h.home, ".fx"));
    expect(await h.env("t1")).toBe(path.join(h.home, ".fx"));
    expect(h.pool.getPinnedAccountId("t1")).toBeNull();
    const a = await addSignedIn(h, "AI 1");
    expect(await h.env(null)).toBe(a.fxHome);
    expect(h.pool.getPinnedAccountId("x")).toBeNull();
  });

  it("moves a thread off a disabled or signed-out account and carries its session over", async () => {
    const h = await harness();
    const a = await addSignedIn(h, "AI 1");
    const b = await addSignedIn(h, "AI 2");
    const carry = vi.fn(async () => ({ copied: true, skipped: null }));
    const pool = h.pool as unknown as { carryOverSession: unknown; resolveProviderThreadId: unknown };
    pool.carryOverSession = carry;
    pool.resolveProviderThreadId = async () => "sess_1";

    expect(await h.env("t1")).toBe(a.fxHome);
    await h.pool.updateAccount({ accountId: a.id, enabled: false });
    expect(await h.env("t1")).toBe(b.fxHome);
    expect(carry).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "sess_1", fromHome: a.fxHome, toHome: b.fxHome }));

    // fx reports b signed out after its credential was written: b is out.
    h.clock.now += 60_000;
    await h.pool.updateAccount({ accountId: a.id, enabled: true });
    (h.pool as unknown as { runStatus: unknown }).runStatus = async () => MISSING_STATUS;
    await h.pool.refreshStatus({ accountId: b.id });
    expect((await h.pool.status()).accounts.find((x) => x.id === b.id)).toMatchObject({ signedIn: false, auth: "missing" });
    expect(await h.env("t1")).toBe(a.fxHome);

    // A newer credential (say `fx login google` in a terminal) counts again.
    await signIn(b.fxHome, h.clock.now + 5_000);
    expect((await h.pool.status()).accounts.find((x) => x.id === b.id)?.signedIn).toBe(true);
  });

  it("benches a rate-limited account, fails the thread over, and keeps pins when every account is benched", async () => {
    const h = await harness();
    const a = await addSignedIn(h, "AI 1");
    const b = await addSignedIn(h, "AI 2");
    expect(await h.env("t1")).toBe(a.fxHome);
    expect(await h.env("t2")).toBe(b.fxHome);

    expect(h.pool.noteRateLimit({ threadId: "t1", resetsAtMs: null })).toBe(a.id);
    expect(h.pool.getAccount(a.id)?.cooldownUntil).toBe(h.clock.now + DEFAULT_RATE_LIMIT_COOLDOWN_MS);
    const summary = (await h.pool.status()).accounts.find((x) => x.id === a.id)!;
    expect(accountState(summary, h.clock.now)).toBe("cooldown");
    expect(await h.env("t1")).toBe(b.fxHome);
    expect(await h.env("t3")).toBe(b.fxHome);

    // Both benched: nobody moves; the longer cap applies to a far reset.
    h.pool.noteRateLimit({ threadId: "t2", resetsAtMs: h.clock.now + 10 * MAX_RATE_LIMIT_COOLDOWN_MS });
    expect(h.pool.getAccount(b.id)?.cooldownUntil).toBe(h.clock.now + MAX_RATE_LIMIT_COOLDOWN_MS);
    expect(await h.env("t1")).toBe(b.fxHome);
    expect(await h.env("t4")).toBe(a.fxHome); // a frees up first

    // Cooldowns lapse and are cleared on the next refresh.
    h.clock.now += MAX_RATE_LIMIT_COOLDOWN_MS + 1;
    await h.pool.refreshStatus();
    expect(h.pool.getAccount(a.id)?.cooldownUntil).toBeNull();
    expect(h.pool.getAccount(b.id)?.cooldownUntil).toBeNull();
    expect(h.pool.noteRateLimit({ threadId: "unpinned", resetsAtMs: null })).toBeNull();
  });

  it("marks an account signed out when Google refuses it mid-turn", async () => {
    const h = await harness();
    const a = await addSignedIn(h, "AI 1");
    const b = await addSignedIn(h, "AI 2");
    expect(await h.env("t1")).toBe(a.fxHome);
    h.clock.now += 1_000;
    h.pool.noteAuthFailure({ threadId: "t1" });
    expect((await h.pool.status()).accounts.find((x) => x.id === a.id)).toMatchObject({ signedIn: false, auth: "expired" });
    expect(await h.env("t1")).toBe(b.fxHome);
  });

  it("picks least-recently-assigned, then the soonest cooldown end", () => {
    const acct = (id: string, lastAssignedAt: number | null, cooldownUntil: number | null = null): StoredAccount => ({
      id,
      label: id,
      fxHome: `/p/${id}`,
      managed: true,
      enabled: true,
      createdAt: 1,
      lastAssignedAt,
      lastUsedAt: null,
      lastSignedInAt: null,
      signedInAtEstimated: false,
      cooldownUntil,
      status: null,
    });
    expect(selectAccount([acct("a", 5), acct("b", 2), acct("c", null, T0 + 1)], T0)?.id).toBe("b");
    expect(selectAccount([acct("a", 5, T0 + 9), acct("b", 2, T0 + 3)], T0)?.id).toBe("b");
    expect(selectAccount([], T0)).toBeNull();
  });

  it("reports hasHealthyAlternative based on enabled, signed-in, and cooldown state", async () => {
    const h = await harness();
    const a = await addSignedIn(h, "AI 1");
    const b = await addSignedIn(h, "AI 2");
    expect(await h.pool.hasHealthyAlternative(a.id)).toBe(true);
    expect(await h.pool.hasHealthyAlternative(b.id)).toBe(true);

    // Bench b via rate limit -> no healthy alternative left for a.
    expect(await h.env("t1")).toBe(a.fxHome);
    expect(await h.env("t2")).toBe(b.fxHome);
    h.pool.noteRateLimit({ threadId: "t2", resetsAtMs: null });
    expect(await h.pool.hasHealthyAlternative(a.id)).toBe(false);
    expect(await h.pool.hasHealthyAlternative(b.id)).toBe(true);

    // Cooldown expires -> healthy again.
    h.clock.now += DEFAULT_RATE_LIMIT_COOLDOWN_MS + 1;
    expect(await h.pool.hasHealthyAlternative(a.id)).toBe(true);

    // Disabled or auth-failed account does not count as healthy.
    await h.pool.updateAccount({ accountId: b.id, enabled: false });
    expect(await h.pool.hasHealthyAlternative(a.id)).toBe(false);
    await h.pool.updateAccount({ accountId: b.id, enabled: true });
    h.pool.noteAuthFailure({ threadId: "t2" });
    expect(await h.pool.hasHealthyAlternative(a.id)).toBe(false);
  });
});

describe("Google sign-in", () => {
  it("adds an account and signs it in through a pasted callback URL", async () => {
    const h = await harness();
    let status = await h.pool.addAccount({ label: "AI 2", signIn: true });
    const account = h.pool.listAccounts().at(-1)!;
    expect(status.flow).toMatchObject({
      accountId: account.id,
      label: "AI 2",
      phase: "waiting",
      active: true,
      authorizationUrl: expect.stringContaining("accounts.google.com"),
    });
    await expect(h.pool.signInSubmit(status.flow!.id, "garbage")).rejects.toThrow(/full address/u);

    const child = h.children[0]!;
    child.stdin.on("data", () => {
      void signIn(account.fxHome).then(() => child.exit(0));
    });
    h.clock.now += 1_000;
    const signedInAt = h.clock.now;
    status = await h.pool.signInSubmit(status.flow!.id, CALLBACK);
    expect(child.written).toBe(`${CALLBACK}\n`);
    expect(status.flow).toMatchObject({ phase: "succeeded", active: false, message: "Signed AI 2 in with Google." });
    expect(status.accounts.find((a) => a.id === account.id)).toMatchObject({
      signedIn: true,
      auth: "ok",
      lastSignedInAt: signedInAt,
      signedInAtEstimated: false,
    });
    expect(h.statusRuns).toContain(account.fxHome);
  });

  it("replaces a running sign-in, cancels cleanly, and reports failures", async () => {
    const h = await harness();
    const first = await h.pool.signInStart({ accountId: "default" });
    const second = await h.pool.signInStart({ accountId: "default" });
    expect(h.children[0]!.signals).toEqual(["SIGTERM"]);
    expect(second.flow?.id).not.toBe(first.flow?.id);

    const cancelled = await h.pool.signInCancel(second.flow!.id);
    expect(cancelled.flow).toBeNull();
    expect(h.children[1]!.signals).toEqual(["SIGTERM"]);

    const third = await h.pool.signInStart({ accountId: "default" });
    h.children[2]!.stderr.write("fx login: failed to sign in\n");
    await flush();
    h.children[2]!.exit(1);
    await flush();
    await flush();
    expect((await h.pool.status()).flow).toMatchObject({
      id: third.flow!.id,
      phase: "failed",
      active: false,
      message: "Google sign-in failed: Failed to sign in",
    });
  });

  it("dates an outside re-login by the credential file once fx confirms it", async () => {
    let answer = MISSING_STATUS;
    const h = await harness({ statusFor: () => answer });
    const a = await addSignedIn(h, "AI 1");
    h.clock.now += 1_000;
    await h.pool.refreshStatus({ accountId: a.id }); // credential present but fx says missing
    expect(h.pool.getAccount(a.id)?.status?.auth).toBe("missing");
    const renewedAt = h.clock.now + 60_000;
    await signIn(a.fxHome, renewedAt);
    answer = OK_STATUS;
    h.clock.now += 120_000;
    await h.pool.refreshStatus({ accountId: a.id });
    expect(h.pool.getAccount(a.id)).toMatchObject({
      lastSignedInAt: renewedAt,
      signedInAtEstimated: true,
    });
  });
});

describe("7-day re-authentication", () => {
  it("counts down from the last sign-in and flags accounts past 6.5 days", () => {
    const base = { signedIn: true, signedInAtEstimated: false };
    expect(reauthInfo({ ...base, lastSignedInAt: T0 - 86_400_000 }, T0)).toEqual({ needed: false, text: "Re-auth due in ~6d" });
    expect(reauthInfo({ ...base, lastSignedInAt: T0 - OAUTH_LIFETIME_MS + 3 * 3_600_000 }, T0).text).toBe("Re-auth needed");
    expect(reauthInfo({ ...base, lastSignedInAt: T0 - REAUTH_AFTER_MS + 3 * 3_600_000 }, T0)).toEqual({
      needed: false,
      text: "Re-auth due in ~15h",
    });
    expect(reauthInfo({ signedIn: true, signedInAtEstimated: true, lastSignedInAt: T0 }, T0).text).toBe(
      "Re-auth due in ~7d (estimated)",
    );
    expect(reauthInfo({ ...base, lastSignedInAt: null }, T0)).toEqual({ needed: false, text: "Sign-in age unknown" });
    expect(reauthInfo({ signedIn: false, lastSignedInAt: T0 }, T0)).toEqual({ needed: true, text: "Sign in needed" });
  });
});

describe("turn failures", () => {
  const failure = (errorInfo: unknown, rateLimits: unknown = null) =>
    ({ errorInfo, rateLimits }) as Parameters<typeof rateLimitFromTurnFailure>[0];

  it("recognizes 429s and quota errors, and reads the latest blocked reset", () => {
    expect(rateLimitFromTurnFailure(failure({ category: "rate-limit", httpStatusCode: null, providerCode: null }), "acp-fx")).toEqual({
      resetsAtMs: null,
    });
    expect(
      rateLimitFromTurnFailure(failure({ category: "unknown", httpStatusCode: null, providerCode: "RESOURCE_EXHAUSTED" }), "acp-fx"),
    ).toEqual({ resetsAtMs: null });
    expect(
      rateLimitFromTurnFailure(
        failure(null, {
          providerId: "acp-fx",
          status: "blocked",
          windows: [
            { status: "blocked", resetsAtMs: 5 },
            { status: "blocked", resetsAtMs: 9 },
            { status: "allowed", resetsAtMs: 99 },
          ],
        }),
        "acp-fx",
      ),
    ).toEqual({ resetsAtMs: 9 });
    expect(rateLimitFromTurnFailure(failure(null, { providerId: "codex", status: "blocked", windows: [] }), "acp-fx")).toBeNull();
    expect(rateLimitFromTurnFailure(failure({ category: "internal", httpStatusCode: 500, providerCode: null }), "acp-fx")).toBeNull();
    expect(isAuthFailure(failure({ category: "unauthorized", httpStatusCode: null, providerCode: null }))).toBe(true);
    expect(isAuthFailure(failure({ category: "unknown", httpStatusCode: null, providerCode: "invalid_grant" }))).toBe(true);
    expect(isAuthFailure(failure(null))).toBe(false);
  });
});

describe("server wiring", () => {
  async function boot(hosts: unknown[]) {
    vi.stubEnv("PATH", await tmpDir("fx-empty-path-"));
    const home = await tmpDir("fx-home-");
    vi.stubEnv("HOME", home);
    vi.stubEnv("GH_PROMPT_DISABLED", undefined);
    vi.stubEnv("GIT_TERMINAL_PROMPT", undefined);
    vi.stubEnv("PAGER", undefined);
    vi.stubEnv("GIT_PAGER", undefined);
    const handlers = new Map<string, (event: unknown) => unknown>();
    let contributeEnv!: (ctx: { threadId: string | null; projectId: string | null; hostId: string }) => Promise<
      readonly { name: string; value: unknown }[]
    >;
    let contributeHealth!: (ctx: { hostId: string }) => Promise<unknown>;
    let dispose: (() => void) | undefined;
    const kv = memoryKv();
    const cliRegister = vi.fn();
    const bb = {
      pluginId: "provider-fx",
      server: { experimental_dataDir: await tmpDir("fx-srv-") },
      storage: { kv },
      realtime: { publish: vi.fn() },
      log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      providers: {
        register: vi.fn(() => {
          throw new Error("must not register a provider");
        }),
        experimental_contributeEnv: vi.fn((_id: string, fn: typeof contributeEnv) => (contributeEnv = fn)),
        experimental_contributeEnvHealth: vi.fn((_id: string, fn: typeof contributeHealth) => (contributeHealth = fn)),
      },
      events: { on: vi.fn((name: string, fn: (event: unknown) => unknown) => handlers.set(name, fn)) },
      rpc: { register: vi.fn() },
      cli: { register: cliRegister },
      background: { service: vi.fn() },
      onDispose: vi.fn((fn: () => void) => (dispose = fn)),
      sdk: {
        hosts: { list: async () => hosts },
        threads: {
          events: { list: vi.fn(async () => []) },
          send: vi.fn(async () => ({})),
          retry: vi.fn(async () => ({})),
        },
      },
    } as unknown as BbPluginApi;
    await fxPlugin(bb);
    return { bb, kv, handlers, contributeEnv: () => contributeEnv, contributeHealth: () => contributeHealth, dispose: () => dispose?.() };
  }

  it("contributes env only for the local host, for acp-fx, and unpins deleted threads", async () => {
    const s = await boot([
      { id: "host_local", name: "hetzner", route: null },
      { id: "host_mac", name: "MacBook", route: { providerId: "connect" } },
    ]);
    expect(s.bb.providers.experimental_contributeEnv).toHaveBeenCalledWith("acp-fx", expect.any(Function));
    expect(s.bb.providers.register).not.toHaveBeenCalled();
    expect(await s.contributeEnv()({ threadId: "thr_1", projectId: null, hostId: "host_mac" })).toEqual([]);
    expect(await s.contributeHealth()({ hostId: "host_mac" })).toBeNull();
    const local = await s.contributeEnv()({ threadId: null, projectId: null, hostId: "host_local" });
    expect(local.map((e) => e.name)).toEqual([
      "FX_HOME",
      "FX_DISABLE_KEYCHAIN",
      "GH_PROMPT_DISABLED",
      "GIT_TERMINAL_PROMPT",
      "PAGER",
      "GIT_PAGER",
    ]);
    expect([...s.handlers.keys()].sort()).toEqual(["thread.archived", "thread.deleted", "thread.idle", "turn.failed"]);
    s.dispose();
  });

  it("benches the pinned account on a 429 turn failure, triggers failover retry, and unpins on thread.deleted", async () => {
    const s = await boot([{ id: "host_local", name: "hetzner", route: null }]);
    const pool = (s.bb.cli.register as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(pool).toBe(1);
    // Two signed-in managed accounts.
    const accounts = (await s.kv.get<{ accounts: StoredAccount[] }>("fx:accounts:v1"))!.accounts;
    const dataDir = (s.bb.server as { experimental_dataDir: string }).experimental_dataDir;
    const homes = ["a", "b"].map((id) => path.join(dataDir, id));
    for (const fxHome of homes) await signIn(fxHome);
    await s.kv.set("fx:accounts:v1", {
      version: 1,
      accounts: [
        ...accounts,
        ...["a", "b"].map((id, i) => ({
          id,
          label: id,
          fxHome: homes[i],
          managed: true,
          enabled: true,
          createdAt: i + 1,
          lastAssignedAt: null,
          lastUsedAt: null,
        })),
      ],
    });
    s.dispose();
    // Re-boot reads the seeded registry.
    const bbAgain = { ...s.bb };
    let contributeEnv!: (ctx: { threadId: string | null; projectId: string | null; hostId: string }) => Promise<
      readonly { name: string; value: unknown }[]
    >;
    const handlers = new Map<string, (event: unknown) => unknown>();
    const retrySpy = vi.fn(async () => ({}));
    const sendSpy = vi.fn(async () => ({}));
    const eventRows: Array<{ seq: number; type: string; data: unknown }> = [];
    (bbAgain as unknown as { providers: unknown }).providers = {
      experimental_contributeEnv: (_id: string, fn: typeof contributeEnv) => (contributeEnv = fn),
      experimental_contributeEnvHealth: vi.fn(),
    };
    (bbAgain as unknown as { events: unknown }).events = {
      on: (name: string, fn: (event: unknown) => unknown) => handlers.set(name, fn),
    };
    (bbAgain as unknown as { sdk: unknown }).sdk = {
      hosts: { list: async () => [{ id: "host_local", name: "hetzner", route: null }] },
      threads: {
        events: {
          list: vi.fn(async (args: { types?: readonly string[]; limit?: string }) =>
            eventRows
              .filter((r) => !args.types || args.types.includes(r.type))
              .sort((a, b) => b.seq - a.seq)
              .slice(0, Number(args.limit ?? "10")),
          ),
        },
        send: sendSpy,
        retry: retrySpy,
      },
    };
    await fxPlugin(bbAgain as BbPluginApi);
    const home = async (threadId: string) =>
      (await contributeEnv({ threadId, projectId: null, hostId: "host_local" })).find((e) => e.name === "FX_HOME")?.value;

    expect(await home("thr_1")).toBe(homes[0]);
    await mkdir(sessionDir(homes[0]!, "sess9"), { recursive: true });
    await handlers.get("turn.failed")!({
      threadId: "thr_1",
      requestId: "r",
      turnId: null,
      attemptNumber: 1,
      errorInfo: { category: "rate-limit", httpStatusCode: 429, providerCode: null },
      rateLimits: null,
    });
    await vi.waitFor(() => expect(retrySpy).toHaveBeenCalledTimes(1));
    expect(retrySpy).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr_1", turnRequestId: "r" }));
    expect(await home("thr_1")).toBe(homes[1]);

    // Clean turn resets swap cap; terminal quota banner on thread.idle benches b and does NOT send since a is still cooling down.
    eventRows.push(
      { seq: 1, type: "client/turn/requested", data: {} },
      { seq: 2, type: "item/completed", data: { item: { type: "agentMessage", text: "Recovered cleanly." } } },
    );
    await handlers.get("thread.idle")!({ thread: { id: "thr_1", providerId: "acp-fx" } });
    eventRows.push(
      { seq: 3, type: "client/turn/requested", data: {} },
      {
        seq: 4,
        type: "item/completed",
        data: { item: { type: "agentMessage", text: "Error: 429 RESOURCE_EXHAUSTED" } },
      },
    );
    await handlers.get("thread.idle")!({ thread: { id: "thr_1", providerId: "acp-fx" } });
    expect(sendSpy).not.toHaveBeenCalled();

    handlers.get("thread.archived")!({ thread: { id: "thr_1" } });
    await handlers.get("thread.deleted")!({ thread: { id: "thr_1" } });
    const pins = await s.kv.get<{ pins: Record<string, unknown> }>("fx:pins:v1");
    expect(pins?.pins.thr_1).toBeUndefined();
  });

  it("auto-continues on thread.idle quota banner and retries on auth turn.failed when another account is healthy", async () => {
    const s = await boot([{ id: "host_local", name: "hetzner", route: null }]);
    const accounts = (await s.kv.get<{ accounts: StoredAccount[] }>("fx:accounts:v1"))!.accounts;
    const dataDir = (s.bb.server as { experimental_dataDir: string }).experimental_dataDir;
    const homes = ["a", "b", "c"].map((id) => path.join(dataDir, id));
    for (const fxHome of homes) await signIn(fxHome);
    await s.kv.set("fx:accounts:v1", {
      version: 1,
      accounts: [
        ...accounts,
        ...["a", "b", "c"].map((id, i) => ({
          id,
          label: id,
          fxHome: homes[i],
          managed: true,
          enabled: true,
          createdAt: i + 1,
          lastAssignedAt: null,
          lastUsedAt: null,
        })),
      ],
    });
    s.dispose();

    const bbFresh = { ...s.bb };
    const handlers = new Map<string, (event: unknown) => unknown>();
    let contributeEnv!: (ctx: { threadId: string | null; projectId: string | null; hostId: string }) => Promise<
      readonly { name: string; value: unknown }[]
    >;
    const retrySpy = vi.fn(async () => ({}));
    const sendSpy = vi.fn(async () => ({}));
    const eventRows: Array<{ seq: number; type: string; data: unknown }> = [
      { seq: 1, type: "client/turn/requested", data: {} },
      { seq: 2, type: "item/completed", data: { item: { type: "agentMessage", text: "⚠ Individual quota reached." } } },
    ];
    (bbFresh as unknown as { providers: unknown }).providers = {
      experimental_contributeEnv: (_id: string, fn: typeof contributeEnv) => (contributeEnv = fn),
      experimental_contributeEnvHealth: vi.fn(),
    };
    (bbFresh as unknown as { events: unknown }).events = {
      on: (name: string, fn: (event: unknown) => unknown) => handlers.set(name, fn),
    };
    (bbFresh as unknown as { sdk: unknown }).sdk = {
      hosts: { list: async () => [{ id: "host_local", name: "hetzner", route: null }] },
      threads: {
        events: {
          list: vi.fn(async (args: { types?: readonly string[]; limit?: string }) =>
            eventRows
              .filter((r) => !args.types || args.types.includes(r.type))
              .sort((a, b) => b.seq - a.seq)
              .slice(0, Number(args.limit ?? "10")),
          ),
        },
        send: sendSpy,
        retry: retrySpy,
      },
    };
    await fxPlugin(bbFresh as BbPluginApi);

    // thr_1 hits a quota banner on thread.idle -> benches a, sends continuation with mentions: [].
    await contributeEnv({ threadId: "thr_1", projectId: null, hostId: "host_local" });
    await handlers.get("thread.idle")!({ thread: { id: "thr_1", providerId: "acp-fx" } });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thr_1",
        mode: "queue-if-active",
        input: [expect.objectContaining({ type: "text", mentions: [] })],
      }),
    );

    // thr_2 hits an auth failure on turn.failed -> marks b expired and triggers failover retry (c is healthy).
    await contributeEnv({ threadId: "thr_2", projectId: null, hostId: "host_local" });
    await handlers.get("turn.failed")!({
      threadId: "thr_2",
      requestId: "req_auth",
      turnId: null,
      attemptNumber: 1,
      errorInfo: { category: "unauthorized", httpStatusCode: 401, providerCode: null },
      rateLimits: null,
    });
    await vi.waitFor(() => expect(retrySpy).toHaveBeenCalledTimes(1));
    expect(retrySpy).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr_2", turnRequestId: "req_auth" }));
  });
});

describe("bb fx CLI", () => {
  it("lists, adds with a sign-in link, completes login by callback, refreshes, disables and removes", async () => {
    const h = await harness();
    const cli = createFxCli(h.pool, () => h.clock.now);
    const run = async (...argv: string[]) => {
      const result = await cli.run(argv, { signal: new AbortController().signal });
      return { code: result.exitCode, out: result.stdout ?? "", err: result.stderr ?? "" };
    };

    expect((await run("status")).out).toMatch(/default\tDefault\tSign in needed\tSign in needed\t0\t~\/\.fx/u);
    const added = (await run("add", "AI 2")).out;
    const account = h.pool.listAccounts().at(-1)!;
    expect(added).toContain(`Added AI 2 (${account.id}).`);
    expect(added).toContain("https://accounts.google.com/o/oauth2/v2/auth?");
    expect(added).toContain(`bb fx login ${account.id} --callback '<address>'`);
    expect(added).toContain(`FX_HOME=${account.fxHome} FX_DISABLE_KEYCHAIN=1 fx login google`);

    const child = h.children[0]!;
    child.stdin.on("data", () => void signIn(account.fxHome).then(() => child.exit(0)));
    h.clock.now += 1_000;
    expect((await run("login", "AI 2", "--callback", CALLBACK)).out).toBe("Signed AI 2 in with Google.\n");
    const noFlow = await run("login", "default", "--callback", CALLBACK);
    expect(noFlow.code).not.toBe(0);
    expect(noFlow.err).toMatch(/No sign-in is running/u);

    expect((await run("refresh", account.id)).out).toMatch(/AI 2\tReady\tRe-auth due in ~7d\t0/u);
    expect(JSON.parse((await run("status", "--json")).out).accounts).toHaveLength(2);
    expect((await run("disable", "ai 2")).out).toBe(`Disabled AI 2 (${account.id}).\n`);
    const keepDefault = await run("remove", "default");
    expect(keepDefault.code).not.toBe(0);
    expect(keepDefault.err).toMatch(/can't be removed/u);
    expect((await run("remove", account.id)).out).toContain("Removed AI 2");
    expect((await run("remove", "nope")).err).toMatch(/No fx account matches/u);
  });
});

describe("review r1 regressions", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  it("serializes concurrent sign-ins: one live fx login, the other stopped first", async () => {
    const h = await harness();
    const [a, b] = await Promise.all([
      h.pool.signInStart({ accountId: "default" }),
      h.pool.signInStart({ accountId: "default" }),
    ]);
    expect(h.children).toHaveLength(2);
    expect(h.children[0]!.signals).toEqual(["SIGTERM"]);
    expect(h.children[1]!.signals).toEqual([]);
    expect(b.flow?.active).toBe(true);
    expect(a.flow?.id).not.toBe(b.flow?.id);
    h.pool.dispose();
    expect(h.children[1]!.signals).toEqual(["SIGTERM"]);
  });

  it("never recreates a removed profile or starts its sign-in", async () => {
    const h = await harness();
    await h.pool.addAccount({ label: "AI 2" });
    const account = h.pool.listAccounts().at(-1)!;
    const start = h.pool.signInStart({ accountId: account.id });
    const remove = h.pool.removeAccount(account.id);
    await start;
    await remove;
    await expect(stat(account.fxHome)).rejects.toThrow();
    expect(h.children[0]!.signals).toEqual(["SIGTERM"]);
    expect((await h.pool.status()).flow).toBeNull();

    h.pool.dispose();
    await expect(h.pool.signInStart({ accountId: "default" })).rejects.toThrow(/shutting down/u);
  });

  it("removes the new account again when its sign-in cannot start", async () => {
    const h = await harness({
      spawnLogin: () => {
        throw new Error("spawn EACCES");
      },
    });
    await expect(h.pool.addAccount({ label: "AI 2", signIn: true })).rejects.toThrow(/EACCES/u);
    expect(h.pool.listAccounts().map((a) => a.id)).toEqual(["default"]);
    const missing = await harness({ resolveFx: async () => null });
    await expect(missing.pool.addAccount({ label: "AI 2", signIn: true })).rejects.toThrow(/not installed/u);
    expect(missing.pool.listAccounts()).toHaveLength(1);
  });

  it("reports an fx login that dies at once as failed, not as a live flow", async () => {
    const h = await harness({
      spawnLogin: () => {
        const child = fakeChild();
        setImmediate(() => {
          child.stderr.write("fx login: profile is broken\n");
          setImmediate(() => child.exit(2));
        });
        return child;
      },
    });
    const status = await h.pool.signInStart({ accountId: "default" });
    expect(status.flow).toMatchObject({ phase: "failed", active: false, message: "Google sign-in failed: Profile is broken" });
  });

  it("never falls back to a disabled account", async () => {
    const h = await harness();
    await h.pool.updateAccount({ accountId: "default", enabled: false });
    await h.pool.addAccount({ label: "AI 2" }); // enabled, not signed in
    const a2 = h.pool.listAccounts().at(-1)!;
    expect(await h.env("t1")).toBe(a2.fxHome);
    expect(await h.env(null)).toBe(a2.fxHome);
    await h.pool.updateAccount({ accountId: a2.id, enabled: false });
    expect(await h.pool.contributeEnv({ threadId: "t1", projectId: null, hostId: "h" })).toEqual([]);
    expect(await h.pool.contributeEnv({ threadId: null, projectId: null, hostId: "h" })).toEqual([]);
  });

  it("keeps a terminal re-login made while a probe ran, and an auth failure that lands mid-probe", async () => {
    let gate = deferred<RunResult>();
    const h = await harness({ runStatus: () => gate.promise });
    const a = await addSignedIn(h, "AI 1");
    await signIn(a.fxHome, h.clock.now - 10_000);

    // 1. Probe starts, the user signs in again in a terminal, the probe answers "expired".
    const probe = h.pool.refreshStatus({ accountId: a.id });
    await flush();
    await signIn(a.fxHome, h.clock.now + 1_000);
    h.clock.now += 2_000;
    gate.resolve(statusJson({ auth: "missing", auth_expired: true }));
    await probe;
    expect((await h.pool.status()).accounts.find((x) => x.id === a.id)?.signedIn).toBe(true);

    // 2. A turn's auth failure lands in the same millisecond a probe started.
    gate = deferred<RunResult>();
    expect(await h.env("t1")).toBe(a.fxHome);
    const second = h.pool.refreshStatus({ accountId: a.id });
    await flush();
    h.pool.noteAuthFailure({ threadId: "t1" });
    gate.resolve(OK_STATUS);
    await second;
    expect(h.pool.getAccount(a.id)?.status?.auth).toBe("expired");
  });

  it("lets a caller stop waiting without killing the shared probe", async () => {
    const gate = deferred<RunResult>();
    let probeSignal: AbortSignal | undefined;
    const h = await harness({
      runStatus: (_cmd, _home, signal) => {
        probeSignal = signal;
        return gate.promise;
      },
    });
    const a = await addSignedIn(h, "AI 1");
    const controller = new AbortController();
    const cli = h.pool.refreshStatus({ accountId: a.id, signal: controller.signal });
    const ui = h.pool.refreshStatus({ accountId: a.id });
    await flush();
    controller.abort();
    await cli;
    expect(probeSignal?.aborted).toBe(false);
    gate.resolve(OK_STATUS);
    await ui;
    expect(h.pool.getAccount(a.id)?.status?.auth).toBe("ok");
  });

  it("carries sessions whose id starts with _ or -", async () => {
    const h = await harness();
    const a = await addSignedIn(h, "AI 1");
    const b = await addSignedIn(h, "AI 2");
    (h.pool as unknown as { resolveProviderThreadId: unknown }).resolveProviderThreadId = async () => "_x9-abc";
    await mkdir(sessionDir(a.fxHome, "_x9-abc"), { recursive: true });
    await writeFile(path.join(sessionDir(a.fxHome, "_x9-abc"), "log.jsonl"), "log");
    expect(await h.env("t1")).toBe(a.fxHome);
    await h.pool.updateAccount({ accountId: a.id, enabled: false });
    expect(await h.env("t1")).toBe(b.fxHome);
    expect(await readFile(path.join(sessionDir(b.fxHome, "_x9-abc"), "log.jsonl"), "utf8")).toBe("log");
  });

  it("exits non-zero from `bb fx login --callback` when Google rejects the code", async () => {
    const h = await harness();
    const cli = createFxCli(h.pool, () => h.clock.now);
    const ctx = { signal: new AbortController().signal };
    const start = await cli.run(["login"], ctx);
    expect(start.exitCode).toBe(0);
    const child = h.children[0]!;
    child.stdin.on("data", () => {
      child.stderr.write("fx login: failed to sign in\n");
      setImmediate(() => child.exit(1));
    });
    const result = await cli.run(["login", "default", "--callback", CALLBACK], ctx);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Google sign-in failed: Failed to sign in");
  });
});
