import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createFxCli } from "./src/cli.js";
import { appContract, POOL_CHANGED_CHANNEL, PROVIDER_ID } from "./src/contract.js";
import { LocalHostResolver } from "./src/local-host.js";
import { FxPool, isAuthFailure, rateLimitFromTurnFailure } from "./src/pool.js";
import { fxTurnRecoveryWatcher } from "./src/turn-recovery.js";

const STATUS_REFRESH_INTERVAL_MS = 5 * 60_000;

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

export default async function fxPlugin(bb: BbPluginApi): Promise<void> {
  const pluginDataDir = path.join(bb.server.experimental_dataDir, "plugins", bb.pluginId);
  const localHost = LocalHostResolver.fromPlugin(bb);
  const pool = new FxPool({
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

  const recovery = fxTurnRecoveryWatcher({
    providerId: PROVIDER_ID,
    pinnedAccountId: (threadId) => pool.getPinnedAccountId(threadId),
    events: { list: (args) => bb.sdk.threads.events.list(args) },
    noteRateLimit: (input) => pool.noteRateLimit(input),
    hasHealthyAlternative: (accountId) => pool.hasHealthyAlternative(accountId),
    send: ({ threadId, text }) =>
      bb.sdk.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }] }),
    retry: (args) => bb.sdk.threads.retry(args),
  });
  bb.onDispose(() => {
    recovery.dispose();
    pool.dispose();
  });

  // fx profiles live on this server's disk, so only threads on this host are routed.
  bb.providers.experimental_contributeEnv(PROVIDER_ID, async (context) => {
    if (!(await localHost.isLocalHostId(context.hostId))) return [];
    return pool.contributeEnv(context);
  });

  bb.providers.experimental_contributeEnvHealth(PROVIDER_ID, async (context) => {
    if (!(await localHost.isLocalHostId(context.hostId))) return null;
    return pool.contributeEnvHealth();
  });

  // Catch terminal rate-limit/quota banners on `thread.idle` and auto-continue on
  // another healthy account when one is available.
  bb.events.on("thread.idle", async ({ thread }) => {
    await recovery.idle(thread).catch((error) => bb.log.warn(`fx turn recovery failed: ${String(error)}`));
  });

  // A turn that hits a quota benches its account; a refused credential marks it signed
  // out. If another healthy account exists, retry the failed turn once on the rotated account.
  bb.events.on("turn.failed", (event) => {
    const rateLimit = rateLimitFromTurnFailure(event, PROVIDER_ID);
    if (rateLimit) {
      const benched = pool.noteRateLimit({ threadId: event.threadId, resetsAtMs: rateLimit.resetsAtMs });
      if (benched) {
        void recovery
          .onFailover({
            threadId: event.threadId,
            requestId: event.requestId,
            attemptNumber: event.attemptNumber,
            benchedAccountId: benched,
            reason: "Rotated to another fx account after rate limit",
          })
          .catch((error) => bb.log.warn(`fx turn failover retry failed: ${String(error)}`));
      }
    } else if (isAuthFailure(event)) {
      const benched = pool.noteAuthFailure({ threadId: event.threadId });
      if (benched) {
        void recovery
          .onFailover({
            threadId: event.threadId,
            requestId: event.requestId,
            attemptNumber: event.attemptNumber,
            benchedAccountId: benched,
            reason: "Rotated to another fx account after authentication failure",
          })
          .catch((error) => bb.log.warn(`fx turn failover retry failed: ${String(error)}`));
      }
    }
  });

  bb.events.on("thread.archived", ({ thread }) => {
    recovery.forget(thread.id);
  });

  bb.events.on("thread.deleted", async ({ thread }) => {
    recovery.forget(thread.id);
    await pool.unpinThread(thread.id);
  });

  bb.rpc.register(appContract, {
    status: () => pool.status(),
    refreshStatus: (input) => pool.refreshStatus({ accountId: input?.accountId }),
    addAccount: (input) => pool.addAccount(input),
    signInStart: ({ accountId }) => pool.signInStart({ accountId }),
    signInSubmit: ({ flowId, callbackUrl }) => pool.signInSubmit(flowId, callbackUrl),
    signInCancel: ({ flowId }) => pool.signInCancel(flowId),
    updateAccount: (input) => pool.updateAccount(input),
    removeAccount: ({ accountId }) => pool.removeAccount(accountId),
  });

  bb.cli.register(createFxCli(pool));

  bb.background.service("status-refresh", {
    async start(signal) {
      await localHost.get().catch(() => null);
      while (!signal.aborted) {
        try {
          await pool.refreshStatus({ signal });
        } catch (error) {
          bb.log.warn(`Background fx status refresh failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        await sleepAbortable(STATUS_REFRESH_INTERVAL_MS, signal);
      }
    },
  });
}
