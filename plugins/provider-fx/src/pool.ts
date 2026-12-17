import { randomBytes, randomUUID } from "node:crypto";
import { access, rm } from "node:fs/promises";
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
  authStateSchema,
  type AccountSummary,
  type AuthState,
  type PoolStatus,
  type SignInFlow,
} from "./contract.js";
import {
  defaultFxHome,
  displayPath,
  ensureGoogleSettings,
  ensureProfileDir,
  linkSharedEntries,
  nonInteractiveCliEnvEntries,
  probeFxStatus,
  resolveFx,
  settlesWithin,
  startFxGoogleLogin,
  statCredential,
  type CredentialFile,
  type FxLoginSession,
  type FxStatus,
  type LoginSnapshot,
  type LoginSpawner,
  type StatusRunner,
} from "./fx.js";
import { copyFxSession, type SessionCarryover } from "./session-carryover.js";

const ACCOUNTS_KV_KEY = "fx:accounts:v1";
const PINS_KV_KEY = "fx:pins:v1";

export const DEFAULT_ACCOUNT_ID = "default";
export const MAX_THREAD_PINS = 2_000;
/** How long a rate-limited turn benches its account when the failure names no reset time. */
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 30 * 60_000;
/** Upper bound on any cooldown; past it the account is tried again. */
export const MAX_RATE_LIMIT_COOLDOWN_MS = 6 * 60 * 60_000;
/** A status older than this is re-checked in the background when the account is routed to. */
export const STATUS_STALE_MS = 5 * 60_000;
/** Budget for copying a thread's session to its new account (BB allows 5 s per env contribution). */
export const SESSION_CARRYOVER_TIMEOUT_MS = 2_500;
const LINK_WAIT_MS = 5_000;
const SUBMIT_WAIT_MS = 20_000;

const storedStatusSchema = z.object({
  auth: authStateSchema,
  message: z.string().nullable(),
  checkedAt: z.number().int().nonnegative(),
});

const storedAccountSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  fxHome: z.string().min(1),
  managed: z.boolean(),
  enabled: z.boolean(),
  createdAt: z.number().int().nonnegative(),
  lastAssignedAt: z.number().int().nonnegative().nullable(),
  lastUsedAt: z.number().int().nonnegative().nullable(),
  lastSignedInAt: z.number().int().nonnegative().nullable().default(null),
  signedInAtEstimated: z.boolean().default(false),
  cooldownUntil: z.number().int().nonnegative().nullable().default(null),
  status: storedStatusSchema.nullable().default(null),
});

export type StoredAccount = z.infer<typeof storedAccountSchema>;

const persistedAccountsSchema = z.object({
  version: z.literal(1),
  accounts: z.array(storedAccountSchema),
});

const pinSchema = z.object({
  accountId: z.string().min(1),
  lastUsedAt: z.number().int().nonnegative(),
});

const persistedPinsSchema = z.object({
  version: z.literal(1),
  pins: z.record(z.string(), pinSchema),
});

type ThreadPin = z.infer<typeof pinSchema>;

/**
 * Reads a `turn.failed` event as a quota or rate-limit failure: returns when
 * the account should unblock (null when the event names no time), or null
 * when the failure is something else.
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
      /RESOURCE_EXHAUSTED|quota|rate.?limit|429/iu.test(errorInfo.providerCode ?? ""));
  if (!blocked && !quotaError) return null;
  // An account blocked by several windows unblocks once the last of them resets.
  const resets = (rateLimits?.windows ?? [])
    .filter((w) => w.status === "blocked" && w.resetsAtMs !== null)
    .map((w) => w.resetsAtMs!);
  return { resetsAtMs: resets.length > 0 ? Math.max(...resets) : null };
}

/** True for a turn that failed because the Google credential was refused. */
export function isAuthFailure(event: Pick<PluginTurnFailedEvent, "errorInfo">): boolean {
  const info = event.errorInfo;
  if (!info) return false;
  return (
    info.category === "unauthorized" ||
    info.httpStatusCode === 401 ||
    /UNAUTHENTICATED|invalid_grant/iu.test(info.providerCode ?? "")
  );
}

function byLeastRecentlyAssigned(a: StoredAccount, b: StoredAccount): number {
  return (
    (a.lastAssignedAt ?? 0) - (b.lastAssignedAt ?? 0) ||
    a.createdAt - b.createdAt ||
    a.id.localeCompare(b.id)
  );
}

function isCoolingDown(account: StoredAccount, now: number): boolean {
  return account.cooldownUntil !== null && account.cooldownUntil > now;
}

/**
 * Picks the account for a new thread among eligible (enabled and signed-in)
 * ones: the least recently assigned account not cooling down, so two
 * accounts take turns; when all are cooling down, the one that frees up first.
 */
