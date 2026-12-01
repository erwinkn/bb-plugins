import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import Database from "better-sqlite3";
import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account } from "./contracts.js";
import { accountStatus, isQuotaExhausted, usableAt } from "./quota.js";
import { AccountStore, QUOTA_MIGRATIONS, QuotaStore } from "./store.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function delayedAccountReads(kv: PluginKvStorage): PluginKvStorage {
  return {
    async get<T>(key: string): Promise<T | undefined> {
      const value = await kv.get<T>(key);
      if (key === "accounts:v1") {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return value;
    },
    set: (key, value) => kv.set(key, value),
    delete: (key) => kv.delete(key),
    list: (prefix) => kv.list(prefix),
  };
}

describe("AccountStore", () => {
  it("loads account metadata written before account UUIDs were stored", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "bb-account-store-"));
    const host = createFakePluginHost({ pluginId: "account-pool-local", dataDir });
    const store = new AccountStore(
      host.bb.storage.kv,
      path.join(dataDir, "secrets"),
    );
    await host.bb.storage.kv.set("accounts:v1", [
      {
        id: "11111111-1111-4111-8111-111111111111",
        provider: "claude",
        kind: "oauth",
        label: "existing",
        email: null,
        subscriptionType: null,
        rateLimitTier: null,
        enabled: true,
        priority: 100,
        createdAt: 1,
      },
    ]);
    cleanups.push(async () => {
      await host.harness.lifecycle.dispose();
      await fs.rm(dataDir, { recursive: true, force: true });
    });

    expect(await store.list()).toEqual([
      expect.objectContaining({ accountUuid: null }),
    ]);
  });

  it("reuses parsed accounts and secrets until the store changes them", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "bb-account-store-"));
    const host = createFakePluginHost({ pluginId: "account-pool-local", dataDir });
    const store = new AccountStore(host.bb.storage.kv, path.join(dataDir, "secrets"));
    cleanups.push(async () => {
      await host.harness.lifecycle.dispose();
      await fs.rm(dataDir, { recursive: true, force: true });
    });
    const account = await store.add({
      provider: "claude", kind: "api-key", label: "first", email: null, accountUuid: null,
      subscriptionType: null, rateLimitTier: null, enabled: true, priority: 1,
    }, { kind: "api-key", apiKey: "initial" });
    const get = vi.spyOn(host.bb.storage.kv, "get");
    const read = vi.spyOn(fs, "readFile");
    try {
      await Promise.all([store.list(), store.list(), store.readSecret(account.id), store.readSecret(account.id)]);
      await store.list();
      expect(await store.readSecret(account.id)).toEqual({ kind: "api-key", apiKey: "initial" });
      expect(get).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
      await store.setEnabled(account.id, false);
      expect(await store.get(account.id)).toMatchObject({ enabled: false });
      await store.writeSecret(account.id, { kind: "api-key", apiKey: "rotated" });
      expect(await store.readSecret(account.id)).toEqual({ kind: "api-key", apiKey: "rotated" });
      await store.remove(account.id);
      expect(await store.list()).toEqual([]);
      await expect(store.readSecret(account.id)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      read.mockRestore();
      get.mockRestore();
    }
  });

  it("preserves both accounts added concurrently", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "bb-account-store-"));
    const host = createFakePluginHost({ pluginId: "account-pool-local", dataDir });
    const secretsDir = path.join(dataDir, "secrets");
    const store = new AccountStore(
      delayedAccountReads(host.bb.storage.kv),
      secretsDir,
    );
    await store.initialize();
    cleanups.push(async () => {
      await host.harness.lifecycle.dispose();
      await fs.rm(dataDir, { recursive: true, force: true });
    });
    const account = (
      label: string,
    ): Omit<Account, "id" | "createdAt" | "lastUsedAt" | "lastUsedHostId"> => ({
      provider: "claude",
      kind: "api-key",
      label,
      email: null,
      accountUuid: null,
      subscriptionType: null,
      rateLimitTier: null,
      enabled: true,
      priority: 100,
    });

    const [first, second] = await Promise.all([
      store.add(account("first"), { kind: "api-key", apiKey: "sk-first" }),
      store.add(account("second"), { kind: "api-key", apiKey: "sk-second" }),
    ]);

    expect((await store.list()).map((entry) => entry.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );
  });
});

