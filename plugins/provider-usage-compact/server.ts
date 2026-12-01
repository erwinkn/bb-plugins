import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod/mini";
import { z as zod } from "zod";
import {
  usageSnapshotSchema,
  type PooledAccount,
  type ProviderPool,
  type ProviderUsage,
  type UsageMachine,
  type UsageMachineProvider,
  type UsageProvider,
  type UsageSnapshot,
} from "./usage-schema.js";

const TINT_COLOR_PATTERN =
  /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\([-+.%\w\s,/]*\)|[a-z]{3,20})$/iu;

export const providerUsageRpcContract = defineRpcContract({
  getUsage: {
    input: z.strictObject({
      force: z.boolean(),
      machineIds: z.nullable(z.array(z.string().check(z.minLength(1)))),
      maxAgeMs: z.number().check(z.int(), z.nonnegative()),
    }),
    output: usageSnapshotSchema,
  },
});

const DIRTY_CACHE_MAX_AGE_MS = 2 * 60_000;

// The Account Pooler routes Claude and Codex traffic across several accounts. Its status.get is
// shared briefly across requests. Without the plugin, or when it is slow or fails,
// every provider shows its machine's own usage.
const POOLER_PLUGIN_ID = "account-pool-local";
const POOLER_TIMEOUT_MS = 2_000;
const POOLED_PROVIDERS = { claude: "claude-code", codex: "codex" } as const;
const USAGE_STATS_PLUGIN_ID = "usage-stats";
const USAGE_STATS_HREF = "/plugins/usage-stats/usage";
const FAMILY_LABELS: Record<string, string> = {
  fable: "Fable",
  sonnet: "Sonnet",
  opus: "Opus",
  haiku: "Haiku",
};

/** The Pooler's status.get output, as far as the popup reads it (callRpc takes a full zod schema). */
const poolerQuotaSchema = zod.object({
  utilization: zod.nullable(zod.number()),
  resetAt: zod.nullable(zod.number()),
});
const poolerStatusSchema = zod.object({
  routing: zod.object({ claude: zod.boolean(), codex: zod.boolean() }),
  accounts: zod.array(
    zod.object({
      id: zod.string(),
      provider: zod.enum(["claude", "codex"]),
      label: zod.string(),
      email: zod.nullable(zod.string()),
      subscriptionType: zod.nullable(zod.string()),
      rateLimitTier: zod.nullable(zod.string()),
      status: zod.enum(["ready", "held", "exhausted", "error", "disabled"]),
      active: zod.optional(zod.boolean()),
      availableAt: zod.optional(zod.nullable(zod.number())),
      error: zod.nullable(zod.string()),
      sevenDayUtilization: zod.nullable(zod.number()),
      sevenDayResetAt: zod.nullable(zod.number()),
      familyWeekly: zod.record(zod.string(), zod.nullable(poolerQuotaSchema)),
      limitWindows: zod.array(
        zod.object({
          windowMinutes: zod.nullable(zod.number()),
          ...poolerQuotaSchema.shape,
        }),
      ),
    }),
  ),
});
type PoolerAccount = zod.infer<typeof poolerStatusSchema>["accounts"][number];

interface UsageRequest {
  force: boolean;
  machineIds: string[] | null;
  maxAgeMs: number;
}

/** Per-machine usage without the machine provider, which is resolved per request. */
type LoadedMachine = Omit<UsageMachine, "machineProvider">;

interface MachineCacheEntry {
  dirty: boolean;
  loadedAt: number;
  machine: LoadedMachine;
}

const READ_TIMEOUT_MS = 5_000;
const DIRECTORY_TTL_MS = 30_000;

async function withDeadline<T>(promise: Promise<T>, ms = READ_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Provider usage read timed out")), ms);
  });
  try { return await Promise.race([promise, timeout]); }
  finally { clearTimeout(timer!); }
}

