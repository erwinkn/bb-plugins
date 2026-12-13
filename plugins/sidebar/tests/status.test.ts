import { describe, it, expect } from "vitest";
import { activityAt, compareThreads, STATUSES, statusOf, threadTitle } from "../lib/status";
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
  it("uses the requested display order", () =>
    expect(STATUSES).toEqual([
      "attention",
      "unread",
      "working",
      "draft",
      "done",
    ]));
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
  ] as const)("recognizes live %s even with an unread flag", (indicator) =>
    expect(statusOf(thread({ indicator, isUnread: true }), true)).toBe(
      "working",
    ),
  );
  it.each([
    "workflows",
    "backgroundAgents",
    "backgroundCommands",
    "planMode",
  ] as const)("uses live %s counts", (activity) =>
    expect(
      statusOf(thread({ activity: { ...thread().activity, [activity]: 1 } })),
    ).toBe("working"),
  );
  it("follows running -> unread -> read -> draft -> cleared", () => {
    const t = thread({ indicator: "runtime", isUnread: true });
    expect(statusOf(t)).toBe("working");
    t.indicator = "unread-success";
    expect(statusOf(t, true)).toBe("unread");
    t.indicator = "none";
    t.isUnread = false;
    expect(statusOf(t)).toBe("done");
    expect(statusOf(t, true)).toBe("draft");
    expect(statusOf(t, false)).toBe("done");
  });
  it("orders pins by addition, creation and binary ID regardless of BB keys or date sort", () => {
    const rows = [
      thread({ id: "unknown", isPinned: true, pinSortKey: "A", createdAt: 1 }),
      thread({ id: "a", isPinned: true, pinnedAt: 20, updatedAt: 700 }),
      thread({ id: "Z", isPinned: true, pinnedAt: 20, updatedAt: 100 }),
      thread({ id: "early-created", isPinned: true, pinnedAt: 20, createdAt: 5 }),
      thread({ id: "oldest-pin", isPinned: true, pinnedAt: 10, pinSortKey: "z" }),
    ];
    for (const direction of ["ascending", "descending"] as const) {
      for (const sortBy of ["created", "updated"] as const) {
        const sorted = [...rows].sort((a, b) => compareThreads(a, b, sortBy, direction));
        expect(sorted.map(t => t.id)).toEqual(["oldest-pin", "early-created", "Z", "a", "unknown"]);
      }
    }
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
    expect(
      [read, recent].sort((x, y) => compareThreads(x, y, "created")).map((t) => t.id),
    ).toEqual(["read", "recent"]);
    expect(
      [read, recent].sort((x, y) => compareThreads(x, y, "updated")).map((t) => t.id),
    ).toEqual(["recent", "read"]);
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
  it("keeps pins first while ascending order shows the oldest thread first", () => {
    const rows = [
      thread({ id: "recent", updatedAt: 500 }),
      thread({ id: "old", updatedAt: 100 }),
      thread({ id: "pin", isPinned: true, updatedAt: 300 }),
    ];
    expect(
      rows
        .sort((a, b) => compareThreads(a, b, "updated", "ascending"))
        .map((t) => t.id),
    ).toEqual(["pin", "old", "recent"]);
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
  it("loads old preferences without retaining the removed project filter", () => {
    const state = parseState(
      JSON.stringify({
        listing: { groupBy: "project" },
        projectId: "old-project",
        collapsed: ["status:done"],
        drafts: ["thread:1"],
      }),
    );
    expect(state.listing.sortBy).toBe("updated");
    expect(state.listing.groupBy).toBe("project");
    expect(state.collapsed).toEqual(["status:done"]);
    expect(state.drafts).toEqual(["thread:1"]);
    expect(state).not.toHaveProperty("projectId");
  });
  it("drops the Adventures picker's fields and the folded Other threads entry", () => {
    const state = parseState(
      JSON.stringify({
        selected: "p1",
        workerListing: { groupBy: "none" },
        collapsed: ["other-threads", "status:done"],
      }),
    );
    expect(state).not.toHaveProperty("selected");
    expect(state).not.toHaveProperty("workerListing");
    expect(state.collapsed).toEqual(["status:done"]);
  });
  it("ignores retired display settings without losing explicit preferences", () => {
    const listing = { groupBy: "none", sortBy: "created", sortDirection: "ascending" };
    const state = parseState(JSON.stringify({ displayVersion: 3, oldToggle: true, listing }));
    expect(state).toEqual({ ...parseState(null), listing });
  });
  it("drops leftover mode, grouping, order and space fields", () => {
    const state = parseState(
      JSON.stringify({
        mode: "old",
        groupBy: "project",
        sortBy: "created",
        sortDirection: "ascending",
        spaceId: "space-1",
        showArchives: true,
      }),
    );
    expect(state.listing).toEqual({
      groupBy: "project",
      sortBy: "updated",
      sortDirection: "descending",
    });
    expect(state.showArchives).toBe(true);
    for (const key of ["mode", "groupBy", "sortBy", "sortDirection", "spaceId"])
      expect(state).not.toHaveProperty(key);
  });
  it.each([null, "bad", 123])(
    "uses updated date for an invalid sort value: %s",
    (sortBy) => {
      expect(
        parseState(JSON.stringify({ listing: { sortBy } })).listing.sortBy,
      ).toBe("updated");
    },
  );
  it.each([null, "bad", "default"])(
    "uses newest first for an invalid sort direction: %s",
    (sortDirection) => {
      expect(
        parseState(JSON.stringify({ listing: { sortDirection } })).listing
          .sortDirection,
      ).toBe("descending");
    },
  );
  it.each([null, "bad", 123])(
    "uses project grouping for an invalid grouping: %s",
    (groupBy) => {
      expect(
        parseState(JSON.stringify({ listing: { groupBy } })).listing.groupBy,
      ).toBe("project");
    },
  );
  it("keeps an ascending sort direction", () =>
    expect(
      parseState(JSON.stringify({ listing: { sortDirection: "ascending" } }))
        .listing.sortDirection,
    ).toBe("ascending"));
  it.each([null, "{", "null", "42"])(
    "accepts missing or corrupt storage: %s",
    (raw) => expect(parseState(raw).listing.groupBy).toBe("project"),
  );
  it("validates fields and discards unknown statuses and draft keys", () => {
    expect(
      parseState(
        JSON.stringify({
          hidden: ["done", "bad", "done", null],
          drafts: ["thread:1", "secret", 2],
          collapsed: false,
          listing: { groupBy: "bad", sortBy: "created", sortDirection: 1 },
          workerListing: { groupBy: "none", sortBy: "bad" },
          adventures: { p1: true },
          selected: 7,
        }),
      ),
    ).toEqual({
      listing: {
        groupBy: "project",
        sortBy: "created",
        sortDirection: "descending",
      },
      projectOrder: [],
      pinOrder: [],
      hidden: ["done"],
      showArchives: false,
      showSnoozed: true,
      drafts: ["thread:1"],
      collapsed: [],
      expandedArchives: [],
    });
  });
});
