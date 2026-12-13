// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { parseState, updateState } from "../lib/client-state";
import { thread } from "./fixtures";

// How many RPCs an open sidebar sends per minute, by method: idle, while the
// Initiative thread ids change, and in a hidden tab. Printed for the record;
// the bounds keep later changes from quietly fetching more. Before TanStack
// Query (15 s polls, every signal re-reading the tree, the facts and the
// thread ids): idle 8.2, busy 32.1, hidden 0.2. With the Adventures picker
// (T190 removed it): idle 3 (tree, thread ids, worker facts), busy 14.

const app = await loadPluginApp(() => import("../app"));
const MINUTES = 10;
const rpc = {
  initiativeThreads: async () => ({ available: true, threadIds: ["c", "w1", "w2"], projects: [{
    id: "p1", name: "Build", coordinatorThreadId: "c", paused: false, inFlight: 1, opinions: 0,
    nodes: ["c", "w1", "w2"].map((threadId) => ({ threadId })),
  }], status: "ready" }),
  getSnoozes: async () => ({ revision: 1, entries: [] }),
  getSnoozePresets: async () => ({ revision: 1, presets: [] }),
  listArchived: async () => [],
};
const threads = [
  thread({ id: "c", title: "Coordinator" }),
  thread({ id: "w1", title: "W1 Build" }),
  thread({ id: "w2", title: "W2 Review" }),
  thread({ id: "plain", title: "Plain" }),
];
let visibility: DocumentVisibilityState = "visible";
const slots: ReturnType<typeof renderSlot>[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  updateState(() => ({ ...parseState(null), showInitiativeThreads: false }));
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});
afterEach(async () => {
  for (const slot of slots.splice(0)) slot.unmount();
  cleanup();
  vi.useRealTimers();
  delete (document as { visibilityState?: unknown }).visibilityState;
  updateState(() => parseState(null));
});

async function measure(during: (slot: ReturnType<typeof renderSlot>, minute: number) => Promise<void>) {
  const slot = renderSlot(
    app.threadLists[0],
    {
      activeThreadId: "plain",
      activeProjectId: "project-1",
      isCompactViewport: false,
      searchQuery: "",
      onNavigate: () => {},
    },
    { rpc, sidebarThreads: { threads, projects: [{ id: "project-1", name: "One", isPersonal: false, href: "/compose", settingsHref: "/settings" }] } },
  );
  slots.push(slot);
  // The mount's own reads settle first; the rate counts the steady state.
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  const start = slot.inspection.rpcCalls.length;
  for (let minute = 0; minute < MINUTES; minute++) await during(slot, minute);
  const perMethod: Record<string, number> = {};
  for (const call of slot.inspection.rpcCalls.slice(start))
    perMethod[call.method] = (perMethod[call.method] ?? 0) + 1;
  const total = slot.inspection.rpcCalls.length - start;
  return {
    perMinute: total / MINUTES,
    byMethod: Object.fromEntries(Object.entries(perMethod).map(([m, n]) => [m, n / MINUTES])),
  };
}
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("request rate of an open sidebar", () => {
  it("idle, visible with Initiative threads opted in", async () => {
    updateState((current) => ({ ...current, showInitiativeThreads: true }));
    const rate = await measure(() => advance(60_000));
    console.log("idle", JSON.stringify(rate));
    expect(rate.perMinute).toBe(0);
  });

  it("Initiative thread ids changing as often as the server walks (every 30 s)", async () => {
    const rate = await measure(async (slot) => {
      for (let s = 0; s < 60; s += 30) {
        await slot.behavior.emitRealtime("initiative-threads-changed", {});
        await advance(30_000);
      }
    });
    console.log("busy", JSON.stringify(rate));
    // At most one read per signal, no worker queries.
    expect(rate.perMinute).toBeLessThanOrEqual(2);
    expect(Object.keys(rate.byMethod)).toEqual(["initiativeThreads"]);
  });

  it("an Initiative's own changes cost the sidebar nothing", async () => {
    const rate = await measure(async (slot) => {
      for (let s = 0; s < 60; s += 5) {
        await slot.behavior.emitRealtime("initiatives-changed", { projectId: "p1" });
        await advance(5_000);
      }
    });
    expect(rate.perMinute).toBe(0);
  });

  it("the default filtered list has no steady-state polls", async () => {
    updateState(() => parseState(null));
    const rate = await measure(() => advance(60_000));
    console.log("default", JSON.stringify(rate));
    expect(rate.perMinute).toBe(0);
  });

  it("toggling visibility reuses the Projects snapshot", async () => {
    updateState((current) => ({ ...current, showInitiativeThreads: true }));
    const rate = await measure(async (_slot, minute) => {
      if (minute === 0) await act(async () => updateState((current) => ({ ...current, showInitiativeThreads: false })));
      await advance(minute === 0 ? 1_000 : 0);
    });
    expect(rate.perMinute).toBe(0);
  });

  it("hidden tab", async () => {
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    const rate = await measure(() => advance(60_000));
    console.log("hidden", JSON.stringify(rate));
    expect(rate.perMinute).toBe(0);
  });

  it("two mounted lists share one read of each query", async () => {
    const calls: Record<string, number> = {};
    const counted = Object.fromEntries(
      Object.entries(rpc).map(([method, handler]) => [
        method,
        (input: unknown) => {
          calls[method] = (calls[method] ?? 0) + 1;
          return (handler as (input: unknown) => unknown)(input);
        },
      ]),
    );
    const props = {
      activeThreadId: "plain",
      activeProjectId: "project-1",
      isCompactViewport: false,
      searchQuery: "",
      onNavigate: () => {},
    };
    const options = {
      rpc: counted,
      sidebarThreads: { threads, projects: [{ id: "project-1", name: "One", isPersonal: false, href: "/compose", settingsHref: "/settings" }] },
    };
    slots.push(renderSlot(app.threadLists[0], props, options));
    slots.push(renderSlot(app.threadLists[0], { ...props, isCompactViewport: true }, options));
    await advance(2_000);
    expect(calls).toEqual({ initiativeThreads: 1, getSnoozes: 1, getSnoozePresets: 1 });
    await slots[0]!.behavior.emitRealtime("initiative-threads-changed", {});
    await slots[1]!.behavior.emitRealtime("initiative-threads-changed", {});
    await advance(1_000);
    expect(calls.initiativeThreads).toBe(2);
  });
});