export function selectAccount(eligible: readonly StoredAccount[], now: number): StoredAccount | null {
  const healthy = eligible.filter((a) => !isCoolingDown(a, now)).sort(byLeastRecentlyAssigned);
  if (healthy[0]) return healthy[0];
  const benched = [...eligible].sort(
    (a, b) => (a.cooldownUntil ?? 0) - (b.cooldownUntil ?? 0) || byLeastRecentlyAssigned(a, b),
  );
  return benched[0] ?? null;
}

/**
 * Signed in = the credential file exists, its refresh token has not expired,
 * and fx has not reported it missing or expired since it last changed. A later
 * write (say `fx login google` from a terminal) counts as signed in again until
 * the next check says otherwise.
 */
export function isSignedIn(account: StoredAccount, credential: CredentialFile, now: number = Date.now()): boolean {
  if (!credential.present) return false;
  if (credential.refreshExpiresAtMs !== null && credential.refreshExpiresAtMs <= now) return false;
  const status = account.status;
  if (status && (status.auth === "missing" || status.auth === "expired")) {
    return status.checkedAt < (credential.mtimeMs ?? 0);
  }
  return true;
}

/** Settles like `promise`, but rejects as soon as `signal` aborts. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error("Operation aborted."));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Operation aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPathStrictlyInside(parentDir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

interface ActiveFlow {
  id: string;
  accountId: string;
  label: string;
  session: FxLoginSession;
  finalized: Promise<void>;
}

export interface FxPoolDeps {
  kv: PluginKvStorage;
  pluginDataDir: string;
  home?: string;
  now?: () => number;
  baseEnv?: () => NodeJS.ProcessEnv;
  resolveFx?: () => Promise<string | null>;
  runStatus?: StatusRunner;
  spawnLogin?: LoginSpawner;
  loginTimeoutMs?: number;
  linkWaitMs?: number;
  submitWaitMs?: number;
  maxThreadPins?: number;
  onChanged?: () => void;
  logWarn?: (message: string) => void;
  logInfo?: (message: string) => void;
  /** The fx session id BB keeps for a thread (its latest `thread/identity`). */
  resolveProviderThreadId?: (threadId: string, signal: AbortSignal) => Promise<string | null>;
  carryOverSession?: SessionCarryover;
  carryoverTimeoutMs?: number;
}

export class FxPool {
  private readonly kv: PluginKvStorage;
  private readonly home: string;
  private readonly defaultHome: string;
  private readonly profilesRoot: string;
  private readonly now: () => number;
  private readonly baseEnv: () => NodeJS.ProcessEnv;
  private readonly resolveCmd: () => Promise<string | null>;
  private readonly runStatus: StatusRunner | undefined;
  private readonly spawnLogin: LoginSpawner | undefined;
  private readonly loginTimeoutMs: number | undefined;
  private readonly linkWaitMs: number;
  private readonly submitWaitMs: number;
  private readonly maxThreadPins: number;
  private readonly onChanged: () => void;
  private readonly logWarn: (message: string) => void;
  private readonly logInfo: (message: string) => void;
  private readonly resolveProviderThreadId: (threadId: string, signal: AbortSignal) => Promise<string | null>;
  private readonly carryOverSession: SessionCarryover;
  private readonly carryoverTimeoutMs: number;
  private readonly shutdown = new AbortController();

  private accounts: StoredAccount[] = [];
  private pins = new Map<string, ThreadPin>();
  private command: string | null = null;
  private flow: ActiveFlow | null = null;
  private finished: SignInFlow | null = null;
  private statusInFlight = new Map<string, Promise<void>>();
  /**
   * Bumped whenever something newer than a running probe decides an account's
   * status (a turn's auth failure, a finished sign-in, removal), so the probe's
   * older answer is dropped.
   */
  private statusEpoch = new Map<string, number>();
  /** Serializes sign-in starts, cancels, finishes and removals. */
  private lifecycle: Promise<void> = Promise.resolve();
  /** Session copies in progress, by thread, so a second env request waits for the first. */
  private carryovers = new Map<string, Promise<void>>();
  private persistChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(deps: FxPoolDeps) {
    this.kv = deps.kv;
    this.home = deps.home ?? os.homedir();
    this.defaultHome = defaultFxHome(this.home);
    this.profilesRoot = path.join(deps.pluginDataDir, "profiles");
    this.now = deps.now ?? (() => Date.now());
    this.baseEnv = deps.baseEnv ?? (() => process.env);
    this.resolveCmd = deps.resolveFx ?? (() => resolveFx(this.baseEnv().PATH, this.home));
    this.runStatus = deps.runStatus;
    this.spawnLogin = deps.spawnLogin;
    this.loginTimeoutMs = deps.loginTimeoutMs;
    this.linkWaitMs = deps.linkWaitMs ?? LINK_WAIT_MS;
    this.submitWaitMs = deps.submitWaitMs ?? SUBMIT_WAIT_MS;
    this.maxThreadPins = deps.maxThreadPins ?? MAX_THREAD_PINS;
    this.onChanged = deps.onChanged ?? (() => {});
    this.logWarn = deps.logWarn ?? (() => {});
    this.logInfo = deps.logInfo ?? (() => {});
    this.resolveProviderThreadId = deps.resolveProviderThreadId ?? (async () => null);
    this.carryOverSession = deps.carryOverSession ?? copyFxSession;
    this.carryoverTimeoutMs = deps.carryoverTimeoutMs ?? SESSION_CARRYOVER_TIMEOUT_MS;
  }

