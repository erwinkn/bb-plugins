import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Everything this plugin knows about the `fx` CLI (verified on fx 0.0.20):
 *
 * - `FX_HOME=<dir>` moves fx's whole profile (settings, credentials, sessions)
 *   and `FX_DISABLE_KEYCHAIN=1` keeps credentials in files inside it, so one
 *   environment variable pair isolates an account. No PATH shim is needed.
 * - The Google AI Ultra sign-in lands in `$FX_HOME/google-auth.json`. This
 *   plugin reads only `refresh_token_expires_at_s` metadata from it and never
 *   logs or exposes any tokens or secrets.
 * - fx checks the credential its settings select. A fresh profile selects
 *   Vercel AI Gateway, so `fx status --json` reports Gateway auth until
 *   `settings.json` holds `{"provider":"google","credential_source":"google_subscription"}`.
 *   `fx provider google` refuses to run before a Google credential exists, so
 *   the plugin writes those two keys itself.
 */

export const FX_COMMAND = "fx";
export const GOOGLE_AUTH_FILE = "google-auth.json";
export const SETTINGS_FILE = "settings.json";
export const STATUS_TIMEOUT_MS = 10_000;
/** fx itself gives up on a browser sign-in after 10 minutes. */
export const LOGIN_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_CAP = 64 * 1024;
const KILL_GRACE_MS = 2_000;
const KILL_WAIT_MS = 1_000;

export const GOOGLE_SETTINGS = {
  provider: "google",
  credential_source: "google_subscription",
} as const;

/** Profile entries a new account borrows from `~/.fx` when present (symlinked, never copied). */
export const SHARED_PROFILE_ENTRIES = ["skills", "mcp.json", "AGENTS.md"] as const;

export function defaultFxHome(home: string = os.homedir()): string {
  return path.join(home, ".fx");
}

/** `/home/erwin/.fx` → `~/.fx`. */
export function displayPath(target: string, home: string = os.homedir()): string {
  const rel = path.relative(home, target);
  if (rel === "") return "~";
  if (rel.startsWith("..") || path.isAbsolute(rel)) return target;
  return `~/${rel}`;
}

