import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { PROVIDER_ID } from "./contract.js";
import type { LocalHostResolver } from "./local-host.js";
import type { AntigravityPool } from "./pool.js";
import {
  usageSourceRpcContract,
  usageListMethod,
  usageFetchMethod,
  type UsageMeasurement,
} from "./usage-contract.js";

export function registerUsageSource(
  bb: BbPluginApi,
  pool: AntigravityPool,
  localHost: LocalHostResolver,
) {
  bb.rpc.register(
    usageSourceRpcContract,
    {
      async [usageListMethod]() {
        const host = await localHost.get();
        const accounts = pool.listStoredAccounts();
        const single = accounts.length === 1;
        const scope = host
          ? { kind: "host" as const, hostId: host.id, hostName: host.name }
          : { kind: "shared" as const };

        const resources = accounts.map((account) => ({
          id: account.id,
          providerId: PROVIDER_ID,
          accountKey: null,
          label: single
            ? "Antigravity"
            : `Antigravity · ${account.label || account.email || account.id}`,
          scope,
        }));

        return host ? { resources } : { label: "Antigravity", resources };
      },

      async [usageFetchMethod]({ resourceId, refresh }): Promise<UsageMeasurement> {
        if (!pool.getStoredAccount(resourceId)) {
          throw new Error("Usage resource no longer exists.");
        }
        const { account, observedAt, snapshot } = await pool.getAccountUsage(resourceId, {
          force: refresh,
        });
        const accountFields = {
          plan: null,
          planLabel: null,
          accountEmail: account.email,
        };

        if (snapshot.status === "ok") {
          return {
            accountKey: null,
            observedAt,
            usage: {
              ...accountFields,
              status: "ok",
              windows: snapshot.windows.map((w) => ({
                id: w.id,
                kind: w.kind,
                label: w.label,
                usedPercent: w.usedPercent,
                resetsAt: w.resetsAt,
                model: null,
                cost: null,
              })),
            },
          };
        }

        if (snapshot.status === "error") {
          return {
            accountKey: null,
            observedAt,
            usage: {
              ...accountFields,
              status: "error",
              message: snapshot.message,
            },
          };
        }

        return {
          accountKey: null,
          observedAt,
          usage: {
            ...accountFields,
            status: snapshot.status,
          },
        };
      },
    },
    {
      experimental_discoverable: true,
      experimental_description: "Antigravity pooled account usage limits on this host.",
    },
  );
}
