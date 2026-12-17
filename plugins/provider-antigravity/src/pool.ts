import { randomBytes, randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { chmod, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ExperimentalPluginProviderEnvEntry,
  ExperimentalPluginProviderEnvHealth,
  PluginKvStorage,
  PluginTurnFailedEvent,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  SIGN_IN_PROMPT,
  agyErrorMessage,
  copyTokenAtomically,
  defaultAppDataDir,
  defaultRunUsage,
  defaultSpawnLogin,
  ensureProfileShim,
  ensureProfilesRoot,
  killChild,
  loginResponse,
  nonInteractiveCliEnvEntries,
  parseAuthorizationUrl,
  parseJsonTail,
  prependPathDir,
  readTokenInDir,
  resolveAgy,
  summarizeAgyError,
  usageWindowsFromAnswer,
  type LoginSpawner,
  type TokenInfo,
  type UsageRunner,
} from "./agy.js";
import {
  usageSnapshotSchema,
  usageWindowSchema,
  type AccountSummary,
  type PoolStatus,
  type SignInFlow,
  type UsageSnapshot,
  type UsageWindow,
} from "./contract.js";
import { copySessionFiles, type SessionCarryover } from "./session-carryover.js";

const ACCOUNTS_KV_KEY = "antigravity:accounts:v1";
const PINS_KV_KEY = "antigravity:pins:v1";

export const USAGE_CACHE_TTL_MS = 3 * 60_000;
export const BACKGROUND_REFRESH_STALE_MS = 5 * 60_000;
export const MAX_THREAD_PINS = 2_000;
const EXHAUSTED_USED_PERCENT = 99;
/** How long a mid-turn rate limit benches an account when the failure names no reset time. */
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;
/** Upper bound on a mid-turn rate-limit cooldown; past it, polled usage decides alone. */
export const MAX_RATE_LIMIT_COOLDOWN_MS = 60 * 60_000;
/** Budget for finding and copying a thread's session when it changes account (BB allows 5 s per contribution). */
export const SESSION_CARRYOVER_TIMEOUT_MS = 2_500;

const LINK_WAIT_MS = 5_000;
const SUBMIT_WAIT_MS = 20_000;
const FLOW_TIMEOUT_MS = 5 * 60_000;
const OUTPUT_CAP = 64 * 1024;
const KILL_GRACE_MS = 2_500;
const KILL_WAIT_MS = 1_000;

const storedAccountSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  email: z.string().nullable(),
  appDataDir: z.string().min(1),
  managed: z.boolean(),
  enabled: z.boolean(),
  createdAt: z.number().int().nonnegative(),
  lastUsedAt: z.number().int().nonnegative().nullable(),
  lastAssignedAt: z.number().int().nonnegative().nullable(),
});

export type StoredAccount = z.infer<typeof storedAccountSchema>;

const cachedUsageEntrySchema = z.object({
  credential: z.string(),
  fetchedAt: z.number().int().nonnegative(),
  observedAt: z.number().int().nonnegative().nullable(),
  snapshot: usageSnapshotSchema,
  lastOkWindows: z.array(usageWindowSchema).nullable().default(null),
});

type CachedUsageEntry = z.infer<typeof cachedUsageEntrySchema>;

const persistedAccountsSchema = z.object({
  version: z.literal(1),
  defaultUnlinked: z.boolean().default(false),
  accounts: z.array(storedAccountSchema),
  usageCache: z.record(z.string(), cachedUsageEntrySchema).default({}),
});

const persistedPinSchema = z.object({
  accountId: z.string().min(1),
  lastUsedAt: z.number().int().nonnegative(),
});

const persistedPinsSchema = z.object({
  version: z.literal(1),
  pins: z.record(z.string(), persistedPinSchema),
});

type ThreadPin = z.infer<typeof persistedPinSchema>;

export interface RoutingCandidate {
  account: StoredAccount;
  usage: UsageSnapshot | null;
  lastOkWindows?: readonly UsageWindow[] | null;
  /** Epoch ms until which a live rate-limit failure benches this account. */
  cooldownUntilMs?: number | null;
}

export interface GeminiQuotaAssessment {
  exhausted: boolean;
  /** True when the latest usage probe errored and no last-known good windows exist. */
  degraded: boolean;
  bottleneckUsed: number;
  weeklyUsed: number;
  fiveHourUsed: number;
  /** Earliest timestamp (epoch ms) at which all currently exhausted Gemini windows have reset. */
  unblockAtMs: number;
}

function windowResetMs(window: UsageWindow): number | null {
  if (!window.resetsAt) return null;
  const parsed = Date.parse(window.resetsAt);
  return Number.isFinite(parsed) ? parsed : null;
}

function effectiveWindowUsed(window: UsageWindow | undefined, now: number): number {
  if (!window) return 0;
  const resetMs = windowResetMs(window);
  // If the reset time has already passed, the window should have refreshed.
  if (resetMs !== null && resetMs <= now) return 0;
  return Math.max(0, Math.min(100, window.usedPercent));
}

function isWindowExhausted(window: UsageWindow | undefined, now: number): boolean {
  if (!window) return false;
  if (window.usedPercent < EXHAUSTED_USED_PERCENT) return false;
  const resetMs = windowResetMs(window);
  return resetMs === null || resetMs > now;
}

function assessWindows(windows: readonly UsageWindow[], now: number): GeminiQuotaAssessment {
  const geminiWindows = windows.filter((w) => w.group === "gemini");
  const weekly = geminiWindows.find((w) => w.kind === "weekly");
  const fiveHour = geminiWindows.find((w) => w.kind === "five-hour");

  const weeklyUsed = effectiveWindowUsed(weekly, now);
  const fiveHourUsed = effectiveWindowUsed(fiveHour, now);
  const weeklyExhausted = isWindowExhausted(weekly, now);
  const fiveHourExhausted = isWindowExhausted(fiveHour, now);
  const exhausted = weeklyExhausted || fiveHourExhausted;

  let unblockAtMs = 0;
  if (exhausted) {
    const resets: number[] = [];
    if (weeklyExhausted) resets.push(windowResetMs(weekly!) ?? Number.MAX_SAFE_INTEGER);
    if (fiveHourExhausted) resets.push(windowResetMs(fiveHour!) ?? Number.MAX_SAFE_INTEGER);
    // An account blocked by both 5h and weekly only unblocks once both reset.
    unblockAtMs = Math.max(...resets);
  }

  return {
    exhausted,
    degraded: false,
    bottleneckUsed: Math.max(weeklyUsed, fiveHourUsed),
    weeklyUsed,
    fiveHourUsed,
    unblockAtMs,
  };
}

export function assessGeminiQuota(
  usage: UsageSnapshot | null,
  now: number,
  lastOkWindows?: readonly UsageWindow[] | null,
): GeminiQuotaAssessment {
  if (usage?.status === "ok") {
    return assessWindows(usage.windows, now);
  }
  if (usage?.status === "error") {
    // Preserve last-known good windows across transient probe errors so an
    // exhausted account stays exhausted instead of jumping to 0% used.
    if (lastOkWindows && lastOkWindows.length > 0) {
      return assessWindows(lastOkWindows, now);
    }
    // Never observed cleanly and latest probe failed: rank behind healthy accounts.
    return {
      exhausted: false,
      degraded: true,
      bottleneckUsed: 100,
      weeklyUsed: 100,
      fiveHourUsed: 100,
      unblockAtMs: 0,
    };
  }
  return {
    exhausted: false,
    degraded: false,
    bottleneckUsed: 0,
    weeklyUsed: 0,
    fiveHourUsed: 0,
    unblockAtMs: 0,
  };
}

