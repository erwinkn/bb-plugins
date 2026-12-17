import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { UsageWindow } from "./contract.js";

export const AGY_COMMAND = "agy";
export const CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";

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
    reason: "Disable interactive GitHub CLI prompts in PTY-backed Antigravity ACP sessions",
  },
  {
    name: "GIT_TERMINAL_PROMPT",
    value: NON_INTERACTIVE_CLI_ENV.GIT_TERMINAL_PROMPT,
    reason: "Disable interactive Git credential prompts in PTY-backed Antigravity ACP sessions",
  },
  {
    name: "PAGER",
    value: NON_INTERACTIVE_CLI_ENV.PAGER,
    reason: "Avoid blocking on interactive pagers in PTY-backed Antigravity ACP sessions",
  },
  {
    name: "GIT_PAGER",
    value: NON_INTERACTIVE_CLI_ENV.GIT_PAGER,
    reason: "Avoid blocking on interactive Git pagers in PTY-backed Antigravity ACP sessions",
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

const OVERRIDING_ENV = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GEMINI_HOME",
  "AGY_ADC_AUTH",
];

export const SIGN_IN_PROMPT = /Authentication required|log in with Google|not signed in|no signed-in account/iu;
export const USAGE_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_LENGTH = 16_384;

export interface TokenInfo {
  signedIn: boolean;
  email: string | null;
  credential: string | null;
}

export const SIGNED_OUT: TokenInfo = { signedIn: false, email: null, credential: null };

export function agyEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of OVERRIDING_ENV) delete env[key];
  for (const [key, value] of Object.entries(NON_INTERACTIVE_CLI_ENV)) {
    if (env[key] === undefined) env[key] = value;
  }
  return {
    ...env,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "1",
  };
}

export function defaultAppDataDir(home: string = os.homedir()): string {
  return path.join(home, ".gemini", "antigravity-cli");
}

export function tokenFileInDir(appDataDir: string): string {
  return path.join(appDataDir, "antigravity-oauth-token");
}

export async function resolveAgy(
  envPath: string | undefined = process.env.PATH,
  excludeDir?: string,
): Promise<string | null> {
  const excluded = excludeDir ? path.resolve(excludeDir) : null;
  for (const dir of (envPath ?? "").split(path.delimiter)) {
    if (!dir) continue;
    if (excluded && path.resolve(dir) === excluded) continue;
    const candidate = path.join(dir, AGY_COMMAND);
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Try next PATH entry.
    }
  }
  return null;
}

const tokenFileSchema = z.object({
  token: z.object({
    access_token: z.string().optional(),
    refresh_token: z.string().optional(),
  }),
  id_token_email: z.string().optional(),
});

export function accountFromTokenText(text: string): TokenInfo {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return SIGNED_OUT;
  }
  const parsed = tokenFileSchema.safeParse(json);
  if (!parsed.success) return SIGNED_OUT;
  const { token, id_token_email: email } = parsed.data;
  if (!token.refresh_token && !token.access_token) return SIGNED_OUT;
  return {
    signedIn: true,
    email: email !== undefined && email.includes("@") ? email : null,
    credential: createHash("sha256")
      .update(token.refresh_token || token.access_token || "")
      .digest("hex")
      .slice(0, 16),
  };
}

export async function readTokenInDir(appDataDir: string): Promise<TokenInfo> {
  try {
    return accountFromTokenText(await readFile(tokenFileInDir(appDataDir), "utf8"));
  } catch {
    return SIGNED_OUT;
  }
}