function cachedRead<T>(load: () => Promise<T>, ttl: number) {
  let pending: Promise<T> | undefined;
  let cached: { value: T; at: number } | undefined;
  return (force: boolean) => {
    if (!force && cached && Date.now() - cached.at < ttl) return Promise.resolve(cached.value);
    pending ??= withDeadline(load()).then(value => {
      cached = { value, at: Date.now() };
      return value;
    }).catch(error => {
      if (cached) return cached.value;
      throw error;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}

function normalizedTint(
  tint: { light: string; dark: string } | undefined,
): { light: string; dark: string } | null {
  if (
    tint === undefined ||
    !TINT_COLOR_PATTERN.test(tint.light.trim()) ||
    !TINT_COLOR_PATTERN.test(tint.dark.trim())
  ) {
    return null;
  }
  return { light: tint.light.trim(), dark: tint.dark.trim() };
}

/**
 * Anthropic retired Claude's 5-hour limit. bb's Claude Code provider still emits it, as a
 * window of kind "five-hour". The SDK types a window loosely and does not declare `kind`, but
 * the field passes through. Codex's 5-hour window is real and stays.
 */
function isRetiredWindow(providerId: string, window: object): boolean {
  return (
    providerId === POOLED_PROVIDERS.claude &&
    "kind" in window &&
    window.kind === "five-hour"
  );
}

function normalizedUsage(
  providerId: string,
  usage: Awaited<
    ReturnType<BbPluginApi["sdk"]["system"]["usageLimits"]>
  >[string],
): ProviderUsage | null {
  if (usage === undefined) return null;
  switch (usage.status) {
    case "ok":
      return {
        status: "ok",
        accountEmail: usage.accountEmail,
        planLabel: usage.planLabel,
        windows: usage.windows
          .filter((window) => !isRetiredWindow(providerId, window))
          .map((window) => ({
            label: window.label,
            usedPercent: window.usedPercent,
            resetsAt: window.resetsAt,
            cost: window.cost ?? null,
          })),
      };
    case "not_installed":
      return { status: "not_installed" };
    case "unauthenticated":
      return { status: "unauthenticated" };
    case "expired":
      return { status: "expired" };
    case "error":
      return { status: "error", message: usage.message };
  }
}

type Host = Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>>[number];
type MachineProviderArtwork = Pick<UsageMachineProvider, "logoUrl" | "icon">;

function nonemptyOrNull(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Artwork for the machine providers known to this bb, keyed by provider ID.
 * Missing on hosts older than the experimental listing; every host then gets
 * an id-only record and the frontend falls back to the generic machine icon.
 */
async function loadMachineProviderArtwork(
  bb: BbPluginApi,
): Promise<Map<string, MachineProviderArtwork>> {
  const artwork = new Map<string, MachineProviderArtwork>();
  try {
    const providers = await bb.sdk.hosts.experimental_listProviders();
    for (const provider of providers) {
      artwork.set(provider.id, {
        logoUrl: nonemptyOrNull(provider.logoUrl),
        icon: nonemptyOrNull(provider.icon),
      });
    }
  } catch {
    // Keep the id-only fallback.
  }
  return artwork;
}

function resolveMachineProvider(
  host: Host,
  artwork: ReadonlyMap<string, MachineProviderArtwork>,
): UsageMachineProvider | null {
  const id = nonemptyOrNull(host.machineProviderId ?? null);
  if (id === null) return null;
  const known = artwork.get(id);
  return { id, logoUrl: known?.logoUrl ?? null, icon: known?.icon ?? null };
}
type Provider = Awaited<
  ReturnType<BbPluginApi["sdk"]["providers"]["list"]>
>[number];

function normalizedProvider(
  provider: Provider,
  usage: Awaited<ReturnType<BbPluginApi["sdk"]["system"]["usageLimits"]>>,
): UsageProvider {
  return {
    id: provider.id,
    displayName: provider.displayName,
    logoUrl: provider.logoUrl,
    iconGlyph: provider.icon?.glyph ?? null,
    iconTint: normalizedTint(provider.strings?.iconTint),
    signInHint:
      provider.strings?.signInHint ??
      "Sign in to " + provider.displayName + ", then reload usage.",
    expiredHint:
      provider.strings?.expiredHint ??
      "Your " +
        provider.displayName +
        " session expired. Sign in again, then reload usage.",
    usage: normalizedUsage(provider.id, usage[provider.id]),
  };
}

async function loadMachineUsage(
  bb: BbPluginApi,
  host: Host,
): Promise<LoadedMachine> {
  const providersPromise = withDeadline(bb.sdk.providers.list({
    hostId: host.id,
    capability: "usage",
  }));
  if (host.status === "disconnected") {
    try {
      const providers = await providersPromise;
      return {
        id: host.id,
        displayName: host.name,
        status: host.status,
        providers: providers.map((provider) =>
          normalizedProvider(provider, {}),
        ),
        error: null,
      };
    } catch {
      return {
        id: host.id,
        displayName: host.name,
        status: host.status,
        providers: [],
        error: "Provider information could not be loaded for this machine.",
      };
    }
  }
  const [providersResult, usageResult] = await Promise.allSettled([
    providersPromise,
    withDeadline(bb.sdk.system.usageLimits({ hostId: host.id })),
  ]);
  if (providersResult.status === "rejected") {
    return {
      id: host.id,
      displayName: host.name,
      status: host.status,
      providers: [],
      error: "Provider information could not be loaded for this machine.",
    };
  }
  if (usageResult.status === "rejected") {
    return {
      id: host.id,
      displayName: host.name,
      status: host.status,
      providers: providersResult.value.map((provider) =>
        normalizedProvider(provider, {}),
      ),
      error: "Usage could not be loaded for this machine.",
    };
  }
  return {
    id: host.id,
    displayName: host.name,
    status: host.status,
    providers: providersResult.value.map((provider) =>
      normalizedProvider(provider, usageResult.value),
    ),
    error: null,
  };
}

function isoOrNull(at: number | null | undefined): string | null {
  return at === null || at === undefined ? null : new Date(at).toISOString();
}

function windowLength(minutes: number): string {
  if (minutes % 1_440 === 0) return minutes / 1_440 + "d";
  if (minutes % 60 === 0) return minutes / 60 + "h";
  return minutes + "m";
}

/** "Max 20x" from the tier "default_claude_max_20x", else the subscription type. */
function poolerPlan(account: PoolerAccount): string | null {
  const multiple = /max_(\d+x)$/u.exec(account.rateLimitTier ?? "")?.[1];
  if (multiple !== undefined) return "Max " + multiple;
  const type = account.subscriptionType?.trim();
  return type ? type.charAt(0).toUpperCase() + type.slice(1) : null;
}

function poolerWindows(account: PoolerAccount): PooledAccount["windows"] {
  const windows: PooledAccount["windows"] = [];
  const add = (label: string, utilization: number | null, resetAt: number | null) => {
    if (utilization === null) return;
    windows.push({
      label,
      usedPercent: utilization * 100,
      resetsAt: isoOrNull(resetAt),
      cost: null,
    });
  };
  add("7d", account.sevenDayUtilization, account.sevenDayResetAt);
  for (const [family, quota] of Object.entries(account.familyWeekly)) {
    if (quota === null) continue;
    add((FAMILY_LABELS[family] ?? family) + " 7d", quota.utilization, quota.resetAt);
  }
  // Codex windows by length; a window without one carries no limit.
  for (const window of account.limitWindows) {
    if (window.windowMinutes === null) continue;
    add(windowLength(window.windowMinutes), window.utilization, window.resetAt);
  }
  return windows;
}

// The Usage stats page, when that plugin is installed and running; null otherwise.
async function loadDetailsHref(bb: BbPluginApi): Promise<string | null> {
  try {
    const plugin = (await bb.sdk.plugins.list()).plugins.find((entry) => entry.id === USAGE_STATS_PLUGIN_ID);
    return plugin?.enabled && plugin.status === "running" ? USAGE_STATS_HREF : null;
  } catch {
    return null;
  }
}

async function loadPools(bb: BbPluginApi): Promise<ProviderPool[]> {
  try {
    const status = await withDeadline(bb.sdk.plugins.callRpc({
      pluginId: POOLER_PLUGIN_ID,
      method: "status.get",
      input: null,
      outputSchema: poolerStatusSchema,
    }), POOLER_TIMEOUT_MS);
    const parsed = poolerStatusSchema.parse(status);
    return (["claude", "codex"] as const).flatMap((provider) => {
      const accounts = parsed.accounts.filter((account) => account.provider === provider);
      if (!parsed.routing[provider] || accounts.length === 0) return [];
      const plans = new Set(accounts.map(poolerPlan));
      return [
        {
          providerId: POOLED_PROVIDERS[provider],
          planLabel: plans.size === 1 ? [...plans][0]! : null,
          accounts: accounts.map((account) => ({
            id: account.id,
            // Labels are often shared ("Erwin"); the email tells accounts apart.
            name: nonemptyOrNull(account.email) ?? nonemptyOrNull(account.label) ?? account.id,
            status: account.status,
            active: account.active ?? false,
            availableAt: isoOrNull(account.availableAt),
            error: nonemptyOrNull(account.error),
            windows: poolerWindows(account),
          })),
        },
      ];
    });
  } catch {
    return [];
  }
}

export default function providerUsagePlugin(bb: BbPluginApi): void {
  const cache = new Map<string, MachineCacheEntry>();
  const pendingByMachine = new Map<string, Promise<LoadedMachine>>();
  const hostsList = cachedRead(() => bb.sdk.hosts.list(), DIRECTORY_TTL_MS);
  const artwork = cachedRead(() => loadMachineProviderArtwork(bb), DIRECTORY_TTL_MS);
  const poolStatus = cachedRead(() => loadPools(bb), 5_000);
  const details = cachedRead(() => loadDetailsHref(bb), DIRECTORY_TTL_MS);
  const environmentHosts = new Map<string, string | null>();

  const readMachine = async (
    host: Host,
    request: UsageRequest,
    targeted: boolean,
  ): Promise<LoadedMachine> => {
    const cached = cache.get(host.id);
    const effectiveMaxAgeMs =
      cached?.dirty === true
        ? Math.min(request.maxAgeMs, DIRTY_CACHE_MAX_AGE_MS)
        : request.maxAgeMs;
    const hostChanged =
      cached !== undefined &&
      (cached.machine.status !== host.status ||
        cached.machine.displayName !== host.name);
    if (
      cached !== undefined &&
      (!targeted ||
        (!request.force &&
          !hostChanged &&
          Date.now() - cached.loadedAt < effectiveMaxAgeMs))
    ) {
      cached.machine = {
        ...cached.machine,
        displayName: host.name,
        status: host.status,
      };
      return cached.machine;
    }
    const background = cached !== undefined && !request.force && !hostChanged;
    let pending = pendingByMachine.get(host.id);
    if (!pending) {
      pending = loadMachineUsage(bb, host).then(machine => {
        if (cached && !hostChanged && machine.error) {
          const previous = cached.machine.providers;
          const providers = machine.providers.length ? machine.providers.map(provider => ({
            ...provider, usage: provider.usage ?? previous.find(p => p.id === provider.id)?.usage ?? null,
          })) : previous;
          machine = { ...machine, providers };
        }
        cache.set(host.id, { dirty: machine.error !== null, loadedAt: Date.now(), machine });
        if (cached) bb.realtime.publish("usage-refreshed", { machineId: host.id });
        return machine;
      }).finally(() => { pendingByMachine.delete(host.id); });
      pendingByMachine.set(host.id, pending);
    }
    if (background) {
      void pending.catch(error => bb.log.warn(`Usage refresh failed for ${host.id}: ${String(error)}`));
      return cached.machine;
    }
    return pending;
  };

  const readUsage = async (request: UsageRequest): Promise<UsageSnapshot> => {
    const [hosts, machineProviderArtwork, pools, detailsHref] = await Promise.all([
      hostsList(request.force), artwork(request.force), poolStatus(request.force), details(request.force),
    ]);
    const hostIds = new Set(hosts.map((host) => host.id));
    for (const machineId of cache.keys()) {
      if (!hostIds.has(machineId)) cache.delete(machineId);
    }
    const targetedIds =
      request.machineIds === null ? null : new Set(request.machineIds);
    const machines = await Promise.all(hosts.map(async host => ({
      ...await readMachine(host, request, targetedIds === null || targetedIds.has(host.id) || !cache.has(host.id)),
      machineProvider: resolveMachineProvider(host, machineProviderArtwork),
    })));
    return { machines, pools, detailsHref };
  };

  const markDirty = (machineId: string | null): void => {
    if (machineId === null) {
      for (const entry of cache.values()) entry.dirty = true;
    } else {
      const entry = cache.get(machineId);
      if (entry !== undefined) entry.dirty = true;
    }
  };

  const markDirtyForThread = async (environmentId: string | null) => {
    if (environmentId === null) {
      markDirty(null);
      return;
    }
    let hostId = environmentHosts.get(environmentId);
    if (hostId === undefined) {
      try {
        const environment = await bb.sdk.environments.get({ environmentId });
        hostId = environment.hostId;
      } catch {
        hostId = null;
      }
      environmentHosts.set(environmentId, hostId);
    }
    markDirty(hostId);
  };

  bb.rpc.register(providerUsageRpcContract, {
    getUsage: readUsage,
  });
  bb.events.on("thread.idle", ({ thread }) =>
    markDirtyForThread(thread.environmentId),
  );
  bb.events.on("thread.failed", ({ thread }) =>
    markDirtyForThread(thread.environmentId),
  );
}
