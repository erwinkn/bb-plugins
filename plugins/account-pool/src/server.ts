import {
  createUpstreamTransport,
  transportErrorCode,
} from "./upstream-transport.js";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  ADVISOR_CONFIG_KEY,
  advisorConfigView,
  loadAdvisorConfig,
  mergeAdvisorConfig,
  type AdvisorConfigController,
} from "./advisor-config.js";
import { callerToken } from "./caller-token.js";
import { registerPoolCli } from "./cli.js";
import {
  accountPoolConfigSchema,
  accountPoolConfigSetInputSchema,
  type AccountPoolConfigController,
  type PoolProvider,
} from "./contracts.js";
import type {
  ImportedClaudeCredentials,
  ImportedCodexCredentials,
} from "./credentials.js";
import { createHub, type AccountPoolHub } from "./hub.js";
import {
  DEFAULT_RETENTION_DAYS,
  USAGE_LEDGER_KEY,
  UsageLedger,
  openLedgerDatabase,
  readResumeSamples,
  usageLedgerConfigSchema,
  type LedgerSettings,
} from "./ledger.js";
import { PoolOperations } from "./operations.js";
import {
  handlePoolerTurnFailed,
  maximumWaitMs,
  RETRY_SETTINGS,
  TURN_REQUEST_PAGE,
} from "./pooler-retry.js";
import { accountPoolRpcContract, createRpcHandlers } from "./rpc.js";
import { threadCacheState } from "./thread-cache.js";
import { ClaudeOAuthLogin } from "./oauth-login.js";
import { CodexDeviceLogin } from "./codex-device-login.js";
import {
  ACCOUNT_POOL_ACCOUNTS_CHANGED,
  ACCOUNT_POOL_ACCOUNT_REJECTED,
  ACCOUNT_POOL_CONFIG_CHANGED,
} from "./realtime.js";
import {
  AccountStore,
  HubTokenStore,
  PoolAffinityStore,
  QUOTA_MIGRATIONS,
  QuotaStore,
  RoutingStore,
} from "./store.js";
import {
  createInitiativesContextReader,
  INITIATIVES_PLUGIN_ID,
  threadRoleLabel,
} from "./thread-context.js";
import { SessionResolver } from "./session-resolver.js";
import {
  CacheWarmer,
  realWarmingTimers,
  type WarmingTimers,
} from "./warming.js";
import {
  PRIOR_SAMPLES,
  ResumeHistory,
  waitStateOf,
} from "./warming-economics.js";
import {
  effectiveWarmingConfig,
  loadWarmingConfig,
  mergeWarmingConfig,
  WARMING_CONFIG_KEY,
  warmingConfigView,
  type WarmingConfigController,
} from "./warming-config.js";
import { buildUsageReport } from "./usage-report.js";
import { applyRelink, planRelink } from "./usage-relink.js";
import { queryUsageQuota, runUsageRollup, UsageRollup } from "./usage-rollup.js";
import { parseOrThrow } from "./validation.js";
import { ResetClaimStore } from "./usage-resets.js";
import { AccountAlerts } from "./account-alerts.js";

export interface AccountPoolPluginOptions {
  fetch?: typeof fetch;
  now?: () => number;
  refreshUrl?: string;
  codexRefreshUrl?: string;
  codexUsageUrl?: string;
  usageUrl?: string;
  drainTimeoutMs?: number;
  maxAffinityBindings?: number;
  disposeTimeoutMs?: number;
  importCredentials?: () => Promise<ImportedClaudeCredentials>;
  importCodexCredentials?: () => Promise<ImportedCodexCredentials>;
  oauthAuthorizeUrl?: string;
  oauthTokenUrl?: string;
  oauthProfileUrl?: string;
  resetUrl?: (organizationUuid: string) => string;
  codexAuthBaseUrl?: string;
  // Loopback fetch for the Initiatives context read; tests stub it.
  projectsFetch?: typeof fetch;
  warmingTimers?: WarmingTimers;
}