export async function copyTokenAtomically(fromDir: string, toDir: string): Promise<void> {
  const raw = await readFile(tokenFileInDir(fromDir), "utf8");
  await mkdir(toDir, { recursive: true, mode: 0o700 });
  const target = tokenFileInDir(toDir);
  const tmp = path.join(toDir, `.antigravity-oauth-token.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, raw, { encoding: "utf8", mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export function parseAuthorizationUrl(output: string): { url: string; state: string } | null {
  // A URL counts only once whitespace follows it: output arrives in chunks, and
  // a link cut mid-`state=` would otherwise lock in a truncated flow.
  for (const match of output.matchAll(/https:\/\/accounts\.google\.com\/\S+(?=\s)/gu)) {
    let url: URL;
    try {
      url = new URL(match[0]);
    } catch {
      continue;
    }
    const state = url.searchParams.get("state");
    if (
      url.origin === "https://accounts.google.com" &&
      url.searchParams.get("redirect_uri") === CODE_REDIRECT_URI &&
      url.searchParams.get("response_type") === "code" &&
      state
    ) {
      return { url: url.toString(), state };
    }
  }
  return null;
}

export function loginResponse(state: string, response: string): string | null {
  const value = response.trim();
  if (!value || value.length > MAX_RESPONSE_LENGTH || /\s/u.test(value)) return null;
  if (/^[\w./~-]+$/u.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return `${url.origin}${url.pathname}` === CODE_REDIRECT_URI &&
    url.searchParams.get("state") === state &&
    Boolean(url.searchParams.get("code"))
    ? value
    : null;
}

const bucketSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  window: z.string().optional(),
  remaining_fraction: z.number().optional(),
  reset_time: z.string().optional(),
  disabled: z.boolean().optional(),
});

const usageAnswerSchema = z.object({
  status: z.string(),
  error: z.string().optional(),
  command: z
    .object({
      name: z.string(),
      data: z.object({
        groups: z
          .array(z.object({ name: z.string(), buckets: z.array(bucketSchema).default([]) }))
          .default([]),
      }),
    })
    .optional(),
});

const WINDOW_ORDER: Record<string, number> = { "5h": 0, weekly: 1 };

function classifyGroup(
  groupName: string,
  bucketId: string,
): { group: UsageWindow["group"]; prefix: string } {
  if (/gemini/iu.test(groupName) || bucketId.startsWith("gemini-")) {
    return { group: "gemini", prefix: "Gemini" };
  }
  if (/claude|gpt/iu.test(groupName) || bucketId.startsWith("3p-")) {
    return { group: "third-party", prefix: "Claude/GPT" };
  }
  const cleaned = groupName
    .replace(/\s+models?$/iu, "")
    .replace(/\s+and\s+/giu, "/")
    .trim();
  return { group: "other", prefix: cleaned || groupName };
}

export function usageWindowsFromAnswer(answer: unknown): UsageWindow[] | null {
  const parsed = usageAnswerSchema.safeParse(answer);
  if (!parsed.success || parsed.data.command?.name !== "usage") return null;
  const windows: UsageWindow[] = [];
  for (const group of parsed.data.command.data.groups) {
    const buckets = group.buckets
      .filter((b) => b.disabled !== true && b.remaining_fraction !== undefined)
      .sort((a, b) => (WINDOW_ORDER[a.window ?? ""] ?? 2) - (WINDOW_ORDER[b.window ?? ""] ?? 2));
    for (const bucket of buckets) {
      const remaining = Math.max(0, Math.min(1, bucket.remaining_fraction ?? 1));
      const { group: groupKind, prefix } = classifyGroup(group.name, bucket.id);
      const kind: UsageWindow["kind"] =
        bucket.window === "5h" ? "five-hour" : bucket.window === "weekly" ? "weekly" : "custom";
      const suffix =
        bucket.window === "5h" ? "5h" : bucket.window === "weekly" ? "7d" : bucket.name?.trim() || bucket.id;
      const at = bucket.reset_time ? Date.parse(bucket.reset_time) : Number.NaN;
      windows.push({
        id: bucket.id,
        label: `${prefix} ${suffix}`,
        kind,
        group: groupKind,
        usedPercent: (1 - remaining) * 100,
        resetsAt: remaining >= 1 || !Number.isFinite(at) ? null : new Date(at).toISOString(),
      });
    }
  }
  return windows;
}

export function parseJsonTail(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const idx = trimmed.indexOf("{");
    if (idx < 0) return null;
    try {
      return JSON.parse(trimmed.slice(idx));
    } catch {
      return null;
    }
  }
}

const MAX_ERROR_MESSAGE_LENGTH = 300;
const ANSI_ESCAPE = /\u001b\[[0-9;]*[A-Za-z]/gu;
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/giu;
const VERIFY_BOILERPLATE = /^please verify your account in your browser to continue:?$/iu;
const ERROR_PREFIX = /^error:\s*/iu;
const PREFERRED_URL_HOSTS = new Set(["accounts.google.com", "developers.google.com"]);
export const VERIFICATION_LINK_FALLBACK = "Verification link provided.";

function textLines(output: string): string[] {
  return output
    .replace(ANSI_ESCAPE, "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

function clampMessage(text: string): string {
  return text.length <= MAX_ERROR_MESSAGE_LENGTH
    ? text
    : `${text.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1).trimEnd()}…`;
}

/** Parses `candidate` and returns it only when it is an absolute http(s) URL. */
export function safeHttpUrl(candidate: string): string | null {
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The human-readable error in agy's output, never a URL. Prefers an
 * `Error: …` line (prefix dropped), else the last line left once URLs are
 * removed. The "Please verify your account…" lead-in only counts when there
 * is nothing better. Outputs are given in priority order (stderr first).
 */
export function agyErrorMessage(...outputs: string[]): string | null {
  const perOutput = outputs.map((output) =>
    textLines(output)
      .map((line) => line.replace(URL_IN_TEXT, "").replace(/\s+/gu, " ").trim())
      .filter((line) => line !== "" && !/^[:\-–—]+$/u.test(line)),
  );
  for (const lines of perOutput) {
    const errorLine = lines.find((line) => ERROR_PREFIX.test(line));
    const text = errorLine?.replace(ERROR_PREFIX, "").trim();
    if (text) return clampMessage(text);
  }
  for (const lines of perOutput) {
    const meaningful = lines.filter((line) => !VERIFY_BOILERPLATE.test(line));
    const line = meaningful.at(-1) ?? lines.at(-1);
    if (line) return clampMessage(line);
  }
  return null;
}

/**
 * The link agy asks the user to open (Google account verification), taken
 * only from URL tokens. A Google accounts/developers URL wins over others.
 */
export function agyVerificationUrl(...outputs: string[]): string | null {
  const urls: string[] = [];
  for (const output of outputs) {
    for (const line of textLines(output)) {
      for (const match of line.matchAll(URL_IN_TEXT)) {
        const url = safeHttpUrl(match[0].replace(/[),.;:!?\]]+$/u, ""));
        if (url) urls.push(url);
      }
    }
  }
  return urls.find((url) => PREFERRED_URL_HOSTS.has(new URL(url).hostname)) ?? urls[0] ?? null;
}

export interface AgyErrorSummary {
  message: string | null;
  verificationUrl: string | null;
}

/**
 * Splits a failed agy run's output into a readable message and the
 * verification link it carries, e.g. for an account that still needs
 * Google's one-time eligibility check:
 *
 *   Error: Eligibility check failed: Your current account is not eligible…
 *   Please verify your account in your browser to continue:
 *   https://accounts.google.com/v3/signin/continue?…
 *
 * gives `{ message: "Eligibility check failed: …", verificationUrl: "https://accounts.google.com/…" }`.
 */
export function summarizeAgyError(...outputs: string[]): AgyErrorSummary {
  const verificationUrl = agyVerificationUrl(...outputs);
  const message =
    agyErrorMessage(...outputs) ?? (verificationUrl ? VERIFICATION_LINK_FALLBACK : null);
  return { message, verificationUrl };
}

export function killChild(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  const pid = child.pid;
  try {
    if (pid === undefined || process.platform === "win32") child.kill(signal);
    else process.kill(-pid, signal);
  } catch {
    // Already exited.
  }
}

export interface UsageRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type UsageRunner = (
  command: string,
  appDataDir: string,
  signal: AbortSignal,
) => Promise<UsageRunResult>;

export interface LoginSpawnResult {
  child: ChildProcess;
  cleanup: () => Promise<void>;
}

export type LoginSpawner = (
  command: string,
  appDataDir: string,
) => Promise<LoginSpawnResult>;

/**
 * Creates a temporary HOME directory with `<tmpHome>/.gemini/antigravity-cli`
 * symlinked to `appDataDir`. Deleting `tmpHome` unlinks the symlink without
 * touching `appDataDir`.
 */
export async function createSymlinkedTempHome(
  appDataDir: string,
  prefix: string,
): Promise<{ tmpHome: string; cleanup: () => Promise<void> }> {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), prefix));
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await rm(tmpHome, { recursive: true, force: true }).catch(() => {});
  };
  try {
    const geminiDir = path.join(tmpHome, ".gemini");
    await mkdir(geminiDir, { recursive: true, mode: 0o700 });
    await symlink(appDataDir, path.join(geminiDir, "antigravity-cli"));
    return { tmpHome, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export const defaultRunUsage: UsageRunner = async (command, appDataDir, signal) => {
  if (signal.aborted) {
    return { code: null, stdout: "", stderr: "" };
  }
  const { tmpHome, cleanup } = await createSymlinkedTempHome(appDataDir, "bb-agy-usage-");
  try {
    return await new Promise<UsageRunResult>((resolve) => {
      if (signal.aborted) {
        resolve({ code: null, stdout: "", stderr: "" });
        return;
      }
      const env: NodeJS.ProcessEnv = {
        ...agyEnv(),
        HOME: tmpHome,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      };
      const child = spawn(command, ["usage", "--json"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => killChild(child), USAGE_TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer) => {
        stdout = (stdout + chunk.toString("utf8")).slice(0, 512 * 1024);
        if (SIGN_IN_PROMPT.test(stdout + stderr)) killChild(child);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(0, 64 * 1024);
        if (SIGN_IN_PROMPT.test(stdout + stderr)) killChild(child);
      });
      const abort = () => killChild(child, "SIGKILL");
      signal.addEventListener("abort", abort, { once: true });
      const finish = (code: number | null) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        resolve({ code, stdout, stderr });
      };
      child.on("error", () => finish(null));
      child.on("close", (code) => finish(code));
    });
  } finally {
    await cleanup();
  }
};

/**
 * Spawns `agy acp --gemini-dir <parent> --app-data-dir <name> --login` with a
 * symlinked temporary HOME so OAuth credentials always land inside `appDataDir`
 * and never touch `~/.gemini/antigravity-cli`.
 */
export const defaultSpawnLogin: LoginSpawner = async (command, appDataDir) => {
  const { tmpHome, cleanup } = await createSymlinkedTempHome(appDataDir, "bb-agy-login-");
  const parentDir = path.dirname(appDataDir);
  const profileName = path.basename(appDataDir);
  const env: NodeJS.ProcessEnv = {
    ...agyEnv(),
    HOME: tmpHome,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
  };
  try {
    const child = spawn(
      command,
      ["acp", "--gemini-dir", parentDir, "--app-data-dir", profileName, "--login"],
      {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      },
    );
    return { child, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
};

export const PROFILE_SHIM_SCRIPT = `#!/bin/sh
# Antigravity multi-account profile shim managed by bb-plugin-provider-antigravity.
REAL_AGY="\${BB_ANTIGRAVITY_REAL_BIN:-}"
GEMINI_DIR="\${BB_ANTIGRAVITY_GEMINI_DIR:-}"
APP_DATA_NAME="\${BB_ANTIGRAVITY_APP_DATA_NAME:-}"
SHIM_DIR="\${BB_ANTIGRAVITY_SHIM_DIR:-}"

if [ -z "$SHIM_DIR" ]; then
  SHIM_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd)"
