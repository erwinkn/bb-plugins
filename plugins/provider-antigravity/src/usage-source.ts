import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { PROVIDER_ID } from "./contract.js";
import {
  usageSourceRpcContract,
  usageListMethod,
  usageFetchMethod,
  type UsageMeasurement,
} from "./usage-contract.js";

export function registerUsageSource(bb: BbPluginApi) {
  const observed = new Map<string, number>();
  const providerOn = async (hostId: string) => {
    const providers = await bb.sdk.providers.list({
      hostId,
      capability: "usage",
    });
    return providers.find(
      (p) => p.id === PROVIDER_ID && p.pluginId === "provider-antigravity",
    );
  };

  bb.rpc.register(
    usageSourceRpcContract,
    {
      async [usageListMethod]() {
        const hosts = await bb.sdk.hosts.list();
        const resources = (
          await Promise.all(
            hosts.map(async (host) => {
              const provider = await providerOn(host.id);
              return provider
                ? [
                    {
                      id: host.id,
                      providerId: PROVIDER_ID,
                      accountKey: null,
                      label: provider.displayName,
                      scope: {
                        kind: "host" as const,
                        hostId: host.id,
                        hostName: host.name,
                      },
                    },
                  ]
                : [];
            }),
          )
        ).flat();
        const current = new Set(resources.map((resource) => resource.id));
        for (const id of observed.keys())
          if (!current.has(id)) observed.delete(id);
        return { resources };
      },
      async [usageFetchMethod]({
        resourceId: hostId,
        refresh,
      }): Promise<UsageMeasurement> {
        const host = await bb.sdk.hosts.get({ hostId });
        const account = { plan: null, planLabel: null, accountEmail: null };
        const previous = {
          accountKey: null,
          observedAt: observed.get(hostId) ?? null,
        };
        if (host.status === "disconnected") {
          return {
            ...previous,
            usage: {
              ...account,
              status: "error",
              message: "Machine is disconnected.",
            },
          };
        }
        if (!(await providerOn(hostId))) {
          throw new Error("Usage resource no longer exists.");
        }
        try {
          const result = await bb.sdk.system.usageLimits({
            hostId,
            providerId: PROVIDER_ID,
            refresh,
          });
          const usage = result[PROVIDER_ID];
          if (!usage)
            throw new Error("Provider returned no usage information.");
          if (usage.status !== "ok")
            return { ...previous, usage: { ...account, ...usage } };
          const observedAt = Date.now();
          observed.set(hostId, observedAt);
          return {
            accountKey: null,
            observedAt,
            usage: {
              ...account,
              ...usage,
              windows: usage.windows.map((w, index) => ({
                ...w,
                id: String(index) + ":" + w.label,
                kind: w.label.endsWith(" 5h")
                  ? "five-hour"
                  : w.label.endsWith(" 7d")
                    ? "weekly"
                    : "custom",
                model: null,
                cost: w.cost ?? null,
              })),
            },
          };
        } catch {
          return {
            ...previous,
            usage: {
              ...account,
              status: "error",
              message: "Usage could not be collected from this machine.",
            },
          };
        }
      },
    },
    {
      experimental_discoverable: true,
      experimental_description: "Antigravity CLI usage limits on each machine.",
    },
  );
}