/** Finds `fx` on `PATH`, then in `~/.local/bin` (its installer's default), as an executable file. */
export async function resolveFx(
  envPath: string | undefined = process.env.PATH,
  home: string = os.homedir(),
): Promise<string | null> {
  const dirs = (envPath ?? "").split(path.delimiter).filter(Boolean);
  dirs.push(path.join(home, ".local", "bin"));
  for (const dir of dirs) {
    const candidate = path.join(dir, FX_COMMAND);
    try {
      await access(candidate, fsConstants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Next directory.
    }
  }
  return null;
}

/**
 * Non-interactive CLI defaults so shell commands spawned inside an ACP PTY
 * (such as `gh`, `git`, or pagers) fail fast instead of hanging on TTY prompts.
 * Intentionally omits `CI=1`, which changes test runner and build behavior.
 */
export const NON_INTERACTIVE_CLI_ENV = {
  GH_PROMPT_DISABLED: "1",
  GIT_TERMINAL_PROMPT: "0",
  PAGER: "cat",
  GIT_PAGER: "cat",
} as const;

const NON_INTERACTIVE_CLI_ENV_SPECS: ReadonlyArray<{
  name: keyof typeof NON_INTERACTIVE_CLI_ENV;
  value: string;
  reason: string;
}> = [
  {
    name: "GH_PROMPT_DISABLED",
    value: NON_INTERACTIVE_CLI_ENV.GH_PROMPT_DISABLED,
    reason: "Disable interactive GitHub CLI prompts in PTY-backed fx ACP sessions",
  },
  {
    name: "GIT_TERMINAL_PROMPT",
    value: NON_INTERACTIVE_CLI_ENV.GIT_TERMINAL_PROMPT,
    reason: "Disable interactive Git credential prompts in PTY-backed fx ACP sessions",
  },
  {
    name: "PAGER",
    value: NON_INTERACTIVE_CLI_ENV.PAGER,
    reason: "Avoid blocking on interactive pagers in PTY-backed fx ACP sessions",
  },
  {
    name: "GIT_PAGER",
    value: NON_INTERACTIVE_CLI_ENV.GIT_PAGER,
    reason: "Avoid blocking on interactive Git pagers in PTY-backed fx ACP sessions",
  },
];

/**
 * Returns provider env entries for non-interactive CLI defaults that are not
 * already set in `baseEnv`, so explicit overrides always win.
 */
export function nonInteractiveCliEnvEntries(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Array<{ name: string; value: string; reason: string }> {
  const entries: Array<{ name: string; value: string; reason: string }> = [];
  for (const spec of NON_INTERACTIVE_CLI_ENV_SPECS) {
    if (baseEnv[spec.name] === undefined) {
      entries.push({ name: spec.name, value: spec.value, reason: spec.reason });
    }
  }
  return entries;
}

export function fxEnv(fxHome: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(NON_INTERACTIVE_CLI_ENV)) {
    if (env[key] === undefined) env[key] = value;
  }
  return { ...env, FX_HOME: fxHome, FX_DISABLE_KEYCHAIN: "1" };
}

export interface CredentialFile {
  present: boolean;
  mtimeMs: number | null;
  refreshExpiresAtMs: number | null;
}

function extractRefreshExpiresAtMs(raw: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const doc = parsed as Record<string, unknown>;
  const accounts = doc.accounts;
  if (!accounts || typeof accounts !== "object" || Array.isArray(accounts)) return null;
  const record = accounts as Record<string, unknown>;
  const activeSub = typeof doc.active_account_sub === "string" && doc.active_account_sub !== ""
    ? doc.active_account_sub
    : null;
  let entry: unknown;
  if (activeSub !== null) {
    if (Object.hasOwn(record, activeSub)) entry = record[activeSub];
  } else {
    const keys = Object.keys(record);
    if (keys.length === 1) entry = record[keys[0]!];
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const exp = (entry as Record<string, unknown>).refresh_token_expires_at_s;
  return typeof exp === "number" && Number.isFinite(exp) && exp > 0 ? Math.floor(exp * 1000) : null;
}

/**
 * Whether `$FX_HOME/google-auth.json` exists, when it last changed, and its
 * `refresh_token_expires_at_s` timestamp (if present). Never exposes secrets.
 */
export async function statCredential(fxHome: string): Promise<CredentialFile> {
  const file = path.join(fxHome, GOOGLE_AUTH_FILE);
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size === 0) return { present: false, mtimeMs: null, refreshExpiresAtMs: null };
    let refreshExpiresAtMs: number | null = null;
    try {
      refreshExpiresAtMs = extractRefreshExpiresAtMs(await readFile(file, "utf8"));
    } catch {
      // Unreadable metadata falls back to file presence/mtime alone.
    }
    return { present: true, mtimeMs: Math.floor(info.mtimeMs), refreshExpiresAtMs };
  } catch {
    return { present: false, mtimeMs: null, refreshExpiresAtMs: null };
  }
}

export async function ensureProfileDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // fx refuses group- or world-writable profiles, and these hold credentials.
  await chmod(dir, 0o700);
}

/**
 * Points fx at the Google AI Ultra credential in `fxHome/settings.json`,
 * keeping every other key. `force` overwrites `provider` and
 * `credential_source`; `fill` sets them only when no provider is chosen yet,
 * so a user's explicit `fx provider gateway` in `~/.fx` survives. A file that
 * is not a JSON object is left alone.
 */