fi
SHIM_CLEAN="\${SHIM_DIR%/}"
SELF_PATH="\${SHIM_CLEAN}/agy"

# Remove the shim directory from PATH so child commands spawned by agy see the real agy directly.
if [ -n "$SHIM_CLEAN" ] && [ -n "\${PATH:-}" ]; then
  NEW_PATH=""
  OLD_IFS="$IFS"
  set -f
  IFS=":"
  for p in $PATH; do
    p_clean="\${p%/}"
    if [ -n "$p" ] && [ "$p_clean" != "$SHIM_CLEAN" ]; then
      NEW_PATH="\${NEW_PATH:+\${NEW_PATH}:}\${p}"
    fi
  done
  IFS="$OLD_IFS"
  set +f
  export PATH="$NEW_PATH"
fi

unset BB_ANTIGRAVITY_REAL_BIN BB_ANTIGRAVITY_GEMINI_DIR BB_ANTIGRAVITY_APP_DATA_NAME BB_ANTIGRAVITY_SHIM_DIR

if [ -z "$REAL_AGY" ] || [ ! -x "$REAL_AGY" ]; then
  REAL_AGY="$(command -v agy 2>/dev/null || true)"
fi
if [ -z "$REAL_AGY" ] || [ ! -x "$REAL_AGY" ]; then
  echo "agy executable not found" >&2
  exit 127
