import type { BbPluginApi } from "@get-bb/plugin-sdk";

export interface LocalHostInfo {
  id: string;
  name: string;
}

interface HostCandidate {
  id: string;
  name: string;
  type?: string;
  machineProviderId?: string | null;
  route?: unknown | null;
}

const CACHE_TTL_MS = 60_000;
const NULL_CACHE_TTL_MS = 2_000;
const RESOLVE_TIMEOUT_MS = 1_500;

export function isLocalHostEntry(host: HostCandidate): boolean {
  // Reject any host with a non-null route (e.g. bb connect relay), a machine
  // provider (e.g. "manual" enrolled machines), or a non-persistent type.
  if ("route" in host && host.route !== undefined && host.route !== null) {
    return false;
  }
  if (
    "machineProviderId" in host &&
    host.machineProviderId !== undefined &&
    host.machineProviderId !== null
  ) {
    return false;
  }
  if ("type" in host && host.type !== undefined && host.type !== "persistent") {
    return false;
  }
  return host.route === null || host.machineProviderId === null;
}

export class LocalHostResolver {
  private cached: { value: LocalHostInfo | null; fetchedAt: number } | null = null;
  private inFlight: Promise<LocalHostInfo | null> | null = null;

  constructor(
    private readonly listHosts: () => Promise<readonly HostCandidate[]>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  static fromPlugin(bb: BbPluginApi, now: () => number = () => Date.now()): LocalHostResolver {
    return new LocalHostResolver(
      () => bb.sdk.hosts.list() as Promise<readonly HostCandidate[]>,
      now,
    );
  }

  private cacheTtlFor(entry: { value: LocalHostInfo | null }): number {
    return entry.value === null ? NULL_CACHE_TTL_MS : CACHE_TTL_MS;
  }

  /** Returns the cached local host immediately if present, triggering a background refresh when stale. */
  async get(options?: { force?: boolean }): Promise<LocalHostInfo | null> {
    const force = options?.force === true;
    const current = this.cached;
    if (!force && current) {
      const age = this.now() - current.fetchedAt;
      if (current.value === null && age >= NULL_CACHE_TTL_MS) {
        return this.refresh();
      }
      if (age >= this.cacheTtlFor(current) && !this.inFlight) {
        void this.refresh();
      }
      return current.value;
    }
    return this.refresh();
  }

  /** Fast check for contributeEnv / contributeEnvHealth; never blocks longer than RESOLVE_TIMEOUT_MS. */
  async isLocalHostId(hostId: string): Promise<boolean> {
    const current = this.cached;
    if (current) {
      const age = this.now() - current.fetchedAt;
      if (current.value === null && age >= NULL_CACHE_TTL_MS) {
        const resolved = await this.getWithTimeout(RESOLVE_TIMEOUT_MS);
        return resolved?.id === hostId;
      }
      if (age >= this.cacheTtlFor(current) && !this.inFlight) {
        void this.refresh();
      }
      return current.value?.id === hostId;
    }
    const resolved = await this.getWithTimeout(RESOLVE_TIMEOUT_MS);
    return resolved?.id === hostId;
  }

  private async getWithTimeout(timeoutMs: number): Promise<LocalHostInfo | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.refresh(),
        new Promise<LocalHostInfo | null>((resolve) => {
          timer = setTimeout(() => resolve(this.cached?.value ?? null), timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private refresh(): Promise<LocalHostInfo | null> {
    if (this.inFlight) return this.inFlight;
    const run = (async () => {
      try {
        const hosts = await this.listHosts();
        const local = hosts.find(isLocalHostEntry);
        const value = local ? { id: local.id, name: local.name } : null;
        this.cached = { value, fetchedAt: this.now() };
        return value;
      } catch {
        return this.cached?.value ?? null;
      }
    })();
    this.inFlight = run;
    void run.finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    return run;
  }
}