export async function ensureGoogleSettings(
  fxHome: string,
  mode: "force" | "fill",
): Promise<"written" | "unchanged" | "skipped"> {
  const file = path.join(fxHome, SETTINGS_FILE);
  let current: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "skipped";
    current = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "skipped";
  }
  if (mode === "fill" && current.provider !== undefined) return "unchanged";
  if (
    current.provider === GOOGLE_SETTINGS.provider &&
    current.credential_source === GOOGLE_SETTINGS.credential_source
  ) {
    return "unchanged";
  }
  const next = { ...current, ...GOOGLE_SETTINGS };
  await mkdir(fxHome, { recursive: true, mode: 0o700 });
  const tmp = path.join(fxHome, `.${SETTINGS_FILE}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
  return "written";
}

/** Symlinks {@link SHARED_PROFILE_ENTRIES} from `sourceHome` into `profileDir` where absent. */
export async function linkSharedEntries(sourceHome: string, profileDir: string): Promise<void> {
  for (const name of SHARED_PROFILE_ENTRIES) {
    const source = path.join(sourceHome, name);
    const target = path.join(profileDir, name);
    try {
      await access(source, fsConstants.F_OK);
    } catch {
      continue;
    }
    try {
      await lstat(target);
    } catch {
      await symlink(source, target).catch(() => {});
    }
  }
}

// --- fx status --json -------------------------------------------------------

export type FxAuth = "ok" | "missing" | "expired" | "error";

export interface FxStatus {
  auth: FxAuth;
  /** fx's own explanation (`auth_help`) or why the check failed. */
  message: string | null;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const ANSI_ESCAPE = /\u001b\[[0-9;]*[A-Za-z]/gu;
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/giu;
const MAX_MESSAGE_LENGTH = 300;

/** The last meaningful line of fx's output, without URLs or a `fx <command>:` prefix. */
export function fxErrorMessage(...outputs: string[]): string | null {
  for (const output of outputs) {
    const lines = output
      .replace(ANSI_ESCAPE, "")
      .split(/\r?\n/u)
      .map((line) =>
        line
          .replace(URL_IN_TEXT, "")
          .replace(/\s+/gu, " ")
          .replace(/^\s*fx(?: [\w-]+)?:\s*/u, "")
          .trim(),
      )
      .filter((line) => line !== "" && !/^note:/iu.test(line));
    const line = lines.at(-1);
    if (line) {
      const text = line.charAt(0).toUpperCase() + line.slice(1);
      return text.length <= MAX_MESSAGE_LENGTH ? text : `${text.slice(0, MAX_MESSAGE_LENGTH - 1)}…`;
    }
  }
  return null;
}

function lastStatusObject(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.startsWith("{"));
  for (const line of lines.reverse()) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object" && (parsed as { kind?: unknown }).kind === "status") {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Not this line.
    }
  }
  return null;
}

/**
 * Reads `fx status --json`. Observed shapes (fx 0.0.20):
 *
 *   {"kind":"status","auth":"missing","model_source":"Google",
 *    "auth_help":"Google AI Ultra plan is not signed in; no other credential was selected.",…}
 *
 * `auth: "expired"` or `auth_expired: true` (when `auth_refreshable !== true`)
 * marks an expired sign-in. When `auth_expired: true` and `auth_refreshable: true`,
 * only the short-lived access token is stale and fx refreshes it automatically.
 * A profile whose `model_source` is not `Google` is checking another provider's
 * credential (Vercel AI Gateway by default), which says nothing about Google:
 * that is reported as `error` with a hint, never as signed in or out.
 */
export function parseFxStatus(result: RunResult): FxStatus {
  const json = lastStatusObject(result.stdout);
  if (!json) {
    return {
      auth: "error",
      message:
        fxErrorMessage(result.stderr, result.stdout) ??
        `fx status exited with code ${result.code ?? "unknown"}.`,
    };
  }
  const help = typeof json.auth_help === "string" && json.auth_help.trim() ? json.auth_help.trim() : null;
  if (json.model_source !== "Google") {
    return {
      auth: "error",
      message: "This fx profile is set to another model provider, not Google. Sign in again to switch it to Google.",
    };
  }
  if (json.auth === "expired" || (json.auth_expired === true && json.auth_refreshable !== true)) {
    return { auth: "expired", message: help ?? "The Google sign-in expired." };
  }
  if (json.auth === "missing") return { auth: "missing", message: help };
  if (typeof json.auth !== "string" || json.auth === "") {
    return { auth: "error", message: "fx status reported no auth state." };
  }
  return { auth: "ok", message: null };
}

/** Process-group kill, so fx's own children die with it. */
export function killChild(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  const pid = child.pid;
  try {
    if (pid === undefined || process.platform === "win32") child.kill(signal);
    else process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

export type StatusRunner = (command: string, fxHome: string, signal: AbortSignal) => Promise<RunResult>;

export const defaultRunStatus: StatusRunner = (command, fxHome, signal) =>
  new Promise<RunResult>((resolve) => {
    if (signal.aborted) {
      resolve({ code: null, stdout: "", stderr: "aborted" });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(command, ["status", "--json"], {
        cwd: fxHome,
        env: fxEnv(fxHome),
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killChild(child, "SIGKILL");
    }, STATUS_TIMEOUT_MS);
    timer.unref?.();
    const abort = () => killChild(child, "SIGKILL");
    signal.addEventListener("abort", abort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString("utf8")).slice(-OUTPUT_CAP);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-OUTPUT_CAP);
    });
    let settled = false;
    const finish = (code: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      const note = timedOut
        ? `fx status did not answer within ${STATUS_TIMEOUT_MS / 1000} s.`
        : error?.message;
      resolve({ code, stdout, stderr: note ? `${stderr}\n${note}` : stderr });
    };
    child.on("error", (error) => finish(null, error));
    child.on("close", (code) => finish(code));
  });

/** `FX_HOME=<fxHome> FX_DISABLE_KEYCHAIN=1 fx status --json`, bounded to {@link STATUS_TIMEOUT_MS}. */
export async function probeFxStatus(
  fxHome: string,
  options: { command: string; signal?: AbortSignal; run?: StatusRunner },
): Promise<FxStatus> {
  const run = options.run ?? defaultRunStatus;
  return parseFxStatus(await run(options.command, fxHome, options.signal ?? new AbortController().signal));
}

// --- fx login google ----------------------------------------------------------

export interface AuthorizationLink {
  url: string;
  state: string;
  redirectUri: string;
}

/**
 * Finds the Google consent URL fx prints, e.g.
 * `https://accounts.google.com/o/oauth2/v2/auth?…&redirect_uri=http%3A%2F%2F127.0.0.1%3A48603%2Foauth2callback&…&state=…`.
 * A URL counts only once whitespace follows it, because output arrives in
 * chunks and a link cut mid-`state=` would lock in a broken flow.
 */
export function parseAuthorizationUrl(output: string): AuthorizationLink | null {
  for (const match of output.matchAll(/https:\/\/accounts\.google\.com\/\S+(?=\s)/gu)) {
    let url: URL;
    try {
      url = new URL(match[0]);
    } catch {
      continue;
    }
    const state = url.searchParams.get("state");
    const redirectUri = url.searchParams.get("redirect_uri");
    if (url.searchParams.get("response_type") !== "code" || !state || !redirectUri) continue;
    let redirect: URL;
    try {
      redirect = new URL(redirectUri);
    } catch {
      continue;
    }
    if (redirect.protocol !== "http:" || !isLoopback(redirect.hostname)) continue;
    return { url: url.toString(), state, redirectUri };
  }
  return null;
}

function isLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

/**
 * Checks a pasted callback URL against the link fx printed and returns the
 * line to send fx, or throws with what is wrong. Example of a good one:
 * `http://127.0.0.1:48603/oauth2callback?state=<same state>&code=4/0A…&scope=…`.
 */
export function callbackLine(link: AuthorizationLink, input: string): string {
  const value = input.trim();
  const hint = "Paste the full address of the page Google redirected to (http://127.0.0.1:…/oauth2callback?…).";
  if (!value || /\s/u.test(value) || value.length > 8192) throw new Error(hint);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(hint);
  }
  const expected = new URL(link.redirectUri);
  if (url.protocol !== "http:" || !isLoopback(url.hostname) || url.pathname !== expected.pathname) {
    throw new Error(hint);
  }
  const error = url.searchParams.get("error");
  if (error) throw new Error(`Google refused the sign-in (${error}). Start again.`);
  if (url.searchParams.get("state") !== link.state || url.port !== expected.port) {
    throw new Error("This callback URL belongs to another sign-in attempt. Use the link shown here.");
  }
  if (!url.searchParams.get("code")) throw new Error(hint);
  return value;
}

