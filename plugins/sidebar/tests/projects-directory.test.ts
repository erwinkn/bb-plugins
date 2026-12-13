import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { registerProjectsDirectory } from "../lib/projects-directory";
import { EMPTY_DIRECTORY, projectsSnapshotSchema } from "../lib/projects-directory-schema";
import { READ_TIMEOUT_MS } from "../lib/read-timeout";

const snapshot = {
  version: 1,
  projects: [{ id: "p", name: "Equisafe", repoIds: ["a", "b"] }],
};
const signal = { channel: "projects-changed", payload: {} };

function boot(list: () => Promise<unknown>) {
  const callRpc = vi.fn(async (args) => args.outputSchema.parse(await list()));
  const { bb, harness } = createFakePluginHost({ sdk: { plugins: { callRpc } } });
  registerProjectsDirectory(bb);
  return {
    callRpc,
    read: () => harness.callRpc("getProjectsDirectory", null),
    push: () => harness.callRpc("projectsChanged", {}),
    signals: harness.inspection.realtimeSignals,
    dispose: () => harness.lifecycle.dispose(),
  };
}
afterEach(() => vi.useRealTimers());

it("reads Drive once, answers immediately, and coalesces pushes during a read", async () => {
  vi.useFakeTimers();
  let resolve!: (value: unknown) => void;
  const list = vi.fn().mockImplementationOnce(() => new Promise((done) => { resolve = done; }))
    .mockResolvedValue(snapshot);
  const h = boot(list);
  try {
    expect(h.callRpc).toHaveBeenCalledWith({
      pluginId: "drive", method: "listProjects", input: {}, outputSchema: projectsSnapshotSchema,
    });
    expect(await h.read()).toEqual(EMPTY_DIRECTORY);
    expect(await h.push()).toEqual({ ok: true });
    await h.push();
    expect(list).toHaveBeenCalledTimes(1);
    resolve(snapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(2);
    expect(await h.read()).toEqual({ ...EMPTY_DIRECTORY, available: true, projects: snapshot.projects });
    expect(h.signals).toEqual([signal]);

    const changed = { ...snapshot, threadProjects: { t: "p" }, threadAppearance: { t: { color: "red" } } };
    list.mockResolvedValue(changed);
    await h.push();
    await vi.advanceTimersByTimeAsync(0);
    expect(await h.read()).toMatchObject({ threadProjects: changed.threadProjects, threadAppearance: changed.threadAppearance });
    expect(h.signals).toEqual([signal, signal]);
    list.mockRejectedValue(new Error("Drive stopped"));
    await h.push();
    await vi.advanceTimersByTimeAsync(0);
    expect(await h.read()).toEqual(EMPTY_DIRECTORY);
    expect(h.signals).toEqual([signal, signal, signal]);
  } finally {
    await h.dispose();
  }
});

it("never polls an absent Drive, even on repeated client reads, and recovers on push", async () => {
  vi.useFakeTimers();
  const list = vi.fn().mockRejectedValueOnce(new Error("not installed"))
    .mockResolvedValueOnce({ version: 2 }).mockResolvedValue(snapshot);
  const h = boot(list);
  try {
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await h.read()).toEqual(EMPTY_DIRECTORY);
    }
    expect(list).toHaveBeenCalledTimes(1);
    await h.push();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.signals).toEqual([]);
    await h.push();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.signals).toEqual([signal]);
    expect(await h.read()).toMatchObject({ available: true });
  } finally {
    await h.dispose();
  }
});

it("bounds a stalled read and honors a queued change", async () => {
  vi.useFakeTimers();
  const h = boot(vi.fn().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(snapshot));
  try {
    await h.push();
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    expect(h.signals).toEqual([signal]);
    expect(await h.read()).toMatchObject({ available: true });
  } finally {
    await h.dispose();
  }
});
