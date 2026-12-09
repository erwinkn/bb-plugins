import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultAppDataDir, tokenFileInDir } from "../src/agy.js";
import { createAntigravityCli } from "../src/cli.js";
import { AntigravityPool } from "../src/pool.js";

function createMemoryKv(): PluginKvStorage {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return map.get(key) as T | undefined;
    },
    async set(key: string, value: unknown) {
      map.set(key, structuredClone(value));
    },
    async delete(key: string) {
      map.delete(key);
    },
    async list() {
      return [...map.keys()];
    },
  };
}

const dirs: string[] = [];
async function tmpDir(prefix = "agy-cli-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("bb antigravity CLI", () => {
  it("supports status, list, usage --refresh, enable, disable, pin, and remove", async () => {
    const home = await tmpDir("agy-cli-home-");
    const dataDir = await tmpDir("agy-cli-data-");
    const defaultDir = defaultAppDataDir(home);
    await mkdir(defaultDir, { recursive: true });
    await writeFile(
      tokenFileInDir(defaultDir),
      JSON.stringify({ token: { refresh_token: "rt-1" }, id_token_email: "erwin@example.com" }),
      "utf8",
    );

    const runUsage = vi.fn(async () => ({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.75, reset_time: "2026-12-05T05:00:00Z" },
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.4, reset_time: "2026-12-10T00:00:00Z" },
                ],
              },
            ],
          },
        },
      }),
    }));

    const pool = new AntigravityPool({
      kv: createMemoryKv(),
      pluginDataDir: dataDir,
      home,
      resolveAgy: async () => "/usr/bin/agy",
      runUsage,
    });
    await pool.initialize();

    const cli = createAntigravityCli(pool, () => Date.parse("2026-12-05T01:00:00Z"));
    const ctx = { signal: new AbortController().signal };

    const listRes = await cli.run(["list"], ctx);
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout).toContain("erwin@example.com");
    expect(listRes.stdout).toContain("default,ready");

    const usageRes = await cli.run(["usage", "--refresh"], ctx);
    expect(usageRes.exitCode).toBe(0);
    expect(usageRes.stdout).toContain("Gemini 5h: 75% remaining");
    expect(usageRes.stdout).toContain("Gemini 7d: 40% remaining");

    const statusRes = await cli.run(["status"], ctx);
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).toContain("75%");
    expect(statusRes.stdout).toContain("40%");

    const disableRes = await cli.run(["disable", "erwin@example.com"], ctx);
    expect(disableRes.exitCode).toBe(0);
    expect(pool.getStoredAccount("default")?.enabled).toBe(false);

    const enableRes = await cli.run(["enable", "default"], ctx);
    expect(enableRes.exitCode).toBe(0);
    expect(pool.getStoredAccount("default")?.enabled).toBe(true);

    // Pin inspect & set
    const pinEmpty = await cli.run(["pin", "thr_abc"], ctx);
    expect(pinEmpty.exitCode).toBe(0);
    expect(pinEmpty.stdout).toContain("not pinned");

    const pinSet = await cli.run(["pin", "thr_abc", "erwin@example.com"], ctx);
    expect(pinSet.exitCode).toBe(0);
    expect(pinSet.stdout).toContain("Pinned thread thr_abc");

    const pinInspect = await cli.run(["pin", "thr_abc"], ctx);
    expect(pinInspect.exitCode).toBe(0);
    expect(pinInspect.stdout).toContain("default");

    // Unknown account or empty threadId fails with non-zero exit code
    const badRes = await cli.run(["disable", "nobody@example.com"], ctx);
    expect(badRes.exitCode).not.toBe(0);
    const emptyPinRes = await cli.run(["pin", "   ", "default"], ctx);
    expect(emptyPinRes.exitCode).not.toBe(0);

    const removeRes = await cli.run(["remove", "default"], ctx);
    expect(removeRes.exitCode).toBe(0);
    expect(removeRes.stdout).toContain("kept on disk");
    expect(pool.listStoredAccounts()).toHaveLength(0);

    pool.dispose();
  });
});

describe("bb antigravity usage errors", () => {
  it("prints the eligibility error and its verification link", async () => {
    const home = await tmpDir("agy-cli-home-");
    const dataDir = await tmpDir("agy-cli-data-");
    const defaultDir = defaultAppDataDir(home);
    await mkdir(defaultDir, { recursive: true });
    await writeFile(
      tokenFileInDir(defaultDir),
      JSON.stringify({ token: { refresh_token: "rt-1" }, id_token_email: "second@example.com" }),
      "utf8",
    );
    const url = "https://accounts.google.com/v3/signin/continue?plt=abc";
    const pool = new AntigravityPool({
      kv: createMemoryKv(),
      pluginDataDir: dataDir,
      home,
      resolveAgy: async () => "/usr/bin/agy",
      runUsage: async () => ({
        code: 1,
        stdout: "",
        stderr: `Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n\nPlease verify your account in your browser to continue:\n${url}\n`,
      }),
    });
    await pool.initialize();
    const cli = createAntigravityCli(pool, () => Date.parse("2026-12-05T01:00:00Z"));

    const res = await cli.run(["usage", "--refresh"], { signal: new AbortController().signal });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain(
      "  usage: error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n    verify: https://accounts.google.com/v3/signin/continue?plt=abc",
    );
    expect(res.stdout).not.toContain("<link>");
    pool.dispose();
  });
});