export type LoginSpawner = (command: string, fxHome: string) => ChildProcess;

export const defaultSpawnLogin: LoginSpawner = (command, fxHome) =>
  spawn(command, ["login", "google"], {
    cwd: fxHome,
    env: fxEnv(fxHome),
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

export type LoginPhase = "starting" | "waiting" | "verifying" | "succeeded" | "failed" | "cancelled";

export interface LoginSnapshot {
  phase: LoginPhase;
  authorizationUrl: string | null;
  message: string | null;
}

export interface LoginOptions {
  command: string;
  fxHome: string;
  spawnLogin?: LoginSpawner;
  timeoutMs?: number;
  killGraceMs?: number;
  killWaitMs?: number;
  /** Called on every phase or message change. */
  onChange?: () => void;
}

/** True once `promise` settles (either way) within `ms`, false otherwise. */
export function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    void promise.then(done, done);
  });
}

/**
 * One `fx login google` run. fx prints the consent link, then waits for
 * either the browser to reach its 127.0.0.1 listener or a pasted callback URL
 * on stdin; it exits 0 once the credential is saved.
 */
export class FxLoginSession {
  readonly done: Promise<LoginSnapshot>;
  private readonly child: ChildProcess;
  private readonly onChange: () => void;
  private readonly killGraceMs: number;
  private readonly killWaitMs: number;
  private readonly timer: NodeJS.Timeout;
  private readonly exited: Promise<void>;
  private link: AuthorizationLink | null = null;
  private linkSeen!: () => void;
  private readonly linkReady: Promise<void>;
  private phase: LoginPhase = "starting";
  private message: string | null = "Starting Google sign-in…";
  private output = { stdout: "", stderr: "" };
  private stopReason: "cancelled" | "timeout" | null = null;