  getProfilesRoot(): string {
    return this.profilesRoot;
  }

  async initialize(): Promise<void> {
    await ensureProfileDir(this.profilesRoot);
    this.command = await this.resolveCmd();

    const rawAccounts = await this.kv.get(ACCOUNTS_KV_KEY);
    if (rawAccounts !== undefined && rawAccounts !== null) {
      const parsed = persistedAccountsSchema.safeParse(rawAccounts);
      if (parsed.success) this.accounts = parsed.data.accounts;
      else this.logWarn("Stored fx account state was invalid; starting fresh.");
    }
    const rawPins = await this.kv.get(PINS_KV_KEY);
    if (rawPins !== undefined && rawPins !== null) {
      const parsed = persistedPinsSchema.safeParse(rawPins);
      if (parsed.success) this.pins = new Map(Object.entries(parsed.data.pins));
    }

    // `~/.fx` is always the "default" account, referenced in place.
    if (!this.getAccount(DEFAULT_ACCOUNT_ID)) {
      const credential = await statCredential(this.defaultHome);
      this.accounts.unshift({
        id: DEFAULT_ACCOUNT_ID,
        label: "Default",
        fxHome: this.defaultHome,
        managed: false,
        enabled: true,
        createdAt: this.now(),
        lastAssignedAt: null,
        lastUsedAt: null,
        lastSignedInAt: credential.mtimeMs,
        signedInAtEstimated: credential.present,
        cooldownUntil: null,
        status: null,
      });
      await this.persistAccounts();
    }

    if (await exists(this.defaultHome)) {
      await ensureGoogleSettings(this.defaultHome, "fill").catch((error) =>
        this.logWarn(`Could not point ~/.fx at Google: ${errorText(error)}`),
      );
    }
    for (const account of this.accounts) {
      if (account.managed && (await exists(account.fxHome))) {
        await linkSharedEntries(this.defaultHome, account.fxHome).catch(() => {});
      }
    }
  }

  // --- persistence ---------------------------------------------------------------

  private persist(key: string, payload: unknown): Promise<void> {
    const next = this.persistChain.then(async () => {
      if (!this.disposed) await this.kv.set(key, payload);
    });
    this.persistChain = next.catch(() => {});
    return next;
  }

  private persistAccounts(): Promise<void> {
    return this.persist(ACCOUNTS_KV_KEY, {
      version: 1,
      accounts: this.accounts.map((a) => ({ ...a, status: a.status ? { ...a.status } : null })),
    });
  }

  private persistPins(): Promise<void> {
    if (this.pins.size > this.maxThreadPins) {
      const newest = [...this.pins.entries()].sort((a, b) => b[1].lastUsedAt - a[1].lastUsedAt);
      this.pins = new Map(newest.slice(0, this.maxThreadPins));
    }
    return this.persist(PINS_KV_KEY, { version: 1, pins: Object.fromEntries(this.pins) });
  }

  private persistQuietly(which: "accounts" | "pins"): void {
    const run = which === "accounts" ? this.persistAccounts() : this.persistPins();
    void run.catch((error) => this.logWarn(`Failed to save fx ${which}: ${errorText(error)}`));
  }

  private notifyChanged(): void {
    if (!this.disposed) this.onChanged();
  }

  private assertRunning(): void {
    if (this.disposed) throw new Error("The fx pool is shutting down.");
  }

  // --- reads -------------------------------------------------------------------

  getAccount(accountId: string): StoredAccount | undefined {
    return this.accounts.find((a) => a.id === accountId);
  }

  listAccounts(): readonly StoredAccount[] {
    return this.accounts;
  }

  getPinnedAccountId(threadId: string): string | null {
    return this.pins.get(threadId)?.accountId ?? null;
  }

  private requireAccount(accountId: string): StoredAccount {
    const account = this.getAccount(accountId);
    if (!account) throw new Error(`fx account "${accountId}" not found.`);
    return account;
  }

  /** Finds an account by id, or by label when exactly one matches (case-insensitive). */
  resolveAccount(identifier: string): StoredAccount | null {
    const trimmed = identifier.trim();
    if (!trimmed) return null;
    const byId = this.getAccount(trimmed);
    if (byId) return byId;
    const lower = trimmed.toLowerCase();
    const byLabel = this.accounts.filter((a) => a.label.toLowerCase() === lower);
    if (byLabel.length > 1) {
      throw new Error(`Several fx accounts are labelled "${trimmed}". Use the account id instead.`);
    }
    return byLabel[0] ?? null;
  }

