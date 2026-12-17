import { describe, it, expect } from "vitest";
import { activityAt, compareThreads, statusOf, threadTitle } from "../lib/status";
import { parseState } from "../lib/client-state";
import { thread } from "./fixtures";
import { relativeAge } from "../lib/time";

describe("relative update age", () => {
  it.each([
    [0, "now"],
    [60_000, "1m"],
    [3_600_000, "1h"],
    [86_400_000, "1d"],
    [366 * 86_400_000, "1y"],
    [-60_000, "now"],
  ] as const)("formats an age of %s milliseconds", (age, label) =>
    expect(relativeAge(0, age)).toBe(label),
  );
});

describe("status policy", () => {
  it("does not call recent idle threads working", () =>
    expect(statusOf(thread({ updatedAt: Date.now() }))).toBe("done"));
  it("puts pending input ahead of running, unread, and draft", () =>
    expect(
      statusOf(
        thread({
          hasPendingInteraction: true,
          indicator: "runtime",
          isUnread: true,
        }),
        true,
      ),
    ).toBe("attention"));
  it.each(["waiting-for-input", "unread-error"] as const)(
    "recognizes %s",
    (indicator) => expect(statusOf(thread({ indicator }))).toBe("attention"),
  );
  it.each([
    "runtime",
    "background-agent",
    "background-command",
    "workflow",
    "plan-mode",
    "working-draft",
  ] as const)("puts unread ahead of live %s and draft", (indicator) =>
    expect(statusOf(thread({ indicator, isUnread: true }), true)).toBe(
      "unread",
    ),
  );
  it.each([
    "runtime",
    "background-agent",
    "background-command",
    "workflow",
    "plan-mode",
    "working-draft",
  ] as const)("recognizes live %s ahead of draft when read", (indicator) =>
    expect(statusOf(thread({ indicator, isUnread: false }), true)).toBe(
      "working",
    ),
  );
  it.each([
    "workflows",
    "backgroundAgents",
    "backgroundCommands",
    "planMode",
  ] as const)("uses live %s counts when read and lets unread win over them", (activity) => {
    expect(
      statusOf(thread({ activity: { ...thread().activity, [activity]: 1 } })),
    ).toBe("working");
    expect(
      statusOf(
        thread({
          isUnread: true,
          activity: { ...thread().activity, [activity]: 1 },
        }),
      ),
    ).toBe("unread");
  });
  it("follows unread over running -> running when read -> unread -> read -> draft -> cleared", () => {
    const t = thread({ indicator: "runtime", isUnread: true });
    expect(statusOf(t)).toBe("unread");
    t.isUnread = false;
    expect(statusOf(t, true)).toBe("working");
    t.indicator = "unread-success";
    expect(statusOf(t, true)).toBe("unread");
    t.indicator = "none";
    expect(statusOf(t)).toBe("done");
    expect(statusOf(t, true)).toBe("draft");
    expect(statusOf(t, false)).toBe("done");
  });
  it("orders pins by addition, creation and binary ID regardless of BB keys or activity", () => {
    const rows = [
      thread({ id: "unknown", isPinned: true, pinSortKey: "A", createdAt: 1 }),
      thread({ id: "a", isPinned: true, pinnedAt: 20, updatedAt: 700 }),
      thread({ id: "Z", isPinned: true, pinnedAt: 20, updatedAt: 100 }),
      thread({ id: "early-created", isPinned: true, pinnedAt: 20, createdAt: 5 }),
      thread({ id: "oldest-pin", isPinned: true, pinnedAt: 10, pinSortKey: "z" }),
    ];
    expect(rows.sort(compareThreads).map(t => t.id)).toEqual(["oldest-pin", "early-created", "Z", "a", "unknown"]);
  });
  it("never uses activity to break a tie between undated pins", () => {
    const first = thread({ id: "A", isPinned: true });
    const last = thread({ id: "B", isPinned: true, status: "active", updatedAt: 900, latestAttentionAt: 800 });
    expect(compareThreads(first, last)).toBeLessThan(0);
    expect(compareThreads(first, first)).toBe(0);
  });
  it("sorts pins then updated date with a stable tie break", () => {
    const rows = [
      thread({ id: "b" }),
      thread({ id: "a" }),
      thread({ id: "recent", updatedAt: 500 }),
      thread({ id: "pin", isPinned: true }),
    ];
    expect(rows.sort(compareThreads).map((t) => t.id)).toEqual([
      "pin",
      "recent",
      "a",
      "b",
    ]);
  });
  it("sorts roots by their last activity, which reading leaves alone", () => {
    // Opening `read` marked it read: BB bumped its updatedAt, not its activity.
    const read = thread({
      id: "read",
      createdAt: 200,
      updatedAt: 900,
      latestAttentionAt: 200,
      lastReadAt: 900,
    });
    const recent = thread({ id: "recent", createdAt: 100, updatedAt: 300 });
    expect([read, recent].sort(compareThreads).map(t => t.id)).toEqual(["recent", "read"]);
    expect(activityAt(read)).toBe(200);
  });
  it("dates a child by updatedAt, since BB stamps attention on roots only", () => {
    const child = thread({
      parentThreadId: "parent",
      updatedAt: 700,
      latestAttentionAt: 100,
    });
    expect(activityAt(child)).toBe(700);
  });
  it("uses fallback titles", () =>
    expect(
      threadTitle(thread({ title: " ", titleFallback: "First prompt" })),
    ).toBe("First prompt"));
});

describe("client storage boundary", () => {
  it("keeps unique project and repository keys in order across corrupt or legacy data", () => {
    const projectOrder = ["repo:a", null, "project:a", "repo:a", "status:done", "project:", 42];
    expect(parseState(JSON.stringify({ projectOrder })).projectOrder).toEqual(["repo:a", "project:a"]);
    expect(parseState("{}").projectOrder).toEqual([]);
  });
  it("keeps unique nonempty pin IDs and defaults old snapshots to addition order", () => {
    const pinOrder = ["b", null, "", "a", "b", 42];
    expect(parseState(JSON.stringify({ pinOrder })).pinOrder).toEqual(["b", "a"]);
    expect(parseState("{}").pinOrder).toEqual([]);
  });
  it.each(["none", "status", "project", null, 123])(
    "discards legacy listing (%s), filters and obsolete groups while keeping current preferences",
    (groupBy) => {
      const current = {
        projectOrder: ["repo:a"], pinOrder: ["b"], showArchives: true, showSnoozed: false,
        drafts: ["new:a"], collapsed: ["project:a", "repo:b"], expandedArchives: ["archive"],
      };
      expect(parseState(JSON.stringify({
        ...current,
        projectId: "old-project", selected: "p1", spaceId: "space-1",
        workerListing: { groupBy: "status" },
        listing: { groupBy, sortBy: "created", sortDirection: "ascending" },
        hidden: ["done", "draft"], sortBy: "created", groupBy, sortDirection: "ascending",
        collapsed: [...current.collapsed, "pinned", "status:done", "other-threads"],
        drafts: ["new:a", "bad", 1],
      }))).toEqual(current);
    },
  );
  it.each([null, "{", "null", "42"])(
    "accepts missing or corrupt storage: %s",
    (raw) => expect(parseState(raw)).toEqual(parseState("{}")),
  );
});
