import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { Plan } from "../contract";
import plugin from "../server";

// Use the production server and its tools, including the real coalescing timer.
beforeEach(() => vi.resetModules());
afterEach(() => vi.useRealTimers());
it("correlates failed outbox deliveries with annotation IDs without changing deliveryStatus", async () => {
  vi.useFakeTimers();
  const { bb, harness } = createFakePluginHost({ pluginId: "plans", sdk: {
    threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_1" }), send: async () => { throw new Error("Offline"); } },
    projects: { get: async () => ({ id: "proj_1", name: "Demo" }) },
  } });
  plugin(bb);
  try {
    const plan = await harness.behavior.callRpc("create", { title: "Plan", markdown: "First step.", threadId: "thr_1" }) as Plan;
    const annotated = await harness.behavior.callRpc("addAnnotation", { id: plan.id, quote: "First step.", body: "Why?", kind: "ask" }) as Plan;
    await vi.advanceTimersByTimeAsync(1_600);
    const items = await harness.behavior.callRpc("deliveryStatus", { id: plan.id }) as Array<{ id: string }>;
    expect(items).toHaveLength(1);
    expect(await harness.behavior.callRpc("annotationDeliveryStatus", { id: plan.id })).toEqual([
      expect.objectContaining({ id: items[0]!.id, annotationId: annotated.comments[0]!.id, state: "failed", attempts: 1 }),
    ]);
  } finally { await harness.lifecycle.dispose(); }
});