  private flowView(): SignInFlow | null {
    const flow = this.flow;
    if (!flow) return this.finished;
    const snap = flow.session.snapshot();
    if (snap.phase === "succeeded") {
      // fx exited 0; the flow stays active while the pool checks the new credential.
      return {
        id: flow.id,
        accountId: flow.accountId,
        label: flow.label,
        phase: "verifying",
        authorizationUrl: null,
        message: "Signed in. Checking the account with fx…",
        active: true,
      };
    }
    return {
      id: flow.id,
      accountId: flow.accountId,
      label: flow.label,
      phase: snap.phase === "cancelled" ? "failed" : snap.phase,
      authorizationUrl: snap.authorizationUrl,
      message: snap.message,
      active: flow.session.active,
    };
  }

  private summarize(
    account: StoredAccount,
    credential: CredentialFile,
    pinCounts: Map<string, number>,
    now: number,
  ): AccountSummary {
    const refreshExpired = credential.refreshExpiresAtMs !== null && credential.refreshExpiresAtMs <= now;
    const signedIn = isSignedIn(account, credential, now);
    const status = account.status;
    let auth: AuthState;
    let authMessage: string | null = null;
    if (!credential.present) {
      auth = "missing";
      authMessage = status?.auth === "missing" ? status.message : null;
    } else if (refreshExpired) {
      auth = "expired";
      authMessage = "The Google sign-in expired.";
    } else if (!signedIn && status) {
      auth = status.auth;
      authMessage = status.message;
    } else if (status && (status.auth === "ok" || status.auth === "error")) {
      auth = status.auth;
      authMessage = status.message;
    } else {
      auth = "unknown";
    }
    return {
      id: account.id,
      label: account.label,
      fxHome: account.fxHome,
      fxHomeDisplay: displayPath(account.fxHome, this.home),
      managed: account.managed,
      enabled: account.enabled,
      signedIn,
      auth,
      authMessage,
      checkedAt: status?.checkedAt ?? null,
      lastSignedInAt: signedIn ? account.lastSignedInAt : null,
      signedInAtEstimated: account.signedInAtEstimated,
      refreshExpiresAt: signedIn ? credential.refreshExpiresAtMs : null,
      cooldownUntil: isCoolingDown(account, now) ? account.cooldownUntil : null,
      pinnedThreadCount: pinCounts.get(account.id) ?? 0,
      createdAt: account.createdAt,
      lastAssignedAt: account.lastAssignedAt,
    };
  }

  async status(): Promise<PoolStatus> {
    const accounts = [...this.accounts];
    const [command, credentials] = await Promise.all([
      this.resolveCmd(),
      Promise.all(accounts.map((a) => statCredential(a.fxHome))),
    ]);
    this.command = command;
    const pinCounts = new Map<string, number>();
    for (const pin of this.pins.values()) {
      pinCounts.set(pin.accountId, (pinCounts.get(pin.accountId) ?? 0) + 1);
    }
    const now = this.now();
    return {
      installed: command !== null,
      accounts: accounts.map((a, i) => this.summarize(a, credentials[i]!, pinCounts, now)),
      flow: this.flowView(),
    };
  }

  // --- status checks -------------------------------------------------------------

  /** Re-checks one account, or every enabled one in turn, with `fx status --json`. */
  async refreshStatus(options?: { accountId?: string; signal?: AbortSignal }): Promise<PoolStatus> {
    this.clearExpiredCooldowns();
    const targets = options?.accountId
      ? [this.requireAccount(options.accountId)]
      : this.accounts.filter((a) => a.enabled);
    for (const account of targets) {
      if (this.disposed || options?.signal?.aborted) break;
      // The probe itself is shared and only stops on shutdown; a caller that
      // gives up just stops waiting for it.
      await raceAbort(this.checkAccount(account), options?.signal).catch((error) => {
        if (!options?.signal?.aborted) this.logWarn(`fx status check for ${account.id} failed: ${errorText(error)}`);
      });
    }
    return this.status();
  }

  private clearExpiredCooldowns(): void {
    const now = this.now();
    let changed = false;
    for (const account of this.accounts) {
      if (account.cooldownUntil !== null && account.cooldownUntil <= now) {
        account.cooldownUntil = null;
        changed = true;
      }
    }
    if (changed) {
      this.persistQuietly("accounts");
      this.notifyChanged();
    }
  }

  private bumpStatusEpoch(accountId: string): void {
    this.statusEpoch.set(accountId, (this.statusEpoch.get(accountId) ?? 0) + 1);
  }

