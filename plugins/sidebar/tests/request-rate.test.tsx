// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { parseState, updateState } from "../lib/client-state";
import { EMPTY_DIRECTORY } from "../lib/projects-directory-schema";
import { inboxItem, thread } from "./fixtures";

const app = await loadPluginApp(() => import("../app"));
const MINUTES = 10;
const rpc = {
  getProjectsDirectory: async () => ({
    ...EMPTY_DIRECTORY, available: true,
    projects: [{ id: "p1", name: "Build", repoIds: ["project-1"] }],
  }),
  getSnoozes: async () => ({ revision: 1, entries: [] }),
  getSnoozePresets: async () => ({ revision: 1, presets: [] }),
  listArchived: async () => [],
};
const threads = [
  thread({ id: "c", title: "Coordinator", isPinned: true }),
  thread({ id: "w1", title: "W1 Build", parentThreadId: "c", indicator: "runtime" }),
  thread({ id: "w2", title: "W2 Review", parentThreadId: "c" }),
  thread({ id: "plain", title: "Plain" }),
];
let visibility: DocumentVisibilityState = "visible";
const slots: ReturnType<typeof renderSlot>[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  updateState(() => parseState(null));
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

async function measure(during: (slot: ReturnType<typeof renderSlot>, minute: number) => Promise<void>, handlers = rpc) {
  const slot = renderSlot(
    app.threadLists[0],
    {
      activeThreadId: "plain",
      activeProjectId: "project-1",
      isCompactViewport: false,
      searchQuery: "",
      onNavigate: () => {},
    },
    {
      rpc: handlers,
      sidebarNavigation: { items: [inboxItem] },
      sidebarThreads: { threads, projects: [{ id: "project-1", name: "One", isPersonal: false, href: "/compose", settingsHref: "/settings" }] },
    },
  );
  slots.push(slot);
  // The mount's own reads settle first; the rate counts the steady state.
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(slot.getByRole("button", { name: "Inbox, 2 unanswered questions" })).toBeTruthy();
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
  it("idle with Drive available", async () => {
    const rate = await measure(() => advance(60_000));
    console.log("idle", JSON.stringify(rate));
    expect(rate.perMinute).toBe(0);
  });

  it("idle with saved project and pin orders", async () => {
    const handlers = {
      ...rpc,
      "uiPreferences.read": async () => ({
        "sidebar.collapsedSections": { revision: 0, value: [] },
        "sidebar.collapsedProjects": { revision: 0, value: [] },
        "sidebar.projectOrder": { revision: 1, value: ["project:p1"] },
        "sidebar.pinOrder": { revision: 2, value: ["c"] },
      }),
    };
    const rate = await measure(() => advance(60_000), handlers);
    expect(parseState(window.localStorage.getItem("bb-plugin-sidebar:v1")).pinOrder).toEqual(["c"]);
    expect(rate.perMinute).toBe(0);
  });

  it("idle without Drive", async () => {
    const rate = await measure(() => advance(60_000), {
      ...rpc, getProjectsDirectory: async () => EMPTY_DIRECTORY,
    });
    console.log("no Drive", JSON.stringify(rate));
    expect(rate.perMinute).toBe(0);
  });

  it("refreshes only the directory once per burst of changes", async () => {
    const rate = await measure(async (slot) => {
      for (let i = 0; i < 5; i++)
        await slot.behavior.emitRealtime("projects-changed", {});
      await advance(60_000);
    });
    expect(rate.byMethod).toEqual({ getProjectsDirectory: 1 });
  });

  it("switching grouping reuses the directory", async () => {
    const rate = await measure(async (_slot, minute) => {
      await act(async () => updateState((current) => ({
        ...current,
        listing: { ...current.listing, groupBy: minute % 2 ? "project" : "status" },
      })));
      await advance(60_000);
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
    expect(calls).toEqual({ getProjectsDirectory: 1, getSnoozes: 1, getSnoozePresets: 1 });
    await slots[0]!.behavior.emitRealtime("projects-changed", {});
    await slots[1]!.behavior.emitRealtime("projects-changed", {});
    await advance(1_000);
    expect(calls.getProjectsDirectory).toBe(2);
  });
});