fi

# Prevent self-exec loops if PATH resolution still points back at this shim.
REAL_DIR="$(CDPATH= cd -- "$(dirname -- "$REAL_AGY")" 2>/dev/null && pwd)"
if [ "$REAL_AGY" = "$SELF_PATH" ] || [ "\${REAL_DIR%/}" = "$SHIM_CLEAN" ]; then
  echo "agy shim refused to execute itself" >&2
  exit 127
fi

if [ "\${1:-}" = "acp" ] && [ -n "$GEMINI_DIR" ] && [ -n "$APP_DATA_NAME" ]; then
  shift
  exec "$REAL_AGY" acp --gemini-dir "$GEMINI_DIR" --app-data-dir "$APP_DATA_NAME" "$@"
fi
exec "$REAL_AGY" "$@"
`;

export async function ensureProfilesRoot(
  profilesRoot: string,
  realHome: string = os.homedir(),
): Promise<void> {
  await mkdir(profilesRoot, { recursive: true, mode: 0o700 });
  await chmod(profilesRoot, 0o700);
  // Link global Gemini config and skills into the profiles root (if present) so
  // isolated accounts keep user-level Gemini config/skills without touching HOME.
  for (const name of ["config", "skills"]) {
    const source = path.join(realHome, ".gemini", name);
    const target = path.join(profilesRoot, name);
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

export async function ensureProfileShim(shimDir: string): Promise<string> {
  await mkdir(shimDir, { recursive: true, mode: 0o755 });
  const shimPath = path.join(shimDir, AGY_COMMAND);
  const tmpPath = path.join(shimDir, `.${AGY_COMMAND}.${randomUUID()}.tmp`);
  await writeFile(tmpPath, PROFILE_SHIM_SCRIPT, { encoding: "utf8", mode: 0o755 });
  await chmod(tmpPath, 0o755);
  await rename(tmpPath, shimPath);
  return shimPath;
}

export function prependPathDir(dir: string, currentPath: string | undefined, extraDir?: string): string {
  const parts = (currentPath ?? "").split(path.delimiter).filter(Boolean);
  const resolvedDir = path.resolve(dir);
  const filtered = parts.filter((p) => path.resolve(p) !== resolvedDir);
  if (extraDir) {
    const resolvedExtra = path.resolve(extraDir);
    if (!filtered.some((p) => path.resolve(p) === resolvedExtra)) {
      filtered.push(extraDir);
    }
  }
  return [dir, ...filtered].join(path.delimiter);
}