const DISPOSE_INSPECTION_TIMEOUT_MS = 2_000;
// Background BB and Initiatives reads made while linking a thread give up after this long.
const LINK_READ_TIMEOUT_MS = 5_000;
const LABEL_RETRY_MS = 30_000;
const MAX_LABEL_READS = 256;
const MAX_THREAD_SCOPES = 256;
// The most events BB's thread events route returns in a page.
const IDENTITY_PAGE = 100;
// Waits economic warming calibrates from, and how often that history is read again. The read is
// synchronous, so it is bounded in age and rows.
const RESUME_HISTORY_DAYS = 7;
const RESUME_HISTORY_ROWS = 20_000;
const RESUME_HISTORY_REFRESH_MS = 10 * 60_000;
const DISPOSE_INSPECTION_TIMEOUT = Symbol("dispose-inspection-timeout");
// The usage rollup runs in the background (runUsageRollup) while the hub service is active: once a
// minute when caught up, and after a held lock, a second later, backing off to a minute. Stats
// queries only read.
const ROLLUP_IDLE_MS = 60_000;
const ROLLUP_BUSY_MS = 1_000;

export function helloResponse(): Response {
  return new Response(null, { status: 200 });
}

export function createAccountPoolPlugin(
  options: AccountPoolPluginOptions = {},
) {
  return async function accountPoolPlugin(bb: BbPluginApi): Promise<void> {
    let currentSettings = accountPoolConfigSchema.parse(
      (await bb.storage.kv.get("config")) ?? {},
    );
    const config: AccountPoolConfigController = {
      get: () => currentSettings,
      set: async (input) => {
        const update = accountPoolConfigSetInputSchema.parse(input);
        const next = accountPoolConfigSchema.parse({
          ...currentSettings,
          ...update,
        });
        await bb.storage.kv.set("config", next);
        currentSettings = next;
        // Declared below; config.set is reachable only once RPC and the CLI are registered.
        recordLedgerSettings();
        bb.realtime.publish(ACCOUNT_POOL_CONFIG_CHANGED, {});
        return next;
      },
    };
    // Advisor and cache-warming settings are separate records. A stored record that fails
    // validation turns its feature off and reports why; native startup never depends on them.
    let advisorState = loadAdvisorConfig(
      await bb.storage.kv.get(ADVISOR_CONFIG_KEY),
    );
    if (!advisorState.ok) bb.log.warn(advisorState.error);
    const advisor: AdvisorConfigController = {
      get: () =>
        advisorConfigView(advisorState, currentSettings.switchThreshold),
      set: async (input) => {
        const next = mergeAdvisorConfig(
          advisorState,
          input,
          currentSettings.switchThreshold,
        );
        await bb.storage.kv.set(ADVISOR_CONFIG_KEY, next);
        advisorState = { ok: true, config: next };
        bb.realtime.publish(ACCOUNT_POOL_CONFIG_CHANGED, {});
        return advisorConfigView(advisorState, currentSettings.switchThreshold);
      },
    };
    let warmingState = loadWarmingConfig(
      await bb.storage.kv.get(WARMING_CONFIG_KEY),
    );
    if (!warmingState.ok) bb.log.warn(warmingState.error);
    else if (warmingState.migrated) {
      await bb.storage.kv.set(WARMING_CONFIG_KEY, warmingState.config);
      bb.log.info(
        `Account Pooler migrated ${WARMING_CONFIG_KEY} to economic warming (maxRefreshesPerHour ${warmingState.config.maxRefreshesPerHour}).`,
      );
    }
    const secretDir = path.join(
      bb.server.experimental_dataDir,
      "plugins",
      bb.pluginId,
      "secrets",
      "accounts",
    );
    const accounts = new AccountStore(bb.storage.kv, secretDir);
    await accounts.initialize();
    const now = options.now ?? Date.now;
    const hubTokens = new HubTokenStore(secretDir, now);
    await hubTokens.initialize();
    const enrolledHosts = await bb.sdk.hosts.list();
    await hubTokens.prune(enrolledHosts.map((host) => host.id));
    const routing = new RoutingStore(bb.storage.kv, now);
    const db = bb.storage.database();
    bb.storage.migrate(db, QUOTA_MIGRATIONS);
    // The usage ledger's own record. An invalid one keeps the default retention.
    const storedLedgerConfig = usageLedgerConfigSchema.safeParse(
      (await bb.storage.kv.get(USAGE_LEDGER_KEY)) ?? {
        retentionDays: DEFAULT_RETENTION_DAYS,
      },
    );
    if (!storedLedgerConfig.success)
      bb.log.warn(
        `Stored ${USAGE_LEDGER_KEY} is invalid; keeping usage rows for ${DEFAULT_RETENTION_DAYS} days.`,
      );
    let retentionDays = storedLedgerConfig.success
      ? storedLedgerConfig.data.retentionDays
      : DEFAULT_RETENTION_DAYS;
    // Assigned below, once the warmer and the Initiatives reader exist.
    let threadLabel: (sessionKey: string) => {
      threadId: string;
      role: string | null;
    } | null = () => null;
    const ledgerDb = openLedgerDatabase(db, (message) => bb.log.warn(message));
    const ledger = new UsageLedger({
      db: ledgerDb,
      now,
      retentionDays: () => retentionDays,
      thread: (sessionKey) => threadLabel(sessionKey),
      role: (threadId) => threadRoleLabel(projectsContext.peek(threadId)),
      log: (message) => bb.log.warn(message),
    });
    const quotas = new QuotaStore(db, (quota) => ledger.quota(quota));
    const transport =
      options.fetch === undefined ? createUpstreamTransport() : null;
    const upstreamFetch = options.fetch ?? transport?.fetch;
    let hubRef: AccountPoolHub | null = null;
    const projectsContext = createInitiativesContextReader({
      fetch: options.projectsFetch ?? fetch,
      baseUrl: () => bb.server.loopbackBaseUrl,
      token: async () =>
        (await bb.sdk.plugins.token({ pluginId: INITIATIVES_PLUGIN_ID })).token,
      now,
    });
    // A thread's session is the providerThreadId of its latest thread/identity event, which BB
    // records when the Claude Code or Codex session starts, before its first request. (threads.context
    // names the session only in the snapshot BB takes at the end of a turn, so it cannot link a
    // thread mid-turn, nor a new thread before its first turn ends.)
    const threadIdentity = async (
      threadId: string,
      signal?: AbortSignal,
    ): Promise<string | null> => {
      const [event] = await bb.sdk.threads.events.list({
        threadId,
        types: ["thread/identity"],
        order: "desc",
        limit: "1",
        signal,
      });
      return event?.type === "thread/identity"
        ? event.data.providerThreadId
        : null;
    };
    // When BB last started a turn on a thread: its latest turn/started event, not the later
    // client/turn/requested of a message queued behind a running turn. 0 when it has none.
    const turnStartedAt = async (threadId: string, signal: AbortSignal): Promise<number | null> => {
      const [event] = await bb.sdk.threads.events.list({
        threadId,
        types: ["turn/started"],
        order: "desc",
        limit: "1",
        signal,
      });
      if (event === undefined) return 0;
      const at = typeof event.createdAt === "number" ? event.createdAt : Date.parse(String(event.createdAt));
      return Number.isFinite(at) ? at : null;
    };
    // A request on a session no thread is linked to (a thread's first turn, or any turn after a
    // reload) asks, in the background, which running thread reports that session. Linking also reads
    // the thread's Initiative context, so the ledger labels its requests from the start.
    const warmingTimers = options.warmingTimers ?? realWarmingTimers;
    const resolver = new SessionResolver({
      now,
      timers: warmingTimers,
      listRunning: (signal) => bb.sdk.threads.listRunning({ signal }),
      identity: threadIdentity,
      link: (threadId, session) => linkSession(threadId, session),
      log: (message) => bb.log.debug(message),
    });
    bb.onDispose(() => resolver.dispose());
    // A thread's Initiative context, read in the background for the ledger's role label: when its
    // session links, and again at most every LABEL_RETRY_MS while no read has answered.
    const labelReads = new Map<string, number>();
    const readLabel = (threadId: string) => {
      labelReads.delete(threadId);
      labelReads.set(threadId, now());
      while (labelReads.size > MAX_LABEL_READS) {
        const oldest = labelReads.keys().next();
        if (!oldest.done) labelReads.delete(oldest.value);
      }
      void projectsContext
        .read(threadId, AbortSignal.timeout(LINK_READ_TIMEOUT_MS))
        .catch(() => undefined);
    };
    const linkSession = (threadId: string, session: string) => {
      warmer.linkSession(threadId, session);
      readLabel(threadId);
    };
    // What a thread waits on comes from BB's thread list, the one read that carries background
    // activity and pending questions; the list is narrowed to the thread's environment (its
    // project without one) and to active threads: an archived thread waits on nothing.
    const threadScopes = new Map<string, { environmentId: string | null; projectId: string }>();
    const threadScope = async (threadId: string, signal: AbortSignal) => {
      let scope = threadScopes.get(threadId);
      if (scope === undefined) {
        const thread = await bb.sdk.threads.get({ threadId, signal });
        scope = { environmentId: thread.environmentId, projectId: thread.projectId };
        threadScopes.set(threadId, scope);
        while (threadScopes.size > MAX_THREAD_SCOPES) {
          const oldest = threadScopes.keys().next();
          if (!oldest.done) threadScopes.delete(oldest.value);
        }
      }
      return scope;
    };
    // The project of a request's thread, for the accounts scoped to projects: from the cache only,
    // so a request never waits on it. A miss reads the thread in the background (one read at a
    // time per thread, and none for LABEL_RETRY_MS after a failed one) for the next request.
    const scopeReads = new Map<string, number>();
    const sessionProject = (session: string): string | null => {
      const threadId = warmer.threadOf(session);
      if (threadId === null) return null;
      const cached = threadScopes.get(threadId);
      if (cached !== undefined) return cached.projectId;
      const lastRead = scopeReads.get(threadId);
      if (lastRead === undefined || now() - lastRead >= LABEL_RETRY_MS) {
        scopeReads.delete(threadId);
        scopeReads.set(threadId, now());
        while (scopeReads.size > MAX_THREAD_SCOPES) {
          const oldest = scopeReads.keys().next();
          if (!oldest.done) scopeReads.delete(oldest.value);
        }
        void threadScope(threadId, AbortSignal.timeout(LINK_READ_TIMEOUT_MS)).then(
          () => scopeReads.delete(threadId),
          () => undefined,
        );
      }
      return null;
    };
    const waitState = async (threadId: string, signal: AbortSignal) => {
      const scope = await threadScope(threadId, signal);
      const rows = await bb.sdk.threads.list({
        ...(scope.environmentId === null
          ? { projectId: scope.projectId }
          : { environmentId: scope.environmentId }),
        archived: false,
        includeHidden: true,
        signal,
      });
      const row = rows.find((thread) => thread.id === threadId);
      return row === undefined ? null : waitStateOf(row);
    };
    let resumeHistory: { at: number; history: ResumeHistory } | null = null;
    const currentResumeHistory = () => {
      const at = now();
      if (resumeHistory === null || at - resumeHistory.at >= RESUME_HISTORY_REFRESH_MS) {
        let samples = PRIOR_SAMPLES;
        try {
          samples = [
            ...PRIOR_SAMPLES,
            ...readResumeSamples(
              ledgerDb,
              at - RESUME_HISTORY_DAYS * 24 * 60 * 60_000,
              at,
              RESUME_HISTORY_ROWS,
            ),
          ];
        } catch (error) {
          bb.log.warn(
            `Account Pooler could not read its warming history; using the built-in one: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        resumeHistory = { at, history: new ResumeHistory(samples) };
      }
      return resumeHistory.history;
    };
    const warmer = new CacheWarmer({
      now,
      timers: warmingTimers,
      config: () => effectiveWarmingConfig(warmingState),
      switchThreshold: () => currentSettings.switchThreshold,
      readContext: (threadId, signal, readOptions) =>
        projectsContext.read(threadId, signal, readOptions),
      threadSession: (threadId, signal) => threadIdentity(threadId, signal),
      resolveSession: (session) => resolver.resolve(session),
      turnStartedAt,
      waitState,
      resumeHistory: currentResumeHistory,
      recordOutcome: (outcome) => ledger.warming(outcome),
      keepAlive: (request, signal) =>
        hubRef === null
          ? Promise.resolve({ kind: "skipped", reason: "hub not ready" })
          : hubRef.keepAlive(request, signal),
    });
    bb.onDispose(() => warmer.dispose());
    threadLabel = (sessionKey) => {
      const threadId = sessionKey.startsWith("session:")
        ? warmer.threadOf(sessionKey.slice(8))
        : null;
      if (threadId === null) return null;
      const context = projectsContext.peek(threadId);
      const lastRead = labelReads.get(threadId);
      if (context === null && (lastRead === undefined || now() - lastRead >= LABEL_RETRY_MS))
        readLabel(threadId);
      return { threadId, role: threadRoleLabel(context) };
    };
    // The settings a usage report splits periods by: recorded now, and after every change.
    const recordLedgerSettings = () => {
      const { historyLimit: _limit, historyMinutes: _minutes, ...warming } =
        effectiveWarmingConfig(warmingState);
      const settings: LedgerSettings = {
        claudeMainCacheTtl: currentSettings.claudeMainCacheTtl,
        warming,
      };
      ledger.settings(settings);
    };
    recordLedgerSettings();
    ledger.flush();
    const rollup = new UsageRollup({
      db: ledgerDb,
      now,
      openSince: () => {
        const open = hubRef?.openSince() ?? null;
        const queued = ledger.oldestQueued();
        return open === null ? queued : queued === null ? open : Math.min(open, queued);
      },
      retentionDays: () => retentionDays,
      log: (message) => bb.log.warn(message),
    });
    // Started by the hub service, not here: BB runs this factory before the previous instance has
    // drained, and a rollup that starts then can finalize an hour the old hub still writes into.
    let stopRollup: (() => void) | null = null;
    const startRollup = () =>
      runUsageRollup(rollup, {
        idleMs: ROLLUP_IDLE_MS,
        busyMs: ROLLUP_BUSY_MS,
        defer: (run, delayMs) => {
          const timer = setTimeout(run, delayMs);
          timer.unref();
          return () => clearTimeout(timer);
        },
      });
    bb.onDispose(() => {
      stopRollup?.();
      ledger.close();
      if (ledgerDb !== db) ledgerDb.close();
    });
    const warming: WarmingConfigController = {
      get: () =>
        warmingConfigView(warmingState, currentSettings.switchThreshold),
      set: async (input) => {
        const previous = effectiveWarmingConfig(warmingState);
        const next = mergeWarmingConfig(warmingState, input);
        await bb.storage.kv.set(WARMING_CONFIG_KEY, next);
        warmingState = { ok: true, config: next };
        recordLedgerSettings();
        if (next.mode !== previous.mode)
          warmer.cancelAll(`warming mode changed to ${next.mode}`);
        // A narrower family list ends its leases and admissions before anything else is sent.
        warmer.reconcile();
        bb.realtime.publish(ACCOUNT_POOL_CONFIG_CHANGED, {});
        return warmingConfigView(warmingState, currentSettings.switchThreshold);
      },
    };
    for (const event of ["thread.archived", "thread.deleted"] as const) {
      bb.events.on(event, ({ thread }) =>
        warmer.cancelThread(thread.id, `thread ${event.slice(7)}`),
      );
    }
    // Links a Claude thread to the Claude Code session its requests carry, from BB's own record of
    // the thread's provider session. Nothing is added to the thread's environment. A turn start
    // ends the thread's leases first, synchronously: a new session may not have reported its
    // identity yet, and its first request then links it (resolveSession).
    for (const event of ["thread.active", "thread.idle"] as const) {
      bb.events.on(event, async ({ thread }) => {
        if (thread.providerId !== "claude-code") return;
        if (event === "thread.active") warmer.threadStarted(thread.id);
        if (!warmer.active()) return;
        try {
          const session = await threadIdentity(
            thread.id,
            AbortSignal.timeout(LINK_READ_TIMEOUT_MS),
          );
          if (session) linkSession(thread.id, session);
        } catch (error) {
          bb.log.debug(
            `Account Pooler could not read the session of ${thread.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      });
    }
    const resetClaims = new ResetClaimStore(bb.storage.kv);
    // BB gives a plugin server no way to notify a person directly: the alert goes to the log and to
    // every open BB window, where the app shows it as a toast that stays until dismissed.
    const accountAlerts = new AccountAlerts(
      bb.storage.kv,
      (alert) => {
        bb.log.warn(
          `Account Pooler holds ${alert.label} until someone acts upstream: ${alert.message}`,
        );
        bb.realtime.publish(ACCOUNT_POOL_ACCOUNT_REJECTED, alert);
      },
      (message) => bb.log.warn(message),
    );
    const hub = createHub({
      accounts,
      quotas,
      resetClaims,
      resetUrl: options.resetUrl,
      // Where pooler-retry logs its decisions; a claim sent is worth an info line.
      logReset: (message, level) =>
        level === "info" ? bb.log.info(message) : bb.log.debug(message),
      affinity: new PoolAffinityStore(db),
      hubTokens,
      getSettings: () => currentSettings,
      getAdvisorConfig: () => advisorState,
      fetch: upstreamFetch,
      now,
      refreshUrl: options.refreshUrl,
      codexRefreshUrl: options.codexRefreshUrl,
      codexUsageUrl: options.codexUsageUrl,
      usageUrl: options.usageUrl,
      profileUrl: options.oauthProfileUrl,
      importClaudeCredentials: options.importCredentials,
      importCodexCredentials: options.importCodexCredentials,
      drainTimeoutMs: options.drainTimeoutMs,
      maxAffinityBindings: options.maxAffinityBindings,
      onUpstreamError: (provider, error) =>
        bb.log.warn(
          `Account Pooler ${provider} transport failed: ${transportErrorCode(error)}.`,
        ),
      onAccountsChanged: () =>
        bb.realtime.publish(ACCOUNT_POOL_ACCOUNTS_CHANGED, {}),
      warming: warmer,
      ledger,
      sessionProject,
      onAccountRejected: (account, message) => void accountAlerts.rejected(account, message),
    });
    hubRef = hub;
    if (transport !== null) {
      bb.onDispose(async () => {
        await hub.stop();
        await transport.destroy();
      });
    }
    const operations = new PoolOperations(
      accounts,
      quotas,
      hub,
      hubTokens,
      routing,
      () => bb.sdk.hosts.list(),
      async (hostId) =>
        (await bb.sdk.system.providerStates({ hostId })).providers,
      now,
      () => bb.realtime.publish(ACCOUNT_POOL_ACCOUNTS_CHANGED, {}),
      (accountId) => hub.refreshUsage(accountId, true),
      resetClaims,
    );
    const login = new ClaudeOAuthLogin({
      fetch: upstreamFetch,
      now,
      authorizeUrl: options.oauthAuthorizeUrl,
      tokenUrl: options.oauthTokenUrl,
      profileUrl: options.oauthProfileUrl,
      addAccount: (authenticated) => operations.addOAuth(authenticated),
    });
    const codexLogin = new CodexDeviceLogin({
      fetch: upstreamFetch,
      now,
      authBaseUrl: options.codexAuthBaseUrl,
      addAccount: (authenticated) => operations.addCodexOAuth(authenticated),
    });
    if ((await accounts.list()).every((account) => !account.enabled)) {
      bb.status.needsConfiguration(
        "Add and enable a Claude or Codex account with `bb pool-local account add`.",
      );
    }
    bb.rpc.register(
      accountPoolRpcContract,
      createRpcHandlers(operations, login, codexLogin, config, advisor, {
        config: warming,
        status: () => warmer.status(),
        threadCache: (threadIds) =>
          threadCacheState(
            {
              db: ledgerDb,
              session: (threadId) =>
                threadIdentity(threadId, AbortSignal.timeout(LINK_READ_TIMEOUT_MS)),
              lease: (sessionId) => warmer.leaseOf(sessionId),
            },
            threadIds,
          ),
      }, {
        stats: (input) => rollup.stats(input),
        quota: (input) => queryUsageQuota(ledgerDb, input),
      }),
    );
    registerPoolCli(
      bb,
      operations,
      login,
      codexLogin,
      config,
      advisor,
      { config: warming, status: () => warmer.status() },
      {
        now,
        report: async (since) => {
          ledger.flush();
          const labels = Object.fromEntries(
            // Labels are often shared ("Erwin"), so the email tells accounts apart.
            (await accounts.list()).map((account) => [
              account.id,
              account.email ?? account.label,
            ]),
          );
          return buildUsageReport(db, {
            since,
            until: now(),
            ledger: { ...ledger.status(), retentionDays },
            accountLabels: labels,
          });
        },
        relink: async (apply) => {
          const store = { db: ledgerDb, ledger, now };
          const plan = await planRelink(store, {
            threads: async () =>
              (await bb.sdk.threads.list({ includeHidden: true })).map((thread) => thread.id),
            sessions: async (threadId) => {
              const sessions: string[] = [];
              for (let afterSeq: number | null = null; ; ) {
                const page = await bb.sdk.threads.events.list({
                  threadId,
                  types: ["thread/identity"],
                  order: "asc",
                  limit: String(IDENTITY_PAGE),
                  ...(afterSeq === null ? {} : { afterSeq: String(afterSeq) }),
                });
                for (const event of page)
                  if (event.type === "thread/identity") sessions.push(event.data.providerThreadId);
                if (page.length < IDENTITY_PAGE) return sessions;
                afterSeq = page.at(-1)!.seq;
              }
            },
            role: async (threadId) =>
              threadRoleLabel(
                await projectsContext.read(threadId, AbortSignal.timeout(LINK_READ_TIMEOUT_MS)),
              ),
          });
          return apply ? applyRelink(store, rollup, plan) : { plan, linkedRows: null };
        },
        retentionDays: () => retentionDays,
        setRetentionDays: async (days) => {
          const next = parseOrThrow(usageLedgerConfigSchema, {
            retentionDays: days,
          });
          await bb.storage.kv.set(USAGE_LEDGER_KEY, next);
          retentionDays = next.retentionDays;
          ledger.pruneSoon();
          return retentionDays;
        },
      },
    );
    const proxiedHealth = async (provider: PoolProvider) =>
      (await operations.isRoutingEnabled(provider)) &&
      (await operations.hasUsableEnabledAccount(provider))
        ? {
            label: "Proxied",
            statusMessage:
              "Credentials are provided by the Account Pooler hub.",
          }
        : null;
    const retrySettings = bb.settings.define(RETRY_SETTINGS);
    let retryMaximumWaitMs = maximumWaitMs(
      (await retrySettings.get()).autoRetryMaximumWait,
    );
    retrySettings.onChange((next) => {
      retryMaximumWaitMs = maximumWaitMs(next.autoRetryMaximumWait);
    });
    // Whether the Pooler contributes its URL and token to a thread's provider environment.
    const routesThread = async (provider: PoolProvider, threadId: string | null | undefined) =>
      (await operations.isRoutingEnabled(provider)) &&
      (threadId == null || !(await routing.isBypassed(threadId))) &&
      (await operations.hasUsableEnabledAccount(provider));
    bb.events.on("turn.failed", (event) =>
      handlePoolerTurnFailed(
        {
          now,
          random: Math.random,
          maxWaitMs: () => retryMaximumWaitMs,
          threadOf: async (threadId) => {
            const thread = await bb.sdk.threads.get({
              threadId,
              signal: AbortSignal.timeout(LINK_READ_TIMEOUT_MS),
            });
            return { providerId: thread.providerId, projectId: thread.projectId };
          },
          routes: routesThread,
          turnModel: async (threadId, requestId) => {
            const events = await bb.sdk.threads.events.list({
              threadId,
              types: ["client/turn/requested"],
              order: "desc",
              limit: String(TURN_REQUEST_PAGE),
              signal: AbortSignal.timeout(LINK_READ_TIMEOUT_MS),
            });
            for (const event of events)
              if (event.type === "client/turn/requested" && event.data.requestId === requestId)
                return event.data.execution.model;
            return null;
          },
          nextEligibleAt: (provider, model, project) => hub.nextEligibleAt(provider, model, project),
          sessionRetryAt: async (provider, threadId) => {
            try {
              const session = await threadIdentity(
                threadId,
                AbortSignal.timeout(LINK_READ_TIMEOUT_MS),
              );
              return session === null ? null : hub.sessionRetryAt(provider, session);
            } catch (error) {
              bb.log.debug(
                `Account Pooler could not read the session of ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
              );
              return null;
            }
          },
          retry: (args) => bb.sdk.threads.retry(args),
          log: (message) => bb.log.debug(message),
        },
        event,
      ),
    );
    bb.providers.experimental_contributeEnv("claude-code", async (context) => {
      if (!(await routesThread("claude", context.threadId))) return [];
      const token = callerToken(await hubTokens.forHost(context.hostId), context.projectId);
      if (context.threadId != null) await routing.recordRouted(context.threadId, context.hostId);
      return [
        {
          name: "CLAUDE_CODE_PROMPT_CACHE_TTL",
          value: currentSettings.claudeMainCacheTtl,
          reason:
            "Explicit Claude main-session cache TTL before authentication detection",
        },
        {
          name: "ANTHROPIC_BASE_URL",
          value: {
            serverPath: "/api/v1/plugins/account-pool-local/http",
          },
          reason: "Routed through the Account Pooler hub",
        },
        {
          name: "ANTHROPIC_AUTH_TOKEN",
          value: token,
          reason: "Account Pooler hub token for this machine, naming the thread's project",
        },
        {
          name: "ENABLE_TOOL_SEARCH",
          value: "true",
          reason:
            "Claude Code turns tool search off behind a custom base URL; the hub forwards tool_reference blocks",
        },
        {
          name: "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
          value: "1",
          reason: "The pool manages credentials for routed Claude sessions",
        },
        {
          name: "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
          value: "1",
          reason: "Keep Claude's first-party context window behind the pool",
        },
        {
          name: "BB_CLAUDE_MODELS_URL",
          value: { serverPath: "/api/v1/plugins/account-pool-local/http/claude/v1/models" },
          reason: "List Claude models through the pool",
        },
        ...(await operations.hasUsableEnabledAccount("claude", "oauth")
          ? [{ name: "ENABLE_PROMPT_CACHING_1H", value: "1", reason: "Use subscription prompt caching behind the pool" }]
          : []),
      ];
    });
    bb.providers.experimental_contributeEnvHealth("claude-code", () =>
      proxiedHealth("claude"),
    );
    bb.providers.experimental_contributeEnv("codex", async (context) => {
      if (!(await routesThread("codex", context.threadId))) return [];
      const token = callerToken(await hubTokens.forHost(context.hostId), context.projectId);
      return [
        {
          name: "CODEX_OPENAI_BASE_URL",
          value: {
            serverPath: "/api/v1/plugins/account-pool-local/http/v1",
          },
          reason: "Routed through the Account Pooler hub",
        },
        {
          name: "CODEX_POOL_AUTH_TOKEN",
          value: token,
          reason: "Account Pooler hub token for this machine, naming the thread's project",
        },
      ];
    });
    bb.providers.experimental_contributeEnvHealth("codex", () =>
      proxiedHealth("codex"),
    );
    bb.onDispose(async () => {
      codexLogin.dispose();
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const inspection = inspectDisableState(bb, operations);
        const timeout = new Promise<typeof DISPOSE_INSPECTION_TIMEOUT>(
          (resolve) => {
            timer = setTimeout(
              () => resolve(DISPOSE_INSPECTION_TIMEOUT),
              options.disposeTimeoutMs ?? DISPOSE_INSPECTION_TIMEOUT_MS,
            );
            timer.unref();
          },
        );
        const result = await Promise.race([inspection, timeout]);
        if (result === DISPOSE_INSPECTION_TIMEOUT) {
          bb.log.debug("Account Pooler disable inspection timed out.");
          return;
        }
        if (result !== null) bb.log.warn(result);
      } catch (error) {
        bb.log.debug(
          `Account Pooler disable inspection skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    });
    bb.http.route(
      "POST",
      "/v1/messages",
      (context) => hub.handle(context.req.raw, "claude"),
      { auth: "none" },
    );
    bb.http.route(
      "POST",
      "/v1/messages/count_tokens",
      (context) => hub.handle(context.req.raw, "claude"),
      { auth: "none" },
    );
    for (const route of [
      "/v1/responses",
      "/v1/images/generations",
      "/v1/images/edits",
      "/v1/alpha/search",
    ]) {
      bb.http.route(
        "POST",
        route,
        (context) => hub.handle(context.req.raw, "codex"),
        { auth: "none" },
      );
    }
    bb.http.route(
      "GET",
      "/v1/models",
      (context) => hub.handle(context.req.raw, "codex"),
      { auth: "none" },
    );
    bb.http.route(
      "GET",
      "/claude/v1/models",
      (context) => hub.handle(context.req.raw, "claude"),
      { auth: "none" },
    );
    // Advisor routes: BB checks the plugin token; the hub applies the advisor-config switch.
    bb.http.route(
      "POST",
      "/advisor/v1/messages",
      (context) => hub.handleAdvisor(context.req.raw, "claude"),
      { auth: "token" },
    );
    bb.http.route(
      "POST",
      "/advisor/v1/responses",
      (context) => hub.handleAdvisor(context.req.raw, "codex"),
      { auth: "token" },
    );
    bb.http.route("HEAD", "/api/hello", () => helloResponse(), {
      auth: "none",
    });
    bb.background.service("hub", {
      start: async (signal) => {
        stopRollup = startRollup();
        try {
          await hub.start(signal);
        } finally {
          stopRollup();
          stopRollup = null;
        }
      },
    });
  };
}

async function inspectDisableState(
  bb: BbPluginApi,
  operations: PoolOperations,
): Promise<string | null> {
  const installed = await bb.sdk.plugins.list();
  const disabled =
    installed.plugins.find((plugin) => plugin.id === bb.pluginId)?.enabled ===
    false;
  if (!disabled) return null;
  const warnings = await operations.routedThreadsWithoutLocalLogin();
  if (warnings.length === 0) return null;
  return `Account Pooler disabled with ${warnings.length} recently routed thread${warnings.length === 1 ? "" : "s"} on machines without a local Claude login. Run bb pool-local status before disabling to inspect them.`;
}

export default createAccountPoolPlugin();
