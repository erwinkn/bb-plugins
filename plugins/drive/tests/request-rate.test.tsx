// @vitest-environment jsdom
import "./editor-dom";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetQueryClient } from "../lib/query";
import { files, scopes, threadEntries, threadTab, handlers } from "./fixtures";

// How many RPCs an open Drive tab sends per minute, by method: idle, while agents write to the
// drive it shows, while agents write to another drive, and in a hidden tab. Printed for the
// record; the bounds keep later changes from quietly reading more.

const app = await loadPluginApp(() => import("../app"));
const MINUTES = 10;
const rpc = {
  resolveScopes: () => scopes,
  list: ({ scope }: { scope: string }) => ({
    rootPath: scope === "thread" ? scopes.threadPath : scopes.projectPath,
    entries: scope === "thread" ? threadEntries : [],
    truncated: false,
  }),
  read: ({ path }: { path: string }) => files[path],
};
let visibility: DocumentVisibilityState = "visible";
const slots: ReturnType<typeof renderSlot>[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});
afterEach(() => {
  for (const slot of slots.splice(0)) slot.unmount();
  cleanup();
  resetQueryClient();
  vi.useRealTimers();
  delete (document as { visibilityState?: unknown }).visibilityState;
});

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

async function measure(during: (slot: ReturnType<typeof renderSlot>) => Promise<void>) {
  const slot = renderSlot(threadTab(app.tabs), { threadId: "thr_child", environment: null }, { rpc: handlers(rpc) });
  slots.push(slot);
  await advance(1_000);
  // A file open, as it usually is.
  fireEvent.click(slot.getByRole("treeitem", { name: /^app\.ts/ }));
  await advance(1_000);
  const start = slot.inspection.rpcCalls.length;
  for (let minute = 0; minute < MINUTES; minute++) await during(slot);
  const byMethod: Record<string, number> = {};
  for (const call of slot.inspection.rpcCalls.slice(start)) byMethod[call.method] = (byMethod[call.method] ?? 0) + 1;
  return Object.fromEntries(Object.entries(byMethod).map(([m, n]) => [m, n / MINUTES]));
}

describe("request rate of an open Drive tab", () => {
  it("idle, visible: one safety read of each drive's list a minute, nothing else", async () => {
    const rate = await measure(() => advance(60_000));
    console.log("idle", JSON.stringify(rate));
    expect(rate).toEqual({ list: 2 });
  });

  it("agents writing to the shown drive every 5 s: one list and one file read per signal", async () => {
    const rate = await measure(async (slot) => {
      for (let s = 0; s < 60; s += 5) {
        await slot.behavior.emitRealtime("drive-changed", { scope: "thread", scopeId: "thr_root" });
        await advance(5_000);
      }
    });
    console.log("busy", JSON.stringify(rate));
    expect(rate.list).toBeLessThanOrEqual(13);
    expect(rate.read).toBeLessThanOrEqual(12);
    expect(rate.resolveScopes).toBeUndefined();
  });

  it("a burst of signals reads once", async () => {
    const rate = await measure(async (slot) => {
      for (let i = 0; i < 20; i++)
        await slot.behavior.emitRealtime("drive-changed", { scope: "thread", scopeId: "thr_root" });
      await advance(60_000);
    });
    console.log("burst", JSON.stringify(rate));
    expect(rate.read).toBe(1);
    expect(rate.list).toBeLessThanOrEqual(3);
  });

  it("agents writing to another family's drive: no extra reads", async () => {
    const rate = await measure(async (slot) => {
      for (let s = 0; s < 60; s += 5) {
        await slot.behavior.emitRealtime("drive-changed", { scope: "thread", scopeId: "thr_elsewhere" });
        await advance(5_000);
      }
    });
    console.log("elsewhere", JSON.stringify(rate));
    expect(rate).toEqual({ list: 2 });
  });

  it("coalesces a burst of registry changes into one scope read without refetching unchanged files", async () => {
    const rate = await measure(async (slot) => {
      for (let i = 0; i < 20; i++)
        await slot.behavior.emitRealtime("drive-projects-changed", { at: Date.now() });
      await advance(60_000);
    });
    expect(rate).toEqual({ list: 2, resolveScopes: 1 });
  });

  it("hidden tab: nothing", async () => {
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    const rate = await measure(() => advance(60_000));
    console.log("hidden", JSON.stringify(rate));
    expect(rate).toEqual({});
  });
});