/** Quota assessment that also counts a live rate-limit cooldown as exhaustion. */
export function assessCandidate(candidate: RoutingCandidate, now: number): GeminiQuotaAssessment {
  const quota = assessGeminiQuota(candidate.usage, now, candidate.lastOkWindows);
  const until = candidate.cooldownUntilMs ?? 0;
  if (until <= now) return quota;
  return { ...quota, exhausted: true, unblockAtMs: Math.max(quota.unblockAtMs, until) };
}

function isHealthy(quota: GeminiQuotaAssessment): boolean {
  return !quota.exhausted && !quota.degraded;
}

/**
 * Reads a `turn.failed` event as a quota or rate-limit failure. Returns when the
 * account should unblock (null when the event names no time), or null when the
 * failure is something else.
 */
export function rateLimitFromTurnFailure(
  event: Pick<PluginTurnFailedEvent, "errorInfo" | "rateLimits">,
  providerId: string,
): { resetsAtMs: number | null } | null {
  const { errorInfo, rateLimits } = event;
  if (rateLimits && rateLimits.providerId !== providerId) return null;
  const blocked = rateLimits?.status === "blocked";
  const quotaError =
    errorInfo !== null &&
    (errorInfo.category === "rate-limit" ||
      errorInfo.httpStatusCode === 429 ||
      /RESOURCE_EXHAUSTED|quota|rate.?limit|429/i.test(errorInfo.providerCode ?? ""));
  if (!blocked && !quotaError) return null;
  // An account blocked by several windows unblocks once the last of them resets.
  const resets = (rateLimits?.windows ?? [])
    .filter((w) => w.status === "blocked" && w.resetsAtMs !== null)
    .map((w) => w.resetsAtMs!);
  return { resetsAtMs: resets.length > 0 ? Math.max(...resets) : null };
}

/**
 * Selects the best Gemini account from eligible (enabled + signed-in + non-expired)
 * candidates:
 * 1. Exclude accounts with exhausted Gemini 5h or weekly quota (`used >= 99%`
 *    and reset in future), unless all candidates are exhausted.
 * 2. Among non-exhausted accounts, prefer healthy (non-degraded) accounts over
 *    never-observed errored accounts, then lowest `max(weeklyUsed, 5hUsed)`,
 *    tie-breaking by lowest `weeklyUsed`, then least-recently-assigned
 *    (`lastAssignedAt ?? 0`), then `createdAt` / `id`.
 * 3. If all candidates are exhausted, pick the earliest unblock reset time,
 *    breaking ties by lowest `bottleneckUsed`, then least-recently-assigned.
 *
 * A live rate-limit cooldown (`cooldownUntilMs`) counts as exhaustion until it ends.
 */
export function selectBestAccount(
  candidates: readonly RoutingCandidate[],
  now: number,
): StoredAccount | null {
  if (candidates.length === 0) return null;
  const assessed = candidates.map((c) => ({
    account: c.account,
    quota: assessCandidate(c, now),
  }));

  const available = assessed.filter((item) => !item.quota.exhausted);
  if (available.length > 0) {
    available.sort((a, b) => {
      if (a.quota.degraded !== b.quota.degraded) return a.quota.degraded ? 1 : -1;
      const bottleneckDiff = a.quota.bottleneckUsed - b.quota.bottleneckUsed;
      if (Math.abs(bottleneckDiff) > 1e-6) return bottleneckDiff;
      const weeklyDiff = a.quota.weeklyUsed - b.quota.weeklyUsed;
      if (Math.abs(weeklyDiff) > 1e-6) return weeklyDiff;
      const assignedDiff = (a.account.lastAssignedAt ?? 0) - (b.account.lastAssignedAt ?? 0);
      if (assignedDiff !== 0) return assignedDiff;
      const createdDiff = a.account.createdAt - b.account.createdAt;
      if (createdDiff !== 0) return createdDiff;
      return a.account.id.localeCompare(b.account.id);
    });
    return available[0]!.account;
  }

  assessed.sort((a, b) => {
    const unblockDiff = a.quota.unblockAtMs - b.quota.unblockAtMs;
    if (unblockDiff !== 0) return unblockDiff;
    const bottleneckDiff = a.quota.bottleneckUsed - b.quota.bottleneckUsed;
    if (Math.abs(bottleneckDiff) > 1e-6) return bottleneckDiff;
    const assignedDiff = (a.account.lastAssignedAt ?? 0) - (b.account.lastAssignedAt ?? 0);
    if (assignedDiff !== 0) return assignedDiff;
    return a.account.id.localeCompare(b.account.id);
  });
  return assessed[0]!.account;
}

function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref();
    void promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Settles with the promise's outcome, or with `{ timedOut: true }` after `ms`. */