  private checkAccount(account: StoredAccount): Promise<void> {
    const running = this.statusInFlight.get(account.id);
    if (running) return running;
    const run = (async () => {
      const epoch = this.statusEpoch.get(account.id) ?? 0;
      const startedAt = this.now();
      const credential = await statCredential(account.fxHome);
      const command = this.command ?? (this.command = await this.resolveCmd());
      let result: FxStatus;
      if (!credential.present) {
        result = { auth: "missing", message: "Not signed in to Google yet." };
      } else if (credential.refreshExpiresAtMs !== null && credential.refreshExpiresAtMs <= startedAt) {
        result = { auth: "expired", message: "The Google sign-in expired." };
      } else if (!command) {
        result = { auth: "error", message: "fx is not installed on this machine." };
      } else {
        result = await probeFxStatus(account.fxHome, {
          command,
          run: this.runStatus,
          signal: this.shutdown.signal,
        });
      }
      if (this.disposed || this.getAccount(account.id) !== account) return;
      if ((this.statusEpoch.get(account.id) ?? 0) !== epoch) return;
      this.applyStatus(account, result, credential, startedAt);
    })();
    this.statusInFlight.set(account.id, run);
    void run.then(
      () => this.statusInFlight.delete(account.id),
      () => this.statusInFlight.delete(account.id),
    );
    return run;
  }

  /**
   * Records a probe's answer as of when it started, so a credential written
   * while it ran (e.g. `fx login google` in a terminal) still reads as newer.
   */
  private applyStatus(account: StoredAccount, result: FxStatus, credential: CredentialFile, checkedAt: number): void {
    const previous = account.status;
    let changed = previous?.auth !== result.auth || previous?.message !== result.message;
    // A credential that turned good after BB saw it lapse was renewed outside
    // BB (e.g. `fx login google` in a terminal): date it by the file.
    const lapsed = previous?.auth === "missing" || previous?.auth === "expired";
    if (
      result.auth === "ok" &&
      credential.mtimeMs !== null &&
      (account.lastSignedInAt === null || (lapsed && credential.mtimeMs > previous!.checkedAt))
    ) {
      account.lastSignedInAt = credential.mtimeMs;
      account.signedInAtEstimated = true;
      changed = true;
    }
    account.status = { auth: result.auth, message: result.message, checkedAt };
    this.persistQuietly("accounts");
    if (changed) this.notifyChanged();
  }

  // --- routing ---------------------------------------------------------------------

  /**
   * Per-thread (and host-scoped) environment for BB's built-in `acp-fx`.
   * Never spawns a process: it reads the credential files' metadata and the
   * cached statuses, and starts at most one background check.
   */
  async contributeEnv(context: {
    threadId: string | null;
    projectId: string | null;
    hostId: string;
  }): Promise<ExperimentalPluginProviderEnvEntry[]> {
    if (this.disposed || this.accounts.length === 0) return [];
    const accounts = [...this.accounts];
    const credentials = await Promise.all(accounts.map((a) => statCredential(a.fxHome)));
    if (this.disposed) return [];
    const now = this.now();
    const eligible = accounts.filter(
      (a, i) => this.getAccount(a.id) && a.enabled && isSignedIn(a, credentials[i]!, now),
    );
    this.checkOneStale(eligible, now);
    const pin = context.threadId === null ? undefined : this.pins.get(context.threadId);
    // When nobody is signed in, fx reports it from an enabled profile: the
    // thread's own, else the default, else the first. A disabled profile is
    // never used; with every account disabled the plugin stays out of the way.
    const enabled = accounts.filter((a) => a.enabled && this.getAccount(a.id));
    const fallback =
      enabled.find((a) => a.id === pin?.accountId) ??
      enabled.find((a) => a.id === DEFAULT_ACCOUNT_ID) ??
      enabled[0];
    const fallbackEnv = () => (fallback ? this.envFor(fallback) : []);

    if (context.threadId === null) {
      // Model listing, health checks: the best account, no pin.
      const best = selectAccount(eligible, now);
      return best ? this.envFor(best) : fallbackEnv();
    }

    const threadId = context.threadId;
    const pinned = pin ? eligible.find((a) => a.id === pin.accountId) : undefined;
    let selected: StoredAccount;
    let movedFrom: StoredAccount | undefined;

    if (pinned && (!isCoolingDown(pinned, now) || !eligible.some((a) => !isCoolingDown(a, now)))) {
      // Healthy, or every account is benched and moving gains nothing.
      selected = pinned;
    } else {
      const target = selectAccount(eligible, now);
      if (!target) return fallbackEnv();
      selected = target;
      const maxAssigned = this.accounts.reduce((max, a) => Math.max(max, a.lastAssignedAt ?? 0), 0);
      selected.lastAssignedAt = Math.max(now, maxAssigned + 1);
      const previous = pin ? this.getAccount(pin.accountId) : undefined;
      if (previous && previous.id !== selected.id) {
        movedFrom = previous;
        const why = !previous.enabled
          ? "it is disabled"
          : isCoolingDown(previous, now)
            ? "it is rate-limited"
            : "it is signed out";
        this.logInfo(`fx thread ${threadId} moved from account ${previous.id} to ${selected.id}: ${why}.`);
      }
    }

    this.pins.set(threadId, { accountId: selected.id, lastUsedAt: now });
    selected.lastUsedAt = now;
    this.persistQuietly("pins");
    this.persistQuietly("accounts");

    if (movedFrom) {
      this.notifyChanged();
      await this.carryOver(threadId, movedFrom, selected);
    } else if (!pin) {
      this.notifyChanged();
    } else {
      // A concurrent request may be copying this thread's session right now.
      await this.carryovers.get(threadId);
    }
    return this.envFor(selected);
  }

