import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { GOOGLE_AUTH_FILE, type RunResult } from "../src/fx.js";

export const AUTH_URL =
  "https://accounts.google.com/o/oauth2/v2/auth?client_id=x.apps.googleusercontent.com&redirect_uri=http%3A%2F%2F127.0.0.1%3A48603%2Foauth2callback&response_type=code&scope=openid%20email&state=STATE123&nonce=n";
export const CALLBACK = "http://127.0.0.1:48603/oauth2callback?state=STATE123&code=4/0Agood&scope=openid";

export const LOGIN_BANNER = `Open this URL to sign in with Google:\n${AUTH_URL}\n\nWaiting for browser authorization...\nPaste the full callback URL and press enter if the browser cannot reach 127.0.0.1.\n`;

export function memoryKv(): PluginKvStorage & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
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

export type FakeChild = ChildProcess & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  written: string;
  signals: string[];
  exit: (code: number | null) => void;
};

/** A stand-in for `fx login google`: exits on SIGTERM/SIGKILL unless `stubborn`. */
export function fakeChild(options: { stubborn?: boolean } = {}): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.written = "";
  child.signals = [];
  let exited = false;
  child.exit = (code) => {
    if (exited) return;
    exited = true;
    child.emit("close", code);
  };
  child.kill = ((signal: NodeJS.Signals = "SIGTERM") => {
    child.signals.push(signal);
    if (!options.stubborn) setImmediate(() => child.exit(null));
    return true;
  }) as ChildProcess["kill"];
  child.stdin.on("data", (chunk: Buffer) => {
    child.written += chunk.toString("utf8");
  });
  Object.defineProperty(child, "pid", { value: undefined });
  return child;
}

export function statusJson(fields: Record<string, unknown>): RunResult {
  return {
    code: 0,
    stderr: "",
    stdout: `${JSON.stringify({ kind: "status", model: "gemini-4-hydrogen", model_source: "Google", ...fields })}\n`,
  };
}

export const OK_STATUS = statusJson({ auth: "ok", connected_providers: ["google"] });
export const MISSING_STATUS = statusJson({
  auth: "missing",
  auth_help: "Google AI Ultra plan is not signed in; no other credential was selected.",
});

const dirs: string[] = [];

export async function tmpDir(prefix = "fx-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

export async function cleanupDirs(): Promise<void> {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
}

/** Writes a placeholder credential (the plugin only ever stats it). */
export async function signIn(fxHome: string, mtimeMs?: number): Promise<void> {
  await mkdir(fxHome, { recursive: true, mode: 0o700 });
  const file = path.join(fxHome, GOOGLE_AUTH_FILE);
  await writeFile(file, '{"placeholder":true}', { mode: 0o600 });
  if (mtimeMs !== undefined) {
    const { utimes } = await import("node:fs/promises");
    await utimes(file, mtimeMs / 1000, mtimeMs / 1000);
  }
}

export async function writeExecutable(file: string, body: string): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body, "utf8");
  await chmod(file, 0o755);
  return file;
}

export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