  constructor(options: LoginOptions) {
    this.onChange = options.onChange ?? (() => {});
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.killWaitMs = options.killWaitMs ?? KILL_WAIT_MS;
    this.linkReady = new Promise<void>((resolve) => (this.linkSeen = resolve));
    this.child = (options.spawnLogin ?? defaultSpawnLogin)(options.command, options.fxHome);
    // fx may exit before a late write: never let EPIPE reach the server.
    this.child.stdin?.on("error", () => {});
    this.child.stdout?.on("data", (chunk: Buffer) => this.onOutput("stdout", chunk));
    this.child.stderr?.on("data", (chunk: Buffer) => this.onOutput("stderr", chunk));

    let resolveDone!: (snapshot: LoginSnapshot) => void;
    this.done = new Promise((resolve) => (resolveDone = resolve));
    let markExited!: () => void;
    this.exited = new Promise((resolve) => (markExited = resolve));
    let handled = false;
    const onExit = (code: number | null, error?: Error) => {
      if (handled) return;
      handled = true;
      clearTimeout(this.timer);
      markExited();
      this.linkSeen();
      if (this.stopReason === "cancelled") {
        this.set("cancelled", "Sign-in cancelled.");
      } else if (this.stopReason === "timeout") {
        const minutes = Math.max(1, Math.round((options.timeoutMs ?? LOGIN_TIMEOUT_MS) / 60_000));
        this.set("failed", `Sign-in timed out after ${minutes} minute${minutes === 1 ? "" : "s"}.`);
      } else if (code === 0) {
        this.set("succeeded", null);
      } else {
        const detail =
          error?.message ?? fxErrorMessage(this.output.stderr, this.output.stdout) ?? `exit code ${code ?? "unknown"}`;
        this.set("failed", `Google sign-in failed: ${detail}`);
      }
      resolveDone(this.snapshot());
    };
    this.child.on("error", (error) => onExit(null, error));
    this.child.on("close", (code) => onExit(code));
    this.timer = setTimeout(() => {
      this.stopReason ??= "timeout";
      void this.terminate();
    }, options.timeoutMs ?? LOGIN_TIMEOUT_MS);
    this.timer.unref?.();
  }

  snapshot(): LoginSnapshot {
    return { phase: this.phase, authorizationUrl: this.link?.url ?? null, message: this.message };
  }

  get active(): boolean {
    return this.phase === "starting" || this.phase === "waiting" || this.phase === "verifying";
  }

  /** Resolves once the consent link is known or fx has exited, or after `ms`. */
  async waitForLink(ms: number): Promise<void> {
    await settlesWithin(this.linkReady, ms);
  }

  /** Validates and sends a pasted callback URL; throws a readable error for a bad one. */
  submit(callbackUrl: string): void {
    if (!this.link || !this.active) throw new Error("This sign-in is not waiting for a callback URL.");
    const line = callbackLine(this.link, callbackUrl);
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) throw new Error("fx is no longer reading input.");
    stdin.write(`${line}\n`);
    this.set("verifying", "Verifying with Google…");
  }

  /** Stops fx and waits (bounded) for it to exit. */
  async cancel(): Promise<void> {
    this.stopReason ??= "cancelled";
    await this.terminate();
  }

  private async terminate(): Promise<void> {
    killChild(this.child);
    if (await settlesWithin(this.exited, this.killGraceMs)) return;
    killChild(this.child, "SIGKILL");
    await settlesWithin(this.exited, this.killWaitMs);
  }

  private set(phase: LoginPhase, message: string | null): void {
    this.phase = phase;
    this.message = message;
    this.onChange();
  }

  private onOutput(stream: "stdout" | "stderr", chunk: Buffer): void {
    const text = chunk.toString("utf8");
    this.output[stream] = (this.output[stream] + text).slice(-OUTPUT_CAP);
    if (!this.link) {
      const link = parseAuthorizationUrl(this.output[stream]);
      if (link) {
        this.link = link;
        this.linkSeen();
        this.set("waiting", null);
      }
      return;
    }
    // fx keeps waiting after a callback it does not accept, e.g.
    // "Ignored callback URL for a different sign-in attempt. Paste the current callback URL…".
    if (this.phase === "verifying" && /Ignored callback URL/iu.test(text)) {
      this.set("waiting", fxErrorMessage(text));
    }
  }
}

export function startFxGoogleLogin(options: LoginOptions): FxLoginSession {
  return new FxLoginSession(options);
}