  private envFor(account: StoredAccount): ExperimentalPluginProviderEnvEntry[] {
    return [
      { name: "FX_HOME", value: account.fxHome, reason: `Route fx to account ${account.label || account.id}` },
      { name: "FX_DISABLE_KEYCHAIN", value: "1", reason: "Keep each fx account's credentials in its own FX_HOME" },
      ...nonInteractiveCliEnvEntries(this.baseEnv()),
    ];
  }

  private checkOneStale(eligible: readonly StoredAccount[], now: number): void {
    const stale = eligible.find(
      (a) => (!a.status || now - a.status.checkedAt >= STATUS_STALE_MS) && !this.statusInFlight.has(a.id),
    );
    if (stale && !this.disposed) void this.checkAccount(stale).catch(() => {});
  }

  /**
   * Copies the thread's fx session to the new account's profile so BB's
   * `session/resume` finds it. Never throws and never takes longer than
   * `carryoverTimeoutMs`; on a miss, BB starts a new session.
   */
  private carryOver(threadId: string, from: StoredAccount, to: StoredAccount): Promise<void> {
    const controller = new AbortController();
    const signal = AbortSignal.any([this.shutdown.signal, controller.signal]);
    const previous = this.carryovers.get(threadId);
    const work = (async () => {
      await previous;
      const sessionId = await this.resolveProviderThreadId(threadId, signal);
      if (!sessionId || signal.aborted) return null;
      return this.carryOverSession({ sessionId, fromHome: from.fxHome, toHome: to.fxHome, signal });
    })();
    let done!: Promise<void>;
    done = (async () => {
      try {
        if (!(await settlesWithin(work, this.carryoverTimeoutMs))) {
          this.logWarn(
            `Copying fx thread ${threadId}'s session to account ${to.id} took over ${this.carryoverTimeoutMs} ms; the thread may start a new session.`,
          );
          return;
        }
        const result = await work;
        if (result?.copied) {
          this.logInfo(`Carried fx thread ${threadId}'s session from account ${from.id} to ${to.id}.`);
        }
      } catch (error) {
        this.logWarn(`Could not copy fx thread ${threadId}'s session to account ${to.id}: ${errorText(error)}`);
      } finally {
        controller.abort();
        if (this.carryovers.get(threadId) === done) this.carryovers.delete(threadId);
      }
    })();
    this.carryovers.set(threadId, done);
    return done;
  }

  async contributeEnvHealth(): Promise<ExperimentalPluginProviderEnvHealth | null> {
    if (this.disposed || this.command === null) return null;
    const accounts = [...this.accounts];
    const credentials = await Promise.all(accounts.map((a) => statCredential(a.fxHome)));
    const now = this.now();
    const ready = accounts.filter((a, i) => a.enabled && isSignedIn(a, credentials[i]!, now));
    if (ready.length === 0) {
      return {
        label: "fx: sign in needed",
        statusMessage: "No fx account is signed in to Google. Open Settings → fx to sign in.",
      };
    }
    const benched = ready.filter((a) => isCoolingDown(a, now)).length;
    const noun = ready.length === 1 ? "account" : "accounts";
    return {
      label: `${ready.length} fx ${noun}`,
      statusMessage: `Pooled across ${ready.length} signed-in Google AI Ultra ${noun}${
        benched > 0 ? `, ${benched} cooling down after a rate limit` : ""
      }.`,
    };
  }

  /**
   * True when the pool has at least one enabled, signed-in, non-cooling-down
   * account other than `excludeAccountId`.
   */
  async hasHealthyAlternative(excludeAccountId?: string): Promise<boolean> {
    if (this.disposed) return false;
    const accounts = this.accounts.filter((a) => a.id !== excludeAccountId && a.enabled);
    if (accounts.length === 0) return false;
    const credentials = await Promise.all(accounts.map((a) => statCredential(a.fxHome)));
    if (this.disposed) return false;
    const now = this.now();
    return accounts.some(
      (a, i) =>
        Boolean(this.getAccount(a.id)) &&
        a.enabled &&
        isSignedIn(a, credentials[i]!, now) &&
        !isCoolingDown(a, now),
    );
  }