describe("QuotaStore", () => {
  it("migrates an existing quota table to family observations", () => {
    const database = new Database(":memory:");
    const initial = QUOTA_MIGRATIONS[0];
    const familyMigration = QUOTA_MIGRATIONS[1];
    const windowMigration = QUOTA_MIGRATIONS[2];
    if (
      initial === undefined ||
      familyMigration === undefined ||
      windowMigration === undefined
    ) {
      throw new Error("Expected quota migrations.");
    }
    database.exec(initial);
    database
      .prepare(
        `INSERT INTO account_quota (
          account_id, seven_day_utilization, bucket_exhaustion_json
        ) VALUES (?, ?, ?)`,
      )
      .run(
        "11111111-1111-4111-8111-111111111111",
        0.5,
        '{"7d_oi":4102452000000}',
      );
    database.exec(familyMigration);
    database.exec(windowMigration);
    const quotas = new QuotaStore(database);

    const migrated = quotas.get("11111111-1111-4111-8111-111111111111");
    expect(migrated.sevenDayUtilization).toBe(0.5);
    expect(migrated.limitWindows).toEqual([]);
    expect(migrated.familyWeekly).toEqual({
      fable: null,
      sonnet: null,
      opus: null,
      haiku: null,
      other: null,
    });
    quotas.put({
      ...migrated,
      familyWeekly: {
        ...migrated.familyWeekly,
        fable: {
          utilization: 1,
          resetAt: 4_102_452_000_000,
          status: "rejected",
          observedAt: 10,
          source: "usage",
        },
      },
    });
    expect(
      quotas.get("11111111-1111-4111-8111-111111111111").familyWeekly.fable,
    ).toMatchObject({ utilization: 1, source: "usage" });
    quotas.put({
      ...migrated,
      limitWindows: [
        {
          slot: "primary",
          windowMinutes: 10_080,
          utilization: 0.48,
          resetAt: 4_102_452_000_000,
          status: "allowed",
          observedAt: 10,
          source: "usage",
        },
      ],
    });
    expect(
      quotas.get("11111111-1111-4111-8111-111111111111").limitWindows,
    ).toEqual([
      {
        slot: "primary",
        windowMinutes: 10_080,
        utilization: 0.48,
        resetAt: 4_102_452_000_000,
        status: "allowed",
        observedAt: 10,
        source: "usage",
      },
    ]);
    database.close();
  });

  it("lets no stored Claude 5h value block an account, and keeps a quota rejection", () => {
    const database = new Database(":memory:");
    for (const migration of QUOTA_MIGRATIONS.slice(0, 3)) database.exec(migration);
    const id = "11111111-1111-4111-8111-111111111111";
    const now = 1_800_000_000_000;
    // What an older build left: a spent 5h window with a reset still ahead, and none at all.
    database
      .prepare(
        `INSERT INTO account_quota (
          account_id, five_hour_utilization, five_hour_reset_at, five_hour_status,
          seven_day_utilization, seven_day_status
        ) VALUES (?, 1, ?, 'rejected', 0.4, 'allowed')`,
      )
      .run(id, now + 60 * 60_000);
    const quotas = new QuotaStore(database);
    const account: Account = {
      id,
      provider: "claude",
      kind: "oauth",
      label: "claude",
      email: null,
      accountUuid: null,
      subscriptionType: null,
      rateLimitTier: null,
      enabled: true,
      priority: 100,
      createdAt: 1,
      lastUsedAt: null,
      lastUsedHostId: null,
    };
    const stale = quotas.get(id);
    expect(stale).not.toHaveProperty("fiveHourStatus");
    expect(isQuotaExhausted(stale, "opus", 0.95, now)).toBe(false);
    expect(accountStatus(account, stale, 0.95, now)).toBe("ready");
    const missing = quotas.get("22222222-2222-4222-8222-222222222222");
    expect(isQuotaExhausted(missing, "opus", 0.95, now)).toBe(false);
    expect(accountStatus(account, missing, 0.95, now)).toBe("ready");

    // A write clears the stale 5h columns and keeps a rejection until its reset.
    const rejectedUntil = now + 2 * 60 * 60_000;
    quotas.put({ ...stale, rejectedUntil, rejectedAt: now, rejectedLimit: "seven_day" });
    expect(
      database
        .prepare(
          "SELECT five_hour_utilization, five_hour_status, bucket_exhaustion_json FROM account_quota",
        )
        .get(),
    ).toEqual({
      five_hour_utilization: null,
      five_hour_status: null,
      bucket_exhaustion_json: JSON.stringify({ rejectedUntil, rejectedAt: now, rejectedLimit: "seven_day" }),
    });
    const rejected = quotas.get(id);
    expect(rejected).toMatchObject({ rejectedUntil, rejectedAt: now, rejectedLimit: "seven_day" });
    // A row an older build wrote has no time or limit for its rejection.
    database.prepare("UPDATE account_quota SET bucket_exhaustion_json = ?").run(JSON.stringify({ rejectedUntil }));
    expect(quotas.get(id)).toMatchObject({ rejectedUntil, rejectedAt: null, rejectedLimit: null });
    expect(accountStatus(account, rejected, 0.95, now)).toBe("exhausted");
    expect(isQuotaExhausted(rejected, "sonnet", 0.95, now)).toBe(true);
    expect(usableAt(rejected, "opus", 0.95, now)).toBe(rejectedUntil);
    expect(accountStatus(account, rejected, 0.95, rejectedUntil)).toBe("ready");
    quotas.put({ ...rejected, rejectedUntil: null });
    expect(quotas.get(id).rejectedUntil).toBeNull();
    database.close();
  });
});
