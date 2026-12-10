import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createFxCli } from "./src/cli.js";
import { appContract, POOL_CHANGED_CHANNEL, PROVIDER_ID } from "./src/contract.js";
import { LocalHostResolver } from "./src/local-host.js";
import { FxPool, isAuthFailure, rateLimitFromTurnFailure } from "./src/pool.js";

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
  bb.onDispose(() => pool.dispose());

  // fx profiles live on this server's disk, so only threads on this host are routed.
  bb.providers.experimental_contributeEnv(PROVIDER_ID, async (context) => {
    if (!(await localHost.isLocalHostId(context.hostId))) return [];
    return pool.contributeEnv(context);
  });

  bb.providers.experimental_contributeEnvHealth(PROVIDER_ID, async (context) => {
    if (!(await localHost.isLocalHostId(context.hostId))) return null;
    return pool.contributeEnvHealth();
  });

  // A turn that hits a quota benches its account, so BB's retry or the next turn
  // resumes the session on another one. A refused credential marks the account
  // signed out. Only threads this plugin pinned count.
  bb.events.on("turn.failed", (event) => {
    const rateLimit = rateLimitFromTurnFailure(event, PROVIDER_ID);
    if (rateLimit) {
      pool.noteRateLimit({ threadId: event.threadId, resetsAtMs: rateLimit.resetsAtMs });
    } else if (isAuthFailure(event)) {
      pool.noteAuthFailure({ threadId: event.threadId });
    }
  });

  bb.events.on("thread.deleted", async ({ thread }) => {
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