  /**
   * Benches the thread's account after a rate-limited turn, until `resetsAtMs`
   * (or 30 minutes, capped at 6 hours either way), so BB's retry or the next
   * turn moves the thread to another account. Returns the benched account id.
   */
  noteRateLimit(input: { threadId: string; resetsAtMs: number | null }): string | null {
    if (this.disposed) return null;
    const account = this.getAccount(this.getPinnedAccountId(input.threadId) ?? "");
    if (!account) return null;
    const now = this.now();
    const until =
      input.resetsAtMs !== null && input.resetsAtMs > now
        ? Math.min(input.resetsAtMs, now + MAX_RATE_LIMIT_COOLDOWN_MS)
        : now + DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    account.cooldownUntil = Math.max(isCoolingDown(account, now) ? account.cooldownUntil! : 0, until);
    this.logInfo(
      `fx account ${account.id} hit a rate limit on thread ${input.threadId}; routing around it until ${new Date(account.cooldownUntil).toISOString()}.`,
    );
    this.persistQuietly("accounts");
    this.notifyChanged();
    return account.id;
  }

  /** Marks the thread's account signed out after Google refused its credential. */
  noteAuthFailure(input: { threadId: string }): string | null {
    if (this.disposed) return null;
    const account = this.getAccount(this.getPinnedAccountId(input.threadId) ?? "");
    if (!account) return null;
    this.bumpStatusEpoch(account.id);
    account.status = {
      auth: "expired",
      message: "Google refused this account's sign-in during a turn. Sign in again.",
      checkedAt: this.now(),
    };
    this.logInfo(`fx account ${account.id} failed authentication on thread ${input.threadId}.`);
    this.persistQuietly("accounts");
    this.notifyChanged();
    return account.id;
  }

  async unpinThread(threadId: string): Promise<boolean> {
    if (!this.pins.delete(threadId)) return false;
    this.carryovers.delete(threadId);
    await this.persistPins();
    this.notifyChanged();
    return true;
  }

  // --- account management --------------------------------------------------------

  /** Creates an isolated profile for a new account. */
  async createAccount(label: string): Promise<StoredAccount> {
    return this.exclusive(async () => {
      this.assertRunning();
      const id = `acct_${randomBytes(6).toString("hex")}`;
      const fxHome = path.join(this.profilesRoot, id);
      await ensureProfileDir(this.profilesRoot);
      await ensureProfileDir(fxHome);
      await ensureGoogleSettings(fxHome, "force");
      await linkSharedEntries(this.defaultHome, fxHome).catch(() => {});
      this.assertRunning();
      const account: StoredAccount = {
        id,
        label: label.trim() || `Account ${this.accounts.length + 1}`,
        fxHome,
        managed: true,
        enabled: true,
        createdAt: this.now(),
        lastAssignedAt: null,
        lastUsedAt: null,
        lastSignedInAt: null,
        signedInAtEstimated: false,
        cooldownUntil: null,
        status: null,
      };
      this.accounts.push(account);
      await this.persistAccounts();
      this.notifyChanged();
      return account;
    });
  }

  /**
   * Adds an account and, with `signIn`, opens its Google sign-in at once. When
   * that sign-in cannot start, the new account is removed again so a retry
   * does not leave duplicates behind.
   */
  async addAccount(input: { label: string; signIn?: boolean }): Promise<PoolStatus> {
    if (input.signIn && !(await this.resolveCmd())) throw new Error("fx is not installed on this machine.");
    const account = await this.createAccount(input.label);
    if (!input.signIn) return this.status();
    try {
      return await this.signInStart({ accountId: account.id });
    } catch (error) {
      await this.removeAccount(account.id).catch(() => {});
      throw error;
    }
  }

  async updateAccount(input: { accountId: string; label?: string; enabled?: boolean }): Promise<PoolStatus> {
    const account = this.requireAccount(input.accountId);
    if (input.label !== undefined) account.label = input.label.trim() || account.label;
    if (input.enabled !== undefined) account.enabled = input.enabled;
    await this.persistAccounts();
    this.notifyChanged();
    return this.status();
  }

  async removeAccount(accountId: string): Promise<PoolStatus> {
    await this.exclusive(async () => {
      const account = this.requireAccount(accountId);
      if (!account.managed) {
        throw new Error("The default ~/.fx account can't be removed. Disable it instead.");
      }
      if (this.flow?.accountId === accountId) await this.stopFlow();
      if (this.finished?.accountId === accountId) this.finished = null;
      this.accounts = this.accounts.filter((a) => a !== account);
      this.bumpStatusEpoch(accountId);
      for (const [threadId, pin] of this.pins) {
        if (pin.accountId === accountId) this.pins.delete(threadId);
      }
      if (isPathStrictlyInside(this.profilesRoot, account.fxHome)) {
        await rm(account.fxHome, { recursive: true, force: true });
      } else {
        this.logWarn(`Kept fx profile outside the plugin's profiles folder: ${account.fxHome}`);
      }
      await Promise.all([this.persistAccounts(), this.persistPins()]);
      this.notifyChanged();
    });
    return this.status();
  }

  // --- Google sign-in --------------------------------------------------------------

