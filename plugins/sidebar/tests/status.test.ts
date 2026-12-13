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
  it("reads a legacy stored initiativesListing as the listing", () => {
    expect(
      parseState(
        JSON.stringify({
          initiativesListing: {
            groupBy: "status",
            sortBy: "created",
            sortDirection: "ascending",
          },
        }),
      ).listing,
    ).toEqual({
      groupBy: "status",
      sortBy: "created",
      sortDirection: "ascending",
    });
  });
  it("prefers listing over a legacy initiativesListing", () => {
    expect(
      parseState(
        JSON.stringify({
          listing: { groupBy: "project" },
          initiativesListing: { groupBy: "status" },
        }),
      ).listing.groupBy,
    ).toBe("project");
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
  it("migrates the old implicit opt-in and respects subsequent choices", () => {
    expect(parseState(JSON.stringify({ displayVersion: 2, showInitiativeThreads: true })).showInitiativeThreads).toBe(false);
    expect(parseState(JSON.stringify({ displayVersion: 3, showInitiativeThreads: true })).showInitiativeThreads).toBe(true);
    expect(parseState(null).showInitiativeThreads).toBe(false);
    expect(parseState(JSON.stringify({ showInitiativeThreads: false, drafts: ["new:one"] })).showInitiativeThreads).toBe(false);
    expect(parseState(JSON.stringify({ displayVersion: 2, showInitiativeThreads: false })).showInitiativeThreads).toBe(false);
    expect(parseState(JSON.stringify({ displayVersion: 2, showInitiativeThreads: "false" })).showInitiativeThreads).toBe(false);
    expect(parseState(JSON.stringify({ listing: { groupBy: "none" } })).listing.groupBy).toBe("none");
  });
  it("restores projects for the old default pair without losing archives, ordering or a custom grouping", () => {
    const old = { showInitiativeThreads: false, showArchives: true, listing: { groupBy: "none", sortBy: "created" } };
    expect(parseState(JSON.stringify(old))).toMatchObject({
      showInitiativeThreads: false, showArchives: true, listing: { groupBy: "project", sortBy: "created" },
    });
    expect(parseState(JSON.stringify({ ...old, listing: { groupBy: "status" } })).listing.groupBy).toBe("status");
    expect(parseState(JSON.stringify({ ...old, displayVersion: 2 }))).toMatchObject(old);
  });
  it("drops leftover mode, grouping, order and space fields", () => {
    const state = parseState(
      JSON.stringify({
        mode: "initiatives",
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
      hidden: ["done"],
      showInitiativeThreads: false,
      showArchives: false,
      showSnoozed: true,
      drafts: ["thread:1"],
      collapsed: [],
      expandedArchives: [],
    });
  });
});
