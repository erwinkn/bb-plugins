import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";

const entry = <T>(value: T, revision = 1) => ({ revision, value });
const hostPreferences = {
  "sidebar.organizationMode": entry("project"),
  "sidebar.chronologicalSort": entry("alpha"),
  "sidebar.sortDirection": entry("default"),
  "sidebar.sectionOrder": entry(["pinned", "projects", "threads"]),
  "sidebar.collapsedSections": entry(["threads"]),
  "sidebar.collapsedProjects": entry(["project-2"]),
  "sidebar.collapsedThreads": entry(["thread-9"]),
  "sidebar.threadListProvider": entry("sidebar/sidebar"),
};

function host(preferences: Record<string, unknown> = hostPreferences) {
  return createFakePluginHost({
    sdk: { system: { uiPreferences: { list: async () => ({ preferences }) } } },
  });
}

describe("synced UI preferences API", () => {
  it("imports collapse preferences without adopting BB section order", async () => {
    const h = host();
    plugin(h.bb);
    try {
      await expect(
        h.harness.behavior.callRpc("uiPreferences.read", null),
      ).resolves.toEqual({
        "sidebar.projectOrder": entry([], 0),
        "sidebar.pinOrder": entry([], 0),
        "sidebar.collapsedSections": entry(["threads"]),
        "sidebar.collapsedProjects": entry(["project-2"]),
      });
    } finally {
      await h.harness.lifecycle.dispose();
    }
  });

  it("upgrades old plugin KV and saves project keys separately from BB section order", async () => {
    const h = host();
    await h.bb.storage.kv.set("ui-preferences", {
      "sidebar.collapsedProjects": entry(["dev"], 7),
      "sidebar.collapsedSections": entry(["threads"], 3),
    });
    plugin(h.bb);
    try {
      const key = "sidebar.projectOrder";
      const value = ["project:p", "repo:p"];
      const stored = await h.harness.callRpc("uiPreferences.write", { key, value, expectedRevision: 0 });
      expect(stored).toEqual({ key, value, revision: 1 });
      expect(await h.harness.callRpc("uiPreferences.read", null)).toEqual({
        [key]: entry(value),
        "sidebar.pinOrder": entry([], 0),
        "sidebar.collapsedProjects": entry(["dev"], 7),
        "sidebar.collapsedSections": entry(["threads"], 3),
      });
      expect(h.harness.inspection.realtimeSignals).toEqual([
        { channel: "ui-preferences-changed", payload: stored },
      ]);
      for (const invalid of [["repo:p", "repo:p"], ["archive"], ["project:"]])
        await expect(h.harness.callRpc("uiPreferences.write", {
          key, value: invalid, expectedRevision: 1,
        })).rejects.toThrow();
    } finally {
      await h.harness.dispose();
    }
  });

  it("adds revisioned pin order to existing project preferences and restores it on reload", async () => {
    let h = host();
    const projectOrder = entry(["repo:p"], 7);
    await h.bb.storage.kv.set("ui-preferences", {
      "sidebar.projectOrder": projectOrder,
      "sidebar.collapsedProjects": entry([]),
      "sidebar.collapsedSections": entry([]),
    });
    plugin(h.bb);
    try {
      const key = "sidebar.pinOrder";
      const value = ["c", "a", "b"];
      const stored = await h.harness.callRpc("uiPreferences.write", { key, value, expectedRevision: 0 });
      expect(stored).toEqual({ key, value, revision: 1 });
      expect(h.harness.inspection.realtimeSignals).toEqual([
        { channel: "ui-preferences-changed", payload: stored },
      ]);
      h = await h.harness.lifecycle.reload(plugin);
      expect(await h.harness.callRpc("uiPreferences.read", null)).toMatchObject({
        [key]: entry(value), "sidebar.projectOrder": projectOrder,
      });
      for (const invalid of [["a", "a"], [""], [42]])
        await expect(h.harness.callRpc("uiPreferences.write", {
          key, value: invalid, expectedRevision: 1,
        })).rejects.toThrow();
    } finally {
      await h.harness.dispose();
    }
  });

  it("seeds missing keys at revision zero and accepts one writer per revision", async () => {
    const h = host({});
    plugin(h.bb);
    try {
      expect(await h.harness.callRpc("uiPreferences.read", null)).toEqual({
        "sidebar.projectOrder": entry([], 0),
        "sidebar.pinOrder": entry([], 0),
        "sidebar.collapsedSections": entry([], 0),
        "sidebar.collapsedProjects": entry([], 0),
      });
      const write = (value: string[]) => h.harness.callRpc("uiPreferences.write", {
        key: "sidebar.collapsedProjects", expectedRevision: 0, value,
      });
      const attempts = await Promise.allSettled([write(["p1"]), write(["p2"])]);
      expect(attempts.map(a => a.status)).toEqual(["fulfilled", "rejected"]);
      expect(h.harness.inspection.realtimeSignals).toHaveLength(1);
    } finally {
      await h.harness.dispose();
    }
  });

  it("starts empty when the legacy preference route is unavailable", async () => {
    const h = createFakePluginHost({
      sdk: { system: { uiPreferences: { list: async () => {
        throw Object.assign(new Error("Missing route"), { status: 404 });
      } } } },
    });
    plugin(h.bb);
    try {
      expect(await h.harness.callRpc("uiPreferences.read", null)).toEqual({
        "sidebar.projectOrder": entry([], 0),
        "sidebar.pinOrder": entry([], 0),
        "sidebar.collapsedSections": entry([], 0),
        "sidebar.collapsedProjects": entry([], 0),
      });
    } finally {
      await h.harness.dispose();
    }
  });

  it("writes with the caller's revision and publishes the stored entry", async () => {
    const h = host();
    plugin(h.bb);
    try {
      const written = await h.harness.behavior.callRpc("uiPreferences.write", {
        key: "sidebar.collapsedProjects",
        value: ["project-2", "project-1"],
        expectedRevision: 1,
      });
      expect(written).toEqual({
        key: "sidebar.collapsedProjects",
        revision: 2,
        value: ["project-2", "project-1"],
      });
      expect(
        h.harness.inspection.sdk.callsTo("system.uiPreferences.set"),
      ).toEqual([]);
      expect(await h.harness.callRpc("uiPreferences.read", null)).toMatchObject({
        "sidebar.collapsedProjects": entry(["project-2", "project-1"], 2),
      });
      expect(h.harness.sdk.callsTo("system.uiPreferences.list")).toHaveLength(1);
      expect(h.harness.inspection.realtimeSignals).toEqual([
        { channel: "ui-preferences-changed", payload: written },
      ]);
    } finally {
      await h.harness.lifecycle.dispose();
    }
  });

  it("rejects keys and values the plugin does not represent", async () => {
    const h = host();
    plugin(h.bb);
    try {
      await expect(
        h.harness.behavior.callRpc("uiPreferences.write", {
          key: "sidebar.collapsedThreads",
          value: [],
          expectedRevision: 1,
        }),
      ).rejects.toThrow();
      await expect(
        h.harness.behavior.callRpc("uiPreferences.write", {
          key: "sidebar.organizationMode",
          value: "status",
          expectedRevision: 1,
        }),
      ).rejects.toThrow();
      await expect(
        h.harness.behavior.callRpc("uiPreferences.write", {
          key: "sidebar.sortDirection",
          value: "ascending",
          expectedRevision: 1,
        }),
      ).rejects.toThrow();
      expect(
        h.harness.inspection.sdk.callsTo("system.uiPreferences.set"),
      ).toEqual([]);
    } finally {
      await h.harness.lifecycle.dispose();
    }
  });

  it("surfaces a stale revision to the caller without publishing", async () => {
    const h = host();
    plugin(h.bb);
    try {
      await expect(
        h.harness.behavior.callRpc("uiPreferences.write", {
          key: "sidebar.collapsedSections",
          value: ["pinned"],
          expectedRevision: 0,
        }),
      ).rejects.toThrow("Revision conflict");
      expect(h.harness.inspection.realtimeSignals).toEqual([]);
    } finally {
      await h.harness.lifecycle.dispose();
    }
  });
});