  /** Runs `fn` after every earlier sign-in start, cancel, finish or removal has settled. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lifecycle.then(fn);
    this.lifecycle = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Starts `fx login google` for an account, replacing (and first stopping)
   * any sign-in already running. Returns once the consent link is known, fx
   * has exited, or a few seconds have passed.
   */
  async signInStart(input: { accountId: string }): Promise<PoolStatus> {
    const flow = await this.exclusive(async () => {
      this.assertRunning();
      this.requireAccount(input.accountId);
      const command = await this.resolveCmd();
      this.command = command;
      if (!command) throw new Error("fx is not installed on this machine.");
      await this.stopFlow();
      this.finished = null;
      // Re-read after every await: the account may be gone, or the pool shut down.
      this.assertRunning();
      const account = this.requireAccount(input.accountId);
      await ensureProfileDir(account.fxHome);
      if (account.managed) await ensureGoogleSettings(account.fxHome, "force");
      this.assertRunning();

      const session = startFxGoogleLogin({
        command,
        fxHome: account.fxHome,
        spawnLogin: this.spawnLogin,
        timeoutMs: this.loginTimeoutMs,
        onChange: () => this.notifyChanged(),
      });
      const started: ActiveFlow = {
        id: randomUUID(),
        accountId: account.id,
        label: account.label,
        session,
        finalized: Promise.resolve(),
      };
      started.finalized = session.done
        .then((snapshot) => this.exclusive(() => this.finishFlow(started, snapshot)))
        .catch((error) => this.logWarn(`Finishing fx sign-in failed: ${errorText(error)}`));
      this.flow = started;
      this.notifyChanged();
      return started;
    });
    await flow.session.waitForLink(this.linkWaitMs);
    // fx exited at once (say, a broken profile): report its outcome, not a live flow.
    if (!flow.session.active) await settlesWithin(flow.finalized, this.submitWaitMs);
    return this.status();
  }

  private async finishFlow(flow: ActiveFlow, snapshot: LoginSnapshot): Promise<void> {
    if (this.flow !== flow) return;
    const account = this.getAccount(flow.accountId);
    let outcome: SignInFlow | null;
    if (snapshot.phase === "succeeded" && account) {
      account.lastSignedInAt = this.now();
      account.signedInAtEstimated = false;
      account.cooldownUntil = null;
      // Any probe already running predates this sign-in: drop its answer.
      this.bumpStatusEpoch(account.id);
      account.status = { auth: "unknown", message: null, checkedAt: this.now() };
      await ensureGoogleSettings(account.fxHome, "force").catch((error) =>
        this.logWarn(`Could not point ${account.fxHome} at Google: ${errorText(error)}`),
      );
      await this.persistAccounts();
      await this.statusInFlight.get(account.id)?.catch(() => {});
      await this.checkAccount(account).catch(() => {});
      const status = account.status as StoredAccount["status"];
      outcome = {
        id: flow.id,
        accountId: flow.accountId,
        label: account.label,
        phase: "succeeded",
        authorizationUrl: null,
        message:
          !status || status.auth === "ok" || status.auth === "unknown"
            ? `Signed ${account.label} in with Google.`
            : `Signed ${account.label} in, but fx reports: ${status.message ?? status.auth}`,
        active: false,
      };
    } else if (snapshot.phase === "cancelled") {
      outcome = null;
    } else {
      outcome = {
        id: flow.id,
        accountId: flow.accountId,
        label: flow.label,
        phase: "failed",
        authorizationUrl: null,
        message: snapshot.message ?? "Google sign-in failed.",
        active: false,
      };
    }
    if (this.flow !== flow) return;
    this.flow = null;
    this.finished = outcome;
    this.notifyChanged();
  }

  /** Sends a pasted `http://127.0.0.1:<port>/oauth2callback?…` URL to the running sign-in. */
  async signInSubmit(flowId: string, callbackUrl: string): Promise<PoolStatus> {
    const flow = this.flow;
    if (!flow || flow.id !== flowId) throw new Error("No sign-in is waiting for a callback URL.");
    flow.session.submit(callbackUrl);
    this.notifyChanged();
    await settlesWithin(flow.finalized, this.submitWaitMs);
    return this.status();
  }

  async signInCancel(flowId: string): Promise<PoolStatus> {
    await this.exclusive(async () => {
      if (this.flow?.id === flowId) {
        await this.stopFlow();
        this.finished = null;
        this.notifyChanged();
      } else if (this.finished?.id === flowId) {
        this.finished = null;
        this.notifyChanged();
      }
    });
    return this.status();
  }

  /** Stops the running sign-in and waits (bounded) for its fx process to exit. Call inside `exclusive`. */
  private async stopFlow(): Promise<void> {
    const flow = this.flow;
    if (!flow) return;
    this.flow = null;
    await flow.session.cancel();
  }

  dispose(): void {
    this.disposed = true;
    this.shutdown.abort();
    const flow = this.flow;
    this.flow = null;
    if (flow) void flow.session.cancel();
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}