function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error("Operation aborted."));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Operation aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function isPathStrictlyInside(parentDir: string, candidatePath: string): boolean {
  const parent = path.resolve(parentDir);
  const candidate = path.resolve(candidatePath);
  const rel = path.relative(parent, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

interface ActiveFlow {
  id: string;
  mode: "add" | "reauth";
  accountId: string;
  requestedLabel: string | null;
  targetDir: string;
  phase: "starting" | "waiting" | "verifying";
  authorizationUrl: string | null;
  state: string | null;
  message: string | null;
  child: ChildProcess;
  cleanupTempHome: () => Promise<void>;
  output: string;
  streams: { stdout: string; stderr: string };
  timer: NodeJS.Timeout;
  linkReady: Promise<void>;
  exited: Promise<number | null>;
  finalized: Promise<void>;
}

export interface AntigravityPoolDeps {
  kv: PluginKvStorage;
  pluginDataDir: string;
  home?: string;
  now?: () => number;
  flowTimeoutMs?: number;
  killGraceMs?: number;
  killWaitMs?: number;
  submitWaitMs?: number;
  usageCacheTtlMs?: number;
  backgroundStaleMs?: number;
  maxThreadPins?: number;
  baseEnv?: () => NodeJS.ProcessEnv;
  basePath?: () => string | undefined;
  resolveAgy?: (excludeDir?: string) => Promise<string | null>;
  ensureShim?: (shimDir: string) => Promise<string>;
  spawnLogin?: LoginSpawner;
  runUsage?: UsageRunner;
  onChanged?: () => void;
  logWarn?: (message: string) => void;
  logInfo?: (message: string) => void;
  /** Finds the `agy` session id BB keeps for a thread (its latest `thread/identity`). */
  resolveProviderThreadId?: (threadId: string, signal: AbortSignal) => Promise<string | null>;
  carryOverSession?: SessionCarryover;
  carryoverTimeoutMs?: number;
}

export class AntigravityPool {
  private readonly kv: PluginKvStorage;
  private readonly home: string;
  private readonly profilesRoot: string;
  private readonly shimDir: string;
  private readonly now: () => number;
  private readonly flowTimeoutMs: number;
  private readonly killGraceMs: number;
  private readonly killWaitMs: number;
  private readonly submitWaitMs: number;
  private readonly usageCacheTtlMs: number;
  private readonly backgroundStaleMs: number;
  private readonly maxThreadPins: number;
  private readonly baseEnv: () => NodeJS.ProcessEnv;
  private readonly basePath: () => string | undefined;
  private readonly resolveCmd: (excludeDir?: string) => Promise<string | null>;
  private readonly ensureShimFn: (shimDir: string) => Promise<string>;
  private readonly spawnLogin: LoginSpawner;
  private readonly runUsage: UsageRunner;
  private readonly onChanged: () => void;
  private readonly logWarn: (message: string) => void;
  private readonly logInfo: (message: string) => void;
  private readonly resolveProviderThreadId: (
    threadId: string,
    signal: AbortSignal,
  ) => Promise<string | null>;
  private readonly carryOverSession: SessionCarryover;
  private readonly carryoverTimeoutMs: number;
  private readonly shutdown = new AbortController();

  private accounts: StoredAccount[] = [];
  private defaultUnlinked = false;
  private usageCache = new Map<string, CachedUsageEntry>();
  private pins = new Map<string, ThreadPin>();
  /** Accounts a live turn failure reported as rate-limited, until epoch ms. In memory only. */
  private rateLimitedUntil = new Map<string, number>();
  /** Session copies in progress, by thread, so a second env request waits for the first. */
  private carryovers = new Map<string, Promise<void>>();
  private cachedAgyPath: string | null = null;
  private shimReady = false;
  private managedShimWarned = false;

  private active: ActiveFlow | null = null;
  private stopping: { flow: ActiveFlow; done: Promise<boolean> } | null = null;
  private lingering: ActiveFlow | null = null;
  private finished: SignInFlow | null = null;
  private lifecycle: Promise<void> = Promise.resolve();
  private persistChain: Promise<void> = Promise.resolve();
  private disposed = false;

  // Deduplicated per-account in-flight usage probes + generation counter to prevent stale overwrites.
  private usageInFlight = new Map<
    string,
    { credential: string; generation: number; run: Promise<UsageSnapshot> }
  >();
  private usageGeneration = new Map<string, number>();

  constructor(deps: AntigravityPoolDeps) {
    this.kv = deps.kv;
    this.home = deps.home ?? os.homedir();
    this.profilesRoot = path.join(deps.pluginDataDir, "profiles");
    this.shimDir = path.join(deps.pluginDataDir, "bin");
    this.now = deps.now ?? (() => Date.now());
    this.flowTimeoutMs = deps.flowTimeoutMs ?? FLOW_TIMEOUT_MS;
    this.killGraceMs = deps.killGraceMs ?? KILL_GRACE_MS;
    this.killWaitMs = deps.killWaitMs ?? KILL_WAIT_MS;
    this.submitWaitMs = deps.submitWaitMs ?? SUBMIT_WAIT_MS;
    this.usageCacheTtlMs = deps.usageCacheTtlMs ?? USAGE_CACHE_TTL_MS;
    this.backgroundStaleMs = deps.backgroundStaleMs ?? BACKGROUND_REFRESH_STALE_MS;
    this.maxThreadPins = deps.maxThreadPins ?? MAX_THREAD_PINS;
    this.baseEnv = deps.baseEnv ?? (() => process.env);
    this.basePath = deps.basePath ?? (() => this.baseEnv().PATH);
    this.resolveCmd = deps.resolveAgy ?? ((excludeDir) => resolveAgy(this.basePath(), excludeDir));
    this.ensureShimFn = deps.ensureShim ?? ensureProfileShim;
    this.spawnLogin = deps.spawnLogin ?? defaultSpawnLogin;
    this.runUsage = deps.runUsage ?? defaultRunUsage;
    this.onChanged = deps.onChanged ?? (() => {});
    this.logWarn = deps.logWarn ?? (() => {});
    this.logInfo = deps.logInfo ?? (() => {});
    this.resolveProviderThreadId = deps.resolveProviderThreadId ?? (async () => null);
    this.carryOverSession = deps.carryOverSession ?? copySessionFiles;
    this.carryoverTimeoutMs = deps.carryoverTimeoutMs ?? SESSION_CARRYOVER_TIMEOUT_MS;
  }

  getProfilesRoot(): string {
    return this.profilesRoot;
  }

  getShimDir(): string {
    return this.shimDir;
  }

  private async ensureShimReady(): Promise<boolean> {
    if (this.shimReady) return true;
    try {
      await this.ensureShimFn(this.shimDir);
      this.shimReady = true;
      this.managedShimWarned = false;
      return true;
    } catch (error) {
      if (!this.managedShimWarned) {
        this.managedShimWarned = true;
        this.logWarn(
          `Failed to write Antigravity profile shim: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return false;
    }
  }

  private async resolveManagedAgyPath(): Promise<string | null> {
    const shimOk = await this.ensureShimReady();
    if (!shimOk) return null;
    if (!this.cachedAgyPath) {
      this.cachedAgyPath = await this.resolveCmd(this.shimDir);
    }
    return this.cachedAgyPath;
  }

  async initialize(): Promise<void> {
    await ensureProfilesRoot(this.profilesRoot, this.home);
    await this.ensureShimReady();
    this.cachedAgyPath = await this.resolveCmd(this.shimDir);

    const rawAccounts = await this.kv.get(ACCOUNTS_KV_KEY);
    if (rawAccounts !== undefined && rawAccounts !== null) {
      const parsed = persistedAccountsSchema.safeParse(rawAccounts);
      if (parsed.success) {
        this.accounts = parsed.data.accounts;
        this.defaultUnlinked = parsed.data.defaultUnlinked;
        this.usageCache = new Map(Object.entries(parsed.data.usageCache));
      } else {
        this.logWarn("Stored Antigravity account state was invalid; starting fresh.");
      }
    }

    const rawPins = await this.kv.get(PINS_KV_KEY);
    if (rawPins !== undefined && rawPins !== null) {
      const parsed = persistedPinsSchema.safeParse(rawPins);
      if (parsed.success) {
        this.pins = new Map(Object.entries(parsed.data.pins));
      }
    }

    // Auto-import the existing default ~/.gemini/antigravity-cli account on first boot
    // when the registry is empty and the user has not explicitly unlinked it.
    if (this.accounts.length === 0 && !this.defaultUnlinked) {
      const defaultDir = defaultAppDataDir(this.home);
      const token = await readTokenInDir(defaultDir);
      if (token.signedIn) {
        this.accounts.push({
          id: "default",
          label: "Default",
          email: token.email,
          appDataDir: defaultDir,
          managed: false,
          enabled: true,
          createdAt: this.now(),
          lastUsedAt: null,
          lastAssignedAt: null,
        });
        await this.persistAccounts();
      }
    }
  }

  private assertRunning(): void {
    if (this.disposed) throw new Error("The Antigravity pool service is shutting down.");
  }

  private persistAccounts(): Promise<void> {
    const payload = {
      version: 1 as const,
      defaultUnlinked: this.defaultUnlinked,
      accounts: this.accounts.map((a) => ({ ...a })),
      usageCache: Object.fromEntries(this.usageCache.entries()),
    };
    const next = this.persistChain.then(async () => {
      if (this.disposed) return;
      await this.kv.set(ACCOUNTS_KV_KEY, payload);
    });
    this.persistChain = next.catch(() => {});
    return next;
  }

  private persistPins(): Promise<void> {
    this.prunePinsInPlace();
    const payload = {
      version: 1 as const,
      pins: Object.fromEntries(this.pins.entries()),
    };
    const next = this.persistChain.then(async () => {
      if (this.disposed) return;
      await this.kv.set(PINS_KV_KEY, payload);
    });
    this.persistChain = next.catch(() => {});
    return next;
  }

  private persistAccountsQuietly(): void {
    void this.persistAccounts().catch((error) => {
      this.logWarn(
        `Failed to persist Antigravity accounts: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  private persistPinsQuietly(): void {
    void this.persistPins().catch((error) => {
      this.logWarn(
        `Failed to persist Antigravity thread pins: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  private prunePinsInPlace(): void {
    if (this.pins.size <= this.maxThreadPins) return;
    const entries = [...this.pins.entries()].sort((a, b) => b[1].lastUsedAt - a[1].lastUsedAt);
    this.pins = new Map(entries.slice(0, this.maxThreadPins));
  }

  private notifyChanged(): void {
    if (!this.disposed) this.onChanged();
  }

  private flowView(): SignInFlow | null {
    if (this.active) {
      return {
        id: this.active.id,
        mode: this.active.mode,
        accountId: this.active.accountId,
        label: this.active.requestedLabel,
        phase: this.active.phase,
        authorizationUrl: this.active.authorizationUrl,
        message: this.active.message,
        active: true,
      };
    }
    return this.finished;
  }

  listStoredAccounts(): readonly StoredAccount[] {
    return this.accounts;
  }

  getStoredAccount(accountId: string): StoredAccount | undefined {
    return this.accounts.find((a) => a.id === accountId);
  }

  resolveAccountByIdentifier(identifier: string): StoredAccount | null {
    const trimmed = identifier.trim();
    if (!trimmed) return null;
    const byId = this.accounts.find((a) => a.id === trimmed);
    if (byId) return byId;
    const lower = trimmed.toLowerCase();
    const byEmail = this.accounts.filter((a) => a.email?.toLowerCase() === lower);
    if (byEmail.length === 1) return byEmail[0]!;
    if (byEmail.length > 1) {
      throw new Error(`Multiple accounts match email "${trimmed}". Specify the account ID instead.`);
    }
    const byLabel = this.accounts.filter((a) => a.label.toLowerCase() === lower);
    if (byLabel.length === 1) return byLabel[0]!;
    if (byLabel.length > 1) {
      throw new Error(`Multiple accounts match label "${trimmed}". Specify the account ID instead.`);
    }
    return null;
  }

  getPinnedAccountId(threadId: string): string | null {
    return this.pins.get(threadId)?.accountId ?? null;
  }

  private pinnedCountsByAccount(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const pin of this.pins.values()) {
      counts.set(pin.accountId, (counts.get(pin.accountId) ?? 0) + 1);
    }
    return counts;
  }

  private validCachedEntry(accountId: string, token: TokenInfo): CachedUsageEntry | null {
    const entry = this.usageCache.get(accountId);
    if (!entry) return null;
    if (!token.signedIn || !token.credential) return null;
    if (entry.credential !== token.credential) return null;
    return entry;
  }

  private async ensureCommand(): Promise<string | null> {
    const cmd = await this.resolveCmd(this.shimDir);
    this.cachedAgyPath = cmd;
    return cmd;
  }

  async status(): Promise<PoolStatus> {
    const accounts = [...this.accounts];
    const [command, tokens] = await Promise.all([
      this.ensureCommand(),
      Promise.all(accounts.map((a) => readTokenInDir(a.appDataDir))),
    ]);
    const pinCounts = this.pinnedCountsByAccount();
    const now = this.now();
    let emailUpdated = false;

    const summaries: AccountSummary[] = accounts.map((account, index) => {
      const token = tokens[index]!;
      if (token.signedIn && token.email && token.email !== account.email) {
        account.email = token.email;
        emailUpdated = true;
      }
      const cached = this.validCachedEntry(account.id, token);
      const usage = cached?.snapshot ?? null;
      const exhausted =
        token.signedIn && (usage?.status === "ok" || (usage?.status === "error" && cached?.lastOkWindows))
          ? assessGeminiQuota(usage, now, cached?.lastOkWindows).exhausted
          : false;

      return {
        id: account.id,
        label: account.label,
        email: account.email,
        managed: account.managed,
        enabled: account.enabled,
        signedIn: token.signedIn,
        exhausted,
        pinnedThreadCount: pinCounts.get(account.id) ?? 0,
        createdAt: account.createdAt,
        lastUsedAt: account.lastUsedAt,
        lastAssignedAt: account.lastAssignedAt,
        usage,
        observedAt: cached?.observedAt ?? null,
      };
    });

    if (emailUpdated) {
      this.persistAccountsQuietly();
    }

    return {
      installed: command !== null,
      accounts: summaries,
      flow: this.flowView(),
    };
  }

  /**
   * Collects usage for a single account. Never collects other accounts as a side effect.
   * Deduplicates concurrent non-forced reads per account+credential.
   */
  async getAccountUsage(
    accountId: string,
    options?: { force?: boolean; signal?: AbortSignal },
  ): Promise<{ account: StoredAccount; observedAt: number | null; snapshot: UsageSnapshot }> {
    const account = this.getStoredAccount(accountId);
    if (!account) {
      throw new Error(`Antigravity account "${accountId}" not found.`);
    }
    const force = options?.force === true;
    const callerSignal = options?.signal;
    if (callerSignal?.aborted) {
      throw new Error("Operation aborted.");
    }

    const [command, token] = await Promise.all([
      this.ensureCommand(),
      readTokenInDir(account.appDataDir),
    ]);
    this.assertRunning();

    if (token.signedIn && token.email && token.email !== account.email) {
      account.email = token.email;
      this.persistAccountsQuietly();
    }

    const existingCache = this.usageCache.get(accountId);
    const matchingCache = this.validCachedEntry(accountId, token);

    if (command === null) {
      return {
        account,
        observedAt: matchingCache?.observedAt ?? null,
        snapshot: { status: "not_installed" },
      };
    }
    if (!token.signedIn || !token.credential) {
      return {
        account,
        observedAt: null,
        snapshot: { status: "unauthenticated" },
      };
    }

    if (
      !force &&
      matchingCache &&
      matchingCache.snapshot.status === "ok" &&
      this.now() - matchingCache.fetchedAt < this.usageCacheTtlMs
    ) {
      return {
        account,
        observedAt: matchingCache.observedAt,
        snapshot: matchingCache.snapshot,
      };
    }

    const credential = token.credential;
    const inFlight = this.usageInFlight.get(accountId);
    if (!force && inFlight && inFlight.credential === credential) {
      const snapshot = await raceAbort(inFlight.run, callerSignal);
      const latest = this.usageCache.get(accountId);
      return {
        account,
        observedAt: latest?.credential === credential ? latest.observedAt : null,
        snapshot,
      };
    }

    const generation = (this.usageGeneration.get(accountId) ?? 0) + 1;
    this.usageGeneration.set(accountId, generation);

    // For forced calls with a caller AbortSignal (e.g. CLI cancel or background
    // service stop), propagate abort directly to the subprocess. For shared
    // non-forced probes, keep shutdown-only on the subprocess and race callerSignal.
    const probeSignal =
      force && callerSignal
        ? AbortSignal.any([this.shutdown.signal, callerSignal])
        : this.shutdown.signal;

    const run = (async (): Promise<UsageSnapshot> => {
      this.assertRunning();
      const result = await this.runUsage(command, account.appDataDir, probeSignal);
      this.assertRunning();
      if (force && callerSignal?.aborted) {
        throw new Error("Operation aborted.");
      }
      const now = this.now();
      const sameCred = existingCache?.credential === credential;
      const prevObserved = sameCred ? existingCache.observedAt : null;
      const prevLastOkWindows = sameCred
        ? (existingCache.lastOkWindows ??
          (existingCache.snapshot.status === "ok" ? existingCache.snapshot.windows : null))
        : null;

      let snapshot: UsageSnapshot;
      let observedAt = prevObserved;
      let lastOkWindows: UsageWindow[] | null = prevLastOkWindows;

      if (SIGN_IN_PROMPT.test(result.stdout + result.stderr)) {
        snapshot = { status: "expired" };
        lastOkWindows = null;
      } else {
        const parsed = parseJsonTail(result.stdout);
        const windows = parsed ? usageWindowsFromAnswer(parsed) : null;
        if (windows) {
          snapshot = {
            status: "ok",
            accountEmail: account.email,
            windows,
            fetchedAt: new Date(now).toISOString(),
          };
          observedAt = now;
          lastOkWindows = windows;
        } else {
          const { message, verificationUrl } = summarizeAgyError(result.stderr, result.stdout);
          snapshot = {
            status: "error",
            message: message ?? "agy usage --json returned an unreadable answer.",
            ...(verificationUrl ? { verificationUrl } : {}),
          };
        }
      }

      // Only the latest generation for a still-registered account updates the cache.
      if (
        this.usageGeneration.get(accountId) === generation &&
        this.getStoredAccount(accountId)
      ) {
        this.usageCache.set(accountId, {
          credential,
          fetchedAt: now,
          observedAt,
          snapshot,
          lastOkWindows,
        });
        await this.persistAccounts();
        this.notifyChanged();
      }
      return snapshot;
    })();

    const entry = { credential, generation, run };
    if (!force || !callerSignal) {
      this.usageInFlight.set(accountId, entry);
      void run.then(
        () => {
          if (this.usageInFlight.get(accountId) === entry) {
            this.usageInFlight.delete(accountId);
          }
        },
        () => {
          if (this.usageInFlight.get(accountId) === entry) {
            this.usageInFlight.delete(accountId);
          }
        },
      );
    }
    const snapshot = await raceAbort(run, !force ? callerSignal : undefined);
    const latest = this.usageCache.get(accountId);
    return {
      account,
      observedAt: latest?.credential === credential ? latest.observedAt : null,
      snapshot,
    };
  }

  /** Refreshes one account or all enabled accounts sequentially (for Settings / CLI / background service). */
  async refreshUsage(options?: {
    accountId?: string;
    force?: boolean;
    staleOnlyMs?: number;
    signal?: AbortSignal;
  }): Promise<PoolStatus> {
    if (options?.accountId) {
      await this.getAccountUsage(options.accountId, {
        force: options.force ?? true,
        signal: options.signal,
      });
      return this.status();
    }

    const targets = [...this.accounts].filter((a) => a.enabled);
    for (const account of targets) {
      if (this.disposed || options?.signal?.aborted) break;
      if (options?.staleOnlyMs !== undefined) {
        const token = await readTokenInDir(account.appDataDir);
        if (!token.signedIn) continue;
        const cached = this.validCachedEntry(account.id, token);
        if (cached && this.now() - cached.fetchedAt < options.staleOnlyMs) {
          continue;
        }
      }
      try {
        await this.getAccountUsage(account.id, {
          force: options?.force ?? true,
          signal: options?.signal,
        });
      } catch {
        // Keep refreshing remaining accounts on per-account errors (or exit loop on abort).
        if (options?.signal?.aborted) break;
      }
    }
    return this.status();
  }

  private async collectEligible(now: number): Promise<{
    eligible: RoutingCandidate[];
    staleIds: string[];
    managedAgyPath: string | null;
  } | null> {
    const accounts = [...this.accounts];
    if (this.disposed || accounts.length === 0) return null;

    const hasManaged = accounts.some((a) => a.managed && a.enabled);
    const [tokens, managedAgyPath] = await Promise.all([
      Promise.all(accounts.map((a) => readTokenInDir(a.appDataDir))),
      hasManaged ? this.resolveManagedAgyPath() : Promise.resolve(null),
    ]);
    if (this.disposed) return null;

    const eligible: RoutingCandidate[] = [];
    const staleIds: string[] = [];

    for (let i = 0; i < accounts.length; i += 1) {
      const account = accounts[i]!;
      const token = tokens[i]!;
      if (!this.getStoredAccount(account.id)) continue;
      if (!account.enabled || !token.signedIn) continue;
      if (account.managed && managedAgyPath === null) continue;

      const cached = this.validCachedEntry(account.id, token);
      if (cached?.snapshot.status === "expired" || cached?.snapshot.status === "unauthenticated") {
        continue;
      }
      if (!cached || now - cached.fetchedAt >= this.usageCacheTtlMs) {
        staleIds.push(account.id);
      }
      eligible.push({
        account,
        usage: cached?.snapshot ?? null,
        lastOkWindows: cached?.lastOkWindows ?? null,
        cooldownUntilMs: this.cooldownUntil(account.id, now),
      });
    }

    return { eligible, staleIds, managedAgyPath };
  }

  /**
   * True when the pool has at least one eligible healthy account other than
   * `excludeAccountId` (enabled, signed in, non-expired, Gemini quota not
   * exhausted, not degraded, and not cooling down).
   */
  async hasHealthyAlternative(excludeAccountId?: string): Promise<boolean> {
    const now = this.now();
    const loaded = await this.collectEligible(now);
    if (!loaded) return false;
    return loaded.eligible.some(
      (candidate) =>
        candidate.account.id !== excludeAccountId &&
        isHealthy(assessCandidate(candidate, now)),
    );
  }

  /**
   * Non-blocking per-thread / host environment contribution for BB 0.51.0's
   * built-in `acp-antigravity` provider. Never spawns subprocesses.
   */
  async contributeEnv(context: {
    threadId: string | null;
    projectId: string | null;
    hostId: string;
  }): Promise<ExperimentalPluginProviderEnvEntry[]> {
    const now = this.now();
    const loaded = await this.collectEligible(now);
    if (!loaded) return [];
    const { eligible, staleIds, managedAgyPath } = loaded;

    let selected: StoredAccount | null = null;
    let pinChanged = false;
    let accountTimingChanged = false;

    // Set when an existing thread moves to another account: its session follows.
    let movedFrom: StoredAccount | null = null;

    if (context.threadId !== null) {
      const threadId = context.threadId;
      const existingPin = this.pins.get(threadId);
      const pinned = existingPin
        ? eligible.find((c) => c.account.id === existingPin.accountId)
        : undefined;

      let target: StoredAccount | null;
      if (!pinned || isHealthy(assessCandidate(pinned, now))) {
        target = pinned?.account ?? selectBestAccount(eligible, now);
      } else {
        // The pinned account is exhausted, degraded or rate-limited. Move only to
        // a healthy account: when every account is blocked, moving the session
        // gains nothing.
        const best = selectBestAccount(eligible, now);
        const bestCandidate = eligible.find((c) => c.account === best);
        target =
          bestCandidate && isHealthy(assessCandidate(bestCandidate, now))
            ? bestCandidate.account
            : pinned.account;
      }

      if (target && existingPin && target.id === existingPin.accountId) {
        selected = target;
        existingPin.lastUsedAt = now;
        selected.lastUsedAt = now;
        pinChanged = true;
        accountTimingChanged = true;
      } else if (target) {
        selected = target;
        this.pins.set(threadId, { accountId: selected.id, lastUsedAt: now });
        const maxAssigned = this.accounts.reduce(
          (max, a) => Math.max(max, a.lastAssignedAt ?? 0),
          0,
        );
        selected.lastAssignedAt = Math.max(now, maxAssigned + 1);
        selected.lastUsedAt = now;
        pinChanged = true;
        accountTimingChanged = true;
        const previous = existingPin ? this.getStoredAccount(existingPin.accountId) : undefined;
        if (previous) {
          movedFrom = previous;
          this.logInfo(
            `Antigravity thread ${threadId} moved from account ${previous.id} to ${selected.id}: ${
              pinned ? "its account is out of quota or rate-limited" : "its account is unavailable"
            }.`,
          );
        }
      }
    } else {
      // Host-scoped health/model/command listing: use the best healthy account without creating a pin.
      selected = selectBestAccount(eligible, now);
    }

    if (staleIds.length > 0 && !this.disposed) {
      // Refresh one stale, non-in-flight account asynchronously without blocking contributeEnv.
      const nextStale = staleIds.find((id) => !this.usageInFlight.has(id));
      if (nextStale) {
        void this.getAccountUsage(nextStale, { force: false }).catch(() => {});
      }
    }

    if (pinChanged) this.persistPinsQuietly();
    if (accountTimingChanged) this.persistAccountsQuietly();

    if (!selected) return [];
    if (context.threadId !== null) {
      if (movedFrom) {
        this.notifyChanged();
        await this.carryOverThreadSession(context.threadId, movedFrom, selected);
      } else {
        // A concurrent request may be copying this thread's session right now.
        await this.carryovers.get(context.threadId);
      }
    }
    return this.buildEnvEntriesForAccount(selected, managedAgyPath);
  }

  private cooldownUntil(accountId: string, now: number): number | null {
    const until = this.rateLimitedUntil.get(accountId);
    if (until === undefined) return null;
    if (until <= now) {
      this.rateLimitedUntil.delete(accountId);
      return null;
    }
    return until;
  }

  /**
   * Records that a turn on `threadId` failed on a quota or rate limit. Benches the
   * thread's account until `resetsAtMs` (or a short default, capped either way), so
   * the next turn or BB's retry moves to a healthy account without waiting for the
   * usage poll, and re-reads that account's usage. Returns the benched account id.
   */
  noteThreadRateLimit(input: { threadId: string; resetsAtMs: number | null }): string | null {
    if (this.disposed) return null;
    const accountId = this.pins.get(input.threadId)?.accountId;
    if (!accountId || !this.getStoredAccount(accountId)) return null;
    const now = this.now();
    const until =
      input.resetsAtMs !== null && input.resetsAtMs > now
        ? Math.min(input.resetsAtMs, now + MAX_RATE_LIMIT_COOLDOWN_MS)
        : now + DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    this.rateLimitedUntil.set(accountId, Math.max(this.cooldownUntil(accountId, now) ?? 0, until));
    this.logInfo(
      `Antigravity account ${accountId} hit a rate limit on thread ${input.threadId}; routing around it until ${new Date(until).toISOString()}.`,
    );
    void this.getAccountUsage(accountId, { force: true }).catch(() => {});
    this.notifyChanged();
    return accountId;
  }

  /**
   * Copies the thread's `agy` session from one account's app-data dir to another's
   * so BB's `session/resume` finds it after the switch. Never throws and never
   * takes longer than `carryoverTimeoutMs`: on a miss, BB starts a new session.
   */
  private carryOverThreadSession(
    threadId: string,
    from: StoredAccount,
    to: StoredAccount,
  ): Promise<void> {
    const controller = new AbortController();
    const signal = AbortSignal.any([this.shutdown.signal, controller.signal]);
    // Moves of one thread run in order, so a second move never reads a profile
    // the first is still writing. The previous copy never rejects.
    const previous = this.carryovers.get(threadId);
    const work = (async () => {
      await previous;
      const providerThreadId = await this.resolveProviderThreadId(threadId, signal);
      if (!providerThreadId || signal.aborted) return null;
      return this.carryOverSession({
        providerThreadId,
        fromDir: from.appDataDir,
        toDir: to.appDataDir,
        signal,
      });
    })();
    const done = withDeadline(work, this.carryoverTimeoutMs)
      .then((outcome) => {
        if (outcome.timedOut) {
          this.logWarn(
            `Copying Antigravity thread ${threadId}'s session to account ${to.id} took over ${this.carryoverTimeoutMs} ms; the thread may start a new session.`,
          );
        } else if (outcome.value && outcome.value.copied.length > 0) {
          this.logInfo(
            `Carried Antigravity thread ${threadId}'s session from account ${from.id} to ${to.id} (${outcome.value.copied.join(", ")}).`,
          );
        }
      })
      .catch((error: unknown) => {
        this.logWarn(
          `Could not copy Antigravity thread ${threadId}'s session to account ${to.id}: ${errorText(error)}`,
        );
      })
      .finally(() => {
        controller.abort();
        if (this.carryovers.get(threadId) === done) this.carryovers.delete(threadId);
      });
    this.carryovers.set(threadId, done);
    return done;
  }

  private buildEnvEntriesForAccount(
    account: StoredAccount,
    managedAgyPath: string | null,
  ): ExperimentalPluginProviderEnvEntry[] {
    if (account.managed && managedAgyPath === null) {
      return [];
    }
    const entries: ExperimentalPluginProviderEnvEntry[] = [
      {
        name: "ANTIGRAVITY_APP_DATA_DIR",
        value: account.appDataDir,
        reason: `Route Antigravity profile to account ${account.label || account.id}`,
      },
      {
        name: "AGY_ACP_FORCE_FILE_STORAGE",
        value: "1",
        reason: "Use file-backed OAuth token storage in Antigravity ACP",
      },
      {
        name: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
        value: "1",
        reason: "Use file-backed OAuth token storage in Antigravity CLI",
      },
    ];

    if (account.managed && managedAgyPath !== null) {
      const envPath = prependPathDir(
        this.shimDir,
        this.basePath(),
        path.dirname(managedAgyPath),
      );
      entries.push(
        {
          name: "PATH",
          value: envPath,
          reason: "Prepend Antigravity profile shim to pass --gemini-dir and --app-data-dir to agy acp",
        },
        {
          name: "BB_ANTIGRAVITY_REAL_BIN",
          value: managedAgyPath,
          reason: "Real agy executable invoked by the Antigravity profile shim",
        },
        {
          name: "BB_ANTIGRAVITY_SHIM_DIR",
          value: this.shimDir,
          reason: "Shim directory stripped from PATH before execing agy",
        },
        {
          name: "BB_ANTIGRAVITY_GEMINI_DIR",
          value: path.dirname(account.appDataDir),
          reason: "Isolated Gemini root directory for this Antigravity account",
        },
        {
          name: "BB_ANTIGRAVITY_APP_DATA_NAME",
          value: path.basename(account.appDataDir),
          reason: "Relative app-data profile directory name for this Antigravity account",
        },
      );
    }

    return [...entries, ...nonInteractiveCliEnvEntries(this.baseEnv())];
  }

  async contributeEnvHealth(): Promise<ExperimentalPluginProviderEnvHealth | null> {
    const loaded = await this.collectEligible(this.now());
    if (!loaded || loaded.eligible.length === 0) return null;
    const healthyCount = loaded.eligible.length;
    const noun = healthyCount === 1 ? "account" : "accounts";
    return {
      label: `${healthyCount} Antigravity ${noun}`,
      statusMessage: `Pooled across ${healthyCount} signed-in Antigravity ${noun}.`,
    };
  }

  async unpinThread(threadId: string): Promise<boolean> {
    if (!this.pins.delete(threadId)) return false;
    await this.persistPins();
    this.notifyChanged();
    return true;
  }

  async pinThread(threadId: string, identifier: string): Promise<StoredAccount> {
    const account = this.resolveAccountByIdentifier(identifier);
    if (!account) {
      throw new Error(`No Antigravity account matches "${identifier}".`);
    }
    const previousId = this.pins.get(threadId)?.accountId;
    const previous =
      previousId && previousId !== account.id ? this.getStoredAccount(previousId) : undefined;
    this.pins.set(threadId, { accountId: account.id, lastUsedAt: this.now() });
    // Registered before any await, so a turn starting meanwhile waits for the copy.
    const carryover = previous
      ? this.carryOverThreadSession(threadId, previous, account)
      : Promise.resolve();
    await this.persistPins();
    this.notifyChanged();
    await carryover;
    return account;
  }

  async updateAccount(input: {
    accountId: string;
    label?: string;
    enabled?: boolean;
  }): Promise<PoolStatus> {
    const account = this.getStoredAccount(input.accountId);
    if (!account) {
      throw new Error(`Antigravity account "${input.accountId}" not found.`);
    }
    if (input.label !== undefined) {
      const trimmed = input.label.trim();
      account.label = trimmed || account.email || account.id;
    }
    if (input.enabled !== undefined) {
      account.enabled = input.enabled;
    }
    await this.persistAccounts();
    this.notifyChanged();
    return this.status();
  }

  async removeAccount(accountId: string): Promise<PoolStatus> {
    const account = this.getStoredAccount(accountId);
    if (!account) {
      throw new Error(`Antigravity account "${accountId}" not found.`);
    }

    await this.exclusive(async () => {
      if (
        this.active?.accountId === accountId ||
        this.stopping?.flow.accountId === accountId ||
        this.lingering?.accountId === accountId
      ) {
        await this.quiesce();
      }
      this.assertRunning();

      const index = this.accounts.findIndex((a) => a.id === accountId);
      if (index === -1) return;
      const [removed] = this.accounts.splice(index, 1);
      if (!removed) return;

      if (!removed.managed) {
        this.defaultUnlinked = true;
      }

      this.usageCache.delete(accountId);
      this.usageGeneration.set(accountId, (this.usageGeneration.get(accountId) ?? 0) + 1);
      for (const [threadId, pin] of this.pins.entries()) {
        if (pin.accountId === accountId) this.pins.delete(threadId);
      }

      if (removed.managed) {
        if (isPathStrictlyInside(this.profilesRoot, removed.appDataDir)) {
          await rm(removed.appDataDir, { recursive: true, force: true });
        } else {
          this.logWarn(
            `Refused to delete unexpected profile path outside profiles root: ${removed.appDataDir}`,
          );
        }
      }
      if (this.finished?.accountId === accountId) {
        this.finished = null;
      }

      await Promise.all([this.persistAccounts(), this.persistPins()]);
      this.notifyChanged();
    });

    return this.status();
  }

  // --- OAuth sign-in flow management ---

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lifecycle.then(fn);
    this.lifecycle = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async terminate(flow: ActiveFlow): Promise<boolean> {
    killChild(flow.child);
    let exited = await settlesWithin(flow.exited, this.killGraceMs);
    if (!exited) {
      killChild(flow.child, "SIGKILL");
      exited = await settlesWithin(flow.exited, this.killWaitMs);
    }
    if (!exited) {
      this.lingering = flow;
      void flow.exited.then(() => {
        if (this.lingering === flow) this.lingering = null;
      });
    }
    if (this.stopping?.flow === flow) this.stopping = null;
    if (exited) {
      await flow.cleanupTempHome();
      if (flow.mode === "add" && !this.getStoredAccount(flow.accountId)) {
        await this.cleanupStagingDir(flow.targetDir);
      }
    }
    return exited;
  }

  private async cleanupStagingDir(dir: string): Promise<void> {
    if (!isPathStrictlyInside(this.profilesRoot, dir)) return;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  private stopFlow(outcome: SignInFlow | null = null): void {
    const current = this.active;
    if (!current) return;
    this.active = null;
    clearTimeout(current.timer);
    if (outcome) this.finished = outcome;
    this.stopping = { flow: current, done: this.terminate(current) };
  }

  private async quiesce(only?: ActiveFlow): Promise<void> {
    const failure = new Error(
      "The previous agy sign-in process did not exit. Try again in a moment.",
    );
    const mine = (flow: ActiveFlow) => !only || flow === only;
    if (this.active && mine(this.active)) this.stopFlow();
    let confirmed = true;
    while (this.stopping && mine(this.stopping.flow)) {
      confirmed = (await this.stopping.done) && confirmed;
    }
    if (!confirmed) throw failure;
    const stuck = this.lingering;
    if (stuck && mine(stuck)) {
      killChild(stuck.child, "SIGKILL");
      if (!(await settlesWithin(stuck.exited, this.killWaitMs))) throw failure;
      if (this.lingering === stuck) this.lingering = null;
      await stuck.cleanupTempHome();
      if (stuck.mode === "add" && !this.getStoredAccount(stuck.accountId)) {
        await this.cleanupStagingDir(stuck.targetDir);
      }
    }
  }

  async signInStart(input?: { accountId?: string; label?: string }): Promise<PoolStatus> {
    const command = await this.ensureCommand();
    if (command === null) throw new Error("agy is not installed on this machine.");

    const flow = await this.exclusive(async () => {
      await this.quiesce();
      this.assertRunning();
      this.finished = null;

      if (input?.accountId) {
        const existing = this.getStoredAccount(input.accountId);
        if (!existing) {
          throw new Error(`Antigravity account "${input.accountId}" not found.`);
        }
        if (existing.managed) {
          await mkdir(existing.appDataDir, { recursive: true, mode: 0o700 });
          await chmod(existing.appDataDir, 0o700);
        } else {
          await mkdir(existing.appDataDir, { recursive: true });
        }
        return this.launch(command, "reauth", existing.id, existing.appDataDir, existing.label);
      }

      const newId = `acct_${randomBytes(6).toString("hex")}`;
      const targetDir = path.join(this.profilesRoot, newId);
      await ensureProfilesRoot(this.profilesRoot, this.home);
      await mkdir(targetDir, { recursive: true, mode: 0o700 });
      await chmod(targetDir, 0o700);
      const requestedLabel = input?.label?.trim() || null;
      try {
        return await this.launch(command, "add", newId, targetDir, requestedLabel);
      } catch (error) {
        await this.cleanupStagingDir(targetDir);
        throw error;
      }
    });

    await settlesWithin(flow.linkReady, LINK_WAIT_MS);
    return this.status();
  }

  private async launch(
    command: string,
    mode: "add" | "reauth",
    accountId: string,
    targetDir: string,
    requestedLabel: string | null,
  ): Promise<ActiveFlow> {
    const id = randomUUID();
    const { child, cleanup: cleanupTempHome } = await this.spawnLogin(command, targetDir);
    // Prevent EPIPE / ERR_STREAM_WRITE_AFTER_END from crashing the server if agy exits early.
    child.stdin?.on("error", () => {});

    let resolveLink!: () => void;
    const linkReady = new Promise<void>((resolve) => (resolveLink = resolve));
    let resolveExit!: (code: number | null) => void;
    const exited = new Promise<number | null>((resolve) => (resolveExit = resolve));
    let resolveFinalized!: () => void;
    const finalized = new Promise<void>((resolve) => (resolveFinalized = resolve));

    const flow: ActiveFlow = {
      id,
      mode,
      accountId,
      requestedLabel,
      targetDir,
      phase: "starting",
      authorizationUrl: null,
      state: null,
      message: "Starting Google sign-in…",
      child,
      cleanupTempHome,
      output: "",
      streams: { stdout: "", stderr: "" },
      linkReady,
      exited,
      finalized,
      timer: setTimeout(() => {
        if (this.active !== flow) return;
        this.stopFlow({
          id,
          mode,
          accountId,
          label: requestedLabel,
          phase: "failed",
          authorizationUrl: null,
          message: "Sign-in timed out after 5 minutes.",
          active: false,
        });
        this.notifyChanged();
      }, this.flowTimeoutMs),
    };
    this.active = flow;

    const onOutput = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      flow.output = (flow.output + text).slice(0, OUTPUT_CAP);
      flow.streams[stream] = (flow.streams[stream] + text).slice(0, OUTPUT_CAP);
      if (flow.authorizationUrl === null) {
        const parsed = parseAuthorizationUrl(flow.streams[stream]);
        if (parsed) {
          flow.authorizationUrl = parsed.url;
          flow.state = parsed.state;
          flow.phase = "waiting";
          flow.message = null;
          resolveLink();
          this.notifyChanged();
        }
      }
    };
    child.stdout?.on("data", onOutput("stdout"));
    child.stderr?.on("data", onOutput("stderr"));

    let handled = false;
    const onDone = (code: number | null) => {
      if (handled) return;
      handled = true;
      resolveLink();
      resolveExit(code);
      void this.exclusive(() => this.finalizeFlowExit(flow, code))
        .catch((error) => {
          this.logWarn(
            `Unexpected error finalizing Antigravity sign-in: ${error instanceof Error ? error.message : String(error)}`,
          );
        })
        .finally(() => resolveFinalized());
    };
    child.on("error", () => onDone(null));
    child.on("close", (code) => onDone(code));
    return flow;
  }

  private async finalizeFlowExit(flow: ActiveFlow, code: number | null): Promise<void> {
    await flow.cleanupTempHome();

    if (this.disposed || this.active !== flow) {
      if (flow.mode === "add" && !this.getStoredAccount(flow.accountId)) {
        await this.cleanupStagingDir(flow.targetDir);
      }
      return;
    }

    this.active = null;
    clearTimeout(flow.timer);

    try {
      if (code !== 0) {
        if (flow.mode === "add") {
          await this.cleanupStagingDir(flow.targetDir);
        }
        this.finished = {
          id: flow.id,
          mode: flow.mode,
          accountId: flow.accountId,
          label: flow.requestedLabel,
          phase: "failed",
          authorizationUrl: null,
          message: agyErrorMessage(flow.output) ?? `agy sign-in exited with code ${code ?? "error"}.`,
          active: false,
        };
        this.notifyChanged();
        return;
      }

      const token = await readTokenInDir(flow.targetDir);
      if (!token.signedIn) {
        if (flow.mode === "add") {
          await this.cleanupStagingDir(flow.targetDir);
        }
        this.finished = {
          id: flow.id,
          mode: flow.mode,
          accountId: flow.accountId,
          label: flow.requestedLabel,
          phase: "failed",
          authorizationUrl: null,
          message: "Sign-in finished, but no Antigravity OAuth token was saved.",
          active: false,
        };
        this.notifyChanged();
        return;
      }

      if (flow.mode === "add") {
        const duplicate = token.email
          ? this.accounts.find(
              (a) => a.email !== null && a.email.toLowerCase() === token.email!.toLowerCase(),
            )
          : undefined;

        if (duplicate) {
          // Deduplicate by email: atomically update the existing account's token file
          // without touching its DB/conversations, then remove the staging dir.
          try {
            await copyTokenAtomically(flow.targetDir, duplicate.appDataDir);
          } finally {
            await this.cleanupStagingDir(flow.targetDir);
          }
          this.usageCache.delete(duplicate.id);
          this.usageGeneration.set(duplicate.id, (this.usageGeneration.get(duplicate.id) ?? 0) + 1);
          await this.persistAccounts();
          this.finished = {
            id: flow.id,
            mode: flow.mode,
            accountId: duplicate.id,
            label: duplicate.label,
            phase: "succeeded",
            authorizationUrl: null,
            message: `Updated credentials for existing account ${duplicate.email} (${duplicate.label}).`,
            active: false,
          };
          this.notifyChanged();
          void this.getAccountUsage(duplicate.id, { force: true }).catch(() => {});
          return;
        }

        const label = flow.requestedLabel || token.email || flow.accountId;
        const newAccount: StoredAccount = {
          id: flow.accountId,
          label,
          email: token.email,
          appDataDir: flow.targetDir,
          managed: true,
          enabled: true,
          createdAt: this.now(),
          lastUsedAt: null,
          lastAssignedAt: null,
        };
        this.accounts.push(newAccount);
        try {
          await this.persistAccounts();
        } catch (error) {
          const idx = this.accounts.indexOf(newAccount);
          if (idx !== -1) this.accounts.splice(idx, 1);
          throw error;
        }
        this.finished = {
          id: flow.id,
          mode: flow.mode,
          accountId: newAccount.id,
          label: newAccount.label,
          phase: "succeeded",
          authorizationUrl: null,
          message: `Added ${newAccount.email ?? newAccount.label} to the Antigravity pool.`,
          active: false,
        };
        this.notifyChanged();
        void this.getAccountUsage(newAccount.id, { force: true }).catch(() => {});
        return;
      }

      // mode === "reauth"
      const existing = this.getStoredAccount(flow.accountId);
      let message = `Re-authenticated ${token.email ?? existing?.label ?? flow.accountId}.`;
      if (existing) {
        if (token.email) {
          const otherDuplicate = this.accounts.find(
            (a) =>
              a.id !== existing.id &&
              a.email !== null &&
              a.email.toLowerCase() === token.email!.toLowerCase(),
          );
          if (otherDuplicate) {
            message = `Signed in as ${token.email} (note: account "${otherDuplicate.label}" also uses this email).`;
          }
          existing.email = token.email;
        }
        this.usageCache.delete(existing.id);
        this.usageGeneration.set(existing.id, (this.usageGeneration.get(existing.id) ?? 0) + 1);
        await this.persistAccounts();
        void this.getAccountUsage(existing.id, { force: true }).catch(() => {});
      }
      this.finished = {
        id: flow.id,
        mode: flow.mode,
        accountId: flow.accountId,
        label: existing?.label ?? flow.requestedLabel,
        phase: "succeeded",
        authorizationUrl: null,
        message,
        active: false,
      };
      this.notifyChanged();
    } catch (error) {
      if (flow.mode === "add" && !this.getStoredAccount(flow.accountId)) {
        await this.cleanupStagingDir(flow.targetDir);
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.logWarn(`Failed to finalize Antigravity sign-in: ${msg}`);
      this.finished = {
        id: flow.id,
        mode: flow.mode,
        accountId: flow.accountId,
        label: flow.requestedLabel,
        phase: "failed",
        authorizationUrl: null,
        message: `Sign-in could not be saved: ${msg}`,
        active: false,
      };
      this.notifyChanged();
    }
  }

  async signInSubmit(flowId: string, response: string): Promise<PoolStatus> {
    const flow = this.active;
    if (!flow || flow.id !== flowId || flow.phase !== "waiting" || !flow.state) {
      throw new Error("No active sign-in is waiting for a code.");
    }
    const answer = loginResponse(flow.state, response);
    if (!answer) {
      throw new Error("Paste the authorization code or the Antigravity callback URL from Google.");
    }
    flow.phase = "verifying";
    flow.message = "Verifying authorization code…";
    if (flow.child.stdin && !flow.child.stdin.writableEnded && !flow.child.stdin.destroyed) {
      flow.child.stdin.write(`${answer}\n`);
      flow.child.stdin.end();
    }
    const exited = await settlesWithin(flow.exited, this.submitWaitMs);
    if (exited) {
      await flow.finalized;
    } else {
      await this.exclusive(async () => {
        if (this.active === flow) {
          this.stopFlow({
            id: flow.id,
            mode: flow.mode,
            accountId: flow.accountId,
            label: flow.requestedLabel,
            phase: "failed",
            authorizationUrl: null,
            message: "Timed out waiting for agy to finish sign-in.",
            active: false,
          });
        }
        await this.quiesce(flow);
      });
    }
    return this.status();
  }

  async signInCancel(flowId: string): Promise<PoolStatus> {
    await this.exclusive(async () => {
      const flow = [this.active, this.stopping?.flow, this.lingering].find(
        (candidate) => candidate?.id === flowId,
      );
      if (!flow) return;
      await this.quiesce(flow);
      this.finished = null;
      this.notifyChanged();
    });
    return this.status();
  }

  /** Background periodic refresh helper: refreshes enabled accounts only when stale. */
  async refreshStaleAccounts(signal: AbortSignal): Promise<void> {
    await this.refreshUsage({
      force: true,
      staleOnlyMs: this.backgroundStaleMs,
      signal,
    });
  }

  dispose(): void {
    this.disposed = true;
    this.shutdown.abort();
    this.stopFlow();
  }
}
