import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BbPluginApi, PluginKvStorage } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultAppDataDir, tokenFileInDir } from "../src/agy.js";
import { PROVIDER_ID } from "../src/contract.js";
import { LocalHostResolver } from "../src/local-host.js";
import { AntigravityPool } from "../src/pool.js";
import {
  usageFetchMethod,
  usageListMethod,
  usageMeasurementSchema,
  usageResourceListSchema,
} from "../src/usage-contract.js";
import { registerUsageSource } from "../src/usage-source.js";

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
async function tmpDir(prefix = "agy-usage-src-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("provider-usage.v1 source", () => {
  it("lists pooled accounts under local host without polling, fetches single account with cache & disabled filtering", async () => {
    const home = await tmpDir("agy-us-home-");
    const dataDir = await tmpDir("agy-us-data-");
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
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.88, reset_time: "2026-12-05T05:00:00Z" },
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.6, reset_time: "2026-12-10T00:00:00Z" },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-10T00:00:00Z" },
                  { id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 1 },
                ],
              },
            ],
          },
        },
      }),
    }));

    let now = 1_796_430_000_000;
    const pool = new AntigravityPool({
      kv: createMemoryKv(),
      pluginDataDir: dataDir,
      home,
      now: () => now,
      resolveAgy: async () => "/usr/bin/agy",
      runUsage,
    });
    await pool.initialize();

    const localHost = new LocalHostResolver(async () => [
      { id: "host_hetzner", name: "hetzner", route: null },
      { id: "host_mac", name: "MacBook", route: { providerId: "connect" } },
    ]);

    const register = vi.fn();
    registerUsageSource(
      { rpc: { register } } as unknown as BbPluginApi,
      pool,
      localHost,
    );

    const [, handlers, options] = register.mock.calls[0]!;
    expect(options.experimental_discoverable).toBe(true);

    // 1. listResources reads metadata only, no subprocesses
    const listed = usageResourceListSchema.parse(await handlers[usageListMethod]({}));
    expect(listed).toEqual({
      resources: [
        {
          id: "default",
          providerId: PROVIDER_ID,
          accountKey: null,
          label: "Antigravity",
          scope: { kind: "host", hostId: "host_hetzner", hostName: "hetzner" },
        },
      ],
    });
    expect(runUsage).not.toHaveBeenCalled();

    // 2. getResource (never observed) polls once, omits disabled 3p-5h bucket
    const m1 = usageMeasurementSchema.parse(
      await handlers[usageFetchMethod]({ resourceId: "default", refresh: false }),
    );
    expect(runUsage).toHaveBeenCalledTimes(1);
    expect(m1).toMatchObject({
      accountKey: null,
      observedAt: now,
      usage: {
        status: "ok",
        accountEmail: "erwin@example.com",
        windows: [
          { id: "gemini-5h", kind: "five-hour", label: "Gemini 5h", usedPercent: expect.closeTo(12, 4) },
          { id: "gemini-weekly", kind: "weekly", label: "Gemini 7d", usedPercent: expect.closeTo(40, 4) },
          { id: "3p-weekly", kind: "weekly", label: "Claude/GPT 7d", usedPercent: 100 },
        ],
      },
    });

    // 3. Cached read within 3 min TTL does NOT re-run subprocess
    now += 60_000;
    await handlers[usageFetchMethod]({ resourceId: "default", refresh: false });
    expect(runUsage).toHaveBeenCalledTimes(1);

    // 4. refresh: true forces fresh subprocess
    now += 1_000;
    await handlers[usageFetchMethod]({ resourceId: "default", refresh: true });
    expect(runUsage).toHaveBeenCalledTimes(2);

    // 5. Unknown resource throws
    await expect(
      handlers[usageFetchMethod]({ resourceId: "missing", refresh: false }),
    ).rejects.toThrow(/no longer exists/i);

    pool.dispose();
  });

  it("distinguishes multiple accounts with `Antigravity · <label>` and falls back to shared scope when local host is unavailable", async () => {
    const home = await tmpDir("agy-us-multi-home-");
    const dataDir = await tmpDir("agy-us-multi-data-");
    const kv = createMemoryKv();
    await kv.set("antigravity:accounts:v1", {
      version: 1,
      defaultUnlinked: false,
      accounts: [
        {
          id: "default",
          label: "Personal",
          email: "a@example.com",
          appDataDir: path.join(dataDir, "profiles", "a"),
          managed: false,
          enabled: true,
          createdAt: 1,
          lastUsedAt: null,
          lastAssignedAt: null,
        },
        {
          id: "acct_2",
          label: "Work",
          email: "b@example.com",
          appDataDir: path.join(dataDir, "profiles", "b"),
          managed: true,
          enabled: true,
          createdAt: 2,
          lastUsedAt: null,
          lastAssignedAt: null,
        },
      ],
      usageCache: {},
    });

    const pool = new AntigravityPool({
      kv,
      pluginDataDir: dataDir,
      home,
      resolveAgy: async () => "/usr/bin/agy",
    });
    await pool.initialize();

    const localHost = new LocalHostResolver(async () => []);
    const register = vi.fn();
    registerUsageSource({ rpc: { register } } as unknown as BbPluginApi, pool, localHost);
    const [, handlers] = register.mock.calls[0]!;

    const listed = usageResourceListSchema.parse(await handlers[usageListMethod]({}));
    expect(listed.label).toBe("Antigravity");
    expect(listed.resources.map((r) => ({ id: r.id, label: r.label, scope: r.scope }))).toEqual([
      { id: "default", label: "Antigravity · Personal", scope: { kind: "shared" } },
      { id: "acct_2", label: "Antigravity · Work", scope: { kind: "shared" } },
    ]);
    pool.dispose();
  });
});
