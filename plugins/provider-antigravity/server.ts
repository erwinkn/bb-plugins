import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createAntigravityCli } from "./src/cli.js";
import { appContract, POOL_CHANGED_CHANNEL, PROVIDER_ID } from "./src/contract.js";
import { LocalHostResolver } from "./src/local-host.js";
import { AntigravityPool, rateLimitFromTurnFailure } from "./src/pool.js";
import { quotaBannerWatcher } from "./src/quota-banner.js";
import { registerUsageSource } from "./src/usage-source.js";

const USAGE_REFRESH_INTERVAL_MS = 5 * 60_000;

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export default async function antigravityPlugin(bb: BbPluginApi): Promise<void> {
  const pluginDataDir = path.join(bb.server.experimental_dataDir, "plugins", bb.pluginId);
  const localHost = LocalHostResolver.fromPlugin(bb);
  const pool = new AntigravityPool({
    kv: bb.storage.kv,
    pluginDataDir,
    onChanged: () => bb.realtime.publish(POOL_CHANGED_CHANNEL, { at: Date.now() }),
    logWarn: (message) => bb.log.warn(message),
    logInfo: (message) => bb.log.info(message),
    resolveProviderThreadId: async (threadId, signal) => {
      const [row] = await bb.sdk.threads.events.list({
        threadId,
        types: ["thread/identity"],
        order: "desc",
        limit: "1",
        signal,
      });
      return row?.type === "thread/identity" ? row.data.providerThreadId : null;
    },
  });

  await pool.initialize();
  bb.onDispose(() => {
    pool.dispose();
  });

  // Per-thread and host-scoped environment contribution for BB's built-in `acp-antigravity`.
  bb.providers.experimental_contributeEnv(PROVIDER_ID, async (context) => {
    if (!(await localHost.isLocalHostId(context.hostId))) {
      return [];
    }
    return pool.contributeEnv(context);
  });

  bb.providers.experimental_contributeEnvHealth(PROVIDER_ID, async (context) => {
    if (!(await localHost.isLocalHostId(context.hostId))) {
      return null;
    }
    return pool.contributeEnvHealth();
  });

  // agy reports Gemini quota exhaustion as a "⚠ Individual quota reached" line in a
  // completed turn, never as `turn.failed`: read it on idle. Unpinned threads cost nothing.
  const banners = quotaBannerWatcher({
    providerId: PROVIDER_ID,
    pinnedAccountId: (threadId) => pool.getPinnedAccountId(threadId),
    events: { list: (args) => bb.sdk.threads.events.list(args) },
    noteRateLimit: (input) => pool.noteThreadRateLimit(input),
  });
  bb.events.on("thread.idle", async ({ thread }) => {
    await banners.idle(thread).catch((error) => bb.log.warn(`Antigravity quota banner check failed: ${String(error)}`));
  });

  bb.events.on("thread.deleted", async ({ thread }) => {
    banners.forget(thread.id);
    await pool.unpinThread(thread.id);
  });

  // A turn that fails on quota benches its account at once, so BB's retry or the
  // next turn resumes the session on a healthy account. Only pinned threads (ones
  // this plugin routed) count; the pool ignores every other thread.
  bb.events.on("turn.failed", (event) => {
    const rateLimit = rateLimitFromTurnFailure(event, PROVIDER_ID);
    if (rateLimit) {
      pool.noteThreadRateLimit({ threadId: event.threadId, resetsAtMs: rateLimit.resetsAtMs });
    }
  });

  registerUsageSource(bb, pool, localHost);

  bb.rpc.register(appContract, {
    status: () => pool.status(),
    refreshUsage: (input) =>
      pool.refreshUsage({
        accountId: input?.accountId,
        force: input?.force ?? true,
      }),
    signInStart: (input) => pool.signInStart(input),
    signInSubmit: ({ flowId, response }) => pool.signInSubmit(flowId, response),
    signInCancel: ({ flowId }) => pool.signInCancel(flowId),
    updateAccount: (input) => pool.updateAccount(input),
    removeAccount: ({ accountId }) => pool.removeAccount(accountId),
  });

  bb.cli.register(createAntigravityCli(pool));

  bb.background.service("usage-refresh", {
    async start(signal) {
      // Warm local host cache once the server is bound.
      await localHost.get().catch(() => null);
      while (!signal.aborted) {
        try {
          await pool.refreshStaleAccounts(signal);
        } catch (error) {
          bb.log.warn(
            `Background Antigravity usage refresh failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        await sleepAbortable(USAGE_REFRESH_INTERVAL_MS, signal);
      }
    },
  });
}
