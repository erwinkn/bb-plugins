import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { expect, it, vi } from "vitest";
import { registerUsageSource } from "../src/usage-source.js";
import { PROVIDER_ID } from "../src/contract.js";
import {
  usageFetchMethod,
  usageListMethod,
  usageResourceListSchema,
  usageMeasurementSchema,
} from "../src/usage-contract.js";

it("lists owned host resources without probing usage, then refreshes just the selected host", async () => {
  const machine = { id: "host-one", name: "Linux", status: "connected" };
  const providers = [
    {
      id: PROVIDER_ID,
      pluginId: "provider-antigravity",
      displayName: "Antigravity",
    },
  ];
  const usageLimits = vi.fn(async () => ({
    [PROVIDER_ID]: {
      status: "ok",
      accountEmail: null,
      planLabel: null,
      windows: [{ label: "Gemini 5h", usedPercent: 12, resetsAt: null }],
    },
  }));
  const register = vi.fn();
  registerUsageSource({
    rpc: { register },
    sdk: {
      hosts: { list: async () => [machine], get: async () => machine },
      providers: { list: async () => providers },
      system: { usageLimits },
    },
  } as unknown as BbPluginApi);
  const [, handlers, options] = register.mock.calls[0]!;
  expect(options.experimental_discoverable).toBe(true);
  expect(
    usageResourceListSchema.parse(await handlers[usageListMethod]({})),
  ).toMatchObject({
    resources: [
      {
        id: machine.id,
        providerId: PROVIDER_ID,
        scope: { hostId: machine.id },
      },
    ],
  });
  expect(usageLimits).not.toHaveBeenCalled();
  expect(
    usageMeasurementSchema.parse(
      await handlers[usageFetchMethod]({
        resourceId: machine.id,
        refresh: true,
      }),
    ),
  ).toMatchObject({
    observedAt: expect.any(Number),
    accountKey: null,
    usage: { status: "ok", windows: [{ label: "Gemini 5h", usedPercent: 12 }] },
  });
  expect(usageLimits).toHaveBeenCalledWith({
    hostId: machine.id,
    providerId: PROVIDER_ID,
    refresh: true,
  });
});
