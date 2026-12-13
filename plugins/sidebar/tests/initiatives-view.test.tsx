// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginThreadListProps } from "@get-bb/plugin-sdk/app";
import { parseState, updateState } from "../lib/client-state";
import { thread } from "./fixtures";
import { resetQueryClient } from "../lib/query";

const app = await loadPluginApp(() => import("../app"));
const NOW = Date.now();
const minutes = (n: number) => NOW - n * 60_000;
const projects = [
  { id: "project-1", name: "Alpha", isPersonal: false, href: "/compose", settingsHref: "/settings" },
  { id: "project-2", name: "Beta", isPersonal: false, href: "/compose", settingsHref: "/settings" },
  { id: "personal", name: "No project", isPersonal: true, href: "/compose", settingsHref: "/settings" },
];
const threads = [
  thread({ id: "c", title: "Coordinator", updatedAt: minutes(5) }),
  thread({ id: "w", title: "Worker", updatedAt: minutes(90) }),
  thread({ id: "a-old", title: "A old", updatedAt: minutes(300), createdAt: minutes(400) }),
  thread({ id: "b-new", title: "B new", projectId: "project-2", updatedAt: minutes(10), createdAt: minutes(500) }),
  thread({ id: "a-mid", title: "A mid", updatedAt: minutes(60), createdAt: minutes(50) }),
];
const baseRpc = {
  initiativeThreads: async () => ({ available: true, threadIds: ["c", "w"], status: "ready" }),
  listArchived: async () => [],
};
const slots: ReturnType<typeof renderSlot>[] = [];
function mount(
  rpc: Record<string, (input: never) => unknown> = {},
  props: Record<string, unknown> = {},
  threadList = threads,
  sidebarStatus?: "error",
) {
  const slot = renderSlot(
    app.threadLists[0],
    {
      activeThreadId: null,
      activeProjectId: "project-1",
      isCompactViewport: false,
      searchQuery: "",
      onNavigate: vi.fn(),
      Original: () => null,
      ...props,
    } as PluginThreadListProps,
    {
      rpc: { ...baseRpc, ...rpc },
      sidebarThreads: sidebarStatus ? { status: sidebarStatus } : { threads: threadList, projects },
    },
  );
  slots.push(slot);
  return slot;
}
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const listed = (slot: ReturnType<typeof renderSlot>) =>
  Array.from(
    slot.container.querySelectorAll("[data-activity-thread-groups] [data-sidebar-thread-id]"),
    (row) => row.getAttribute("data-sidebar-thread-id"),
  );
const stored = () => parseState(window.localStorage.getItem("bb-plugin-sidebar:v1"));
const sectionTitles = (slot: ReturnType<typeof renderSlot>) =>
  Array.from(slot.container.querySelectorAll("[data-section-header]"), (el) =>
    el.getAttribute("data-section-header"),
  );
async function openListMenu(slot: ReturnType<typeof renderSlot>) {
  fireEvent.keyDown(slot.getByRole("button", { name: "Thread list options" }), { key: "Enter" });
  await settle();
  return slot.getByRole("menu");
}
async function choose(slot: ReturnType<typeof renderSlot>, submenu: RegExp, item: string) {
  const menu = await openListMenu(slot);
  fireEvent.keyDown(within(menu).getByRole("menuitem", { name: submenu }), { key: "ArrowRight" });
  await settle();
  fireEvent.click(slot.getByRole("menuitemradio", { name: item }));
  await settle();
}

beforeEach(() => {
  window.localStorage.clear();
  resetQueryClient();
  // Keep the ungrouped, filtered mode covered alongside the new defaults.
  updateState(() => ({
    ...parseState(null), showInitiativeThreads: false,
    listing: { ...parseState(null).listing, groupBy: "none" },
  }));
});
afterEach(async () => {
  for (const slot of slots.splice(0)) slot.unmount();
  cleanup();
  updateState(() => parseState(null));
  await settle();
});

describe("sidebar layout", () => {
  it("keeps pins, hides workers and links to each Initiative and the overflow panel", async () => {
    updateState(() => parseState(null));
    const initiative = {
      id: "p1", name: "Billing revamp", appearance: { color: "violet" },
      coordinatorThreadId: "c", paused: false, inFlight: 1, opinions: 0,
      nodes: [{ threadId: "c" }, { threadId: "w" }],
    };
    const initiativeThreads = vi.fn(async () => ({
      ...await baseRpc.initiativeThreads(),
      projects: [initiative, {
        ...initiative, id: "p2", name: "Docs search", coordinatorThreadId: null,
        nodes: [], inFlight: 0, needsYou: 1,
      }],
    }));
    const slot = renderSlot(app.threadLists[0], {
      activeThreadId: null, activeProjectId: "project-1", isCompactViewport: false, searchQuery: "", onNavigate: vi.fn(),
    }, {
      rpc: { ...baseRpc, initiativeThreads },
      sidebarNavigation: { items: [{
        id: "initiatives/initiatives", pluginId: "initiatives", label: "Initiatives", isVisible: false,
        action: { kind: "open-plugin-panel", pluginId: "initiatives", panelId: "initiatives" },
        icon: { kind: "plugin", pluginId: "initiatives", icon: "Target" },
        shortcut: null, badge: null, isLoading: false, isDisabled: false,
      }] },
      sidebarThreads: { projects, threads: [
        thread({ id: "c", title: "Coordinator", isPinned: true, updatedAt: minutes(70) }),
        thread({ id: "w", title: "Worker", parentThreadId: "c", updatedAt: minutes(17) }),
        thread({ id: "plain", title: "Plain" }),
      ] },
    });
    slots.push(slot);
    await waitFor(() => expect(listed(slot)).toEqual(["c", "plain"]));
    expect(sectionTitles(slot)).toEqual(["Projects", "Repositories"]);
    const top = within(slot.getByRole("region", { name: "Projects" }));
    expect(top.getByText("Coordinator")).toBeTruthy();
    expect(top.queryByRole("button", { name: /child of Coordinator/ })).toBeNull();
    expect(slot.getByRole("region", { name: "Alpha" }).textContent).toContain("Plain");
    const billing = top.getByRole("link", { name: /^Billing revamp/ });
    expect(billing.querySelector("time")?.textContent).toBe("17m");
    expect(billing.querySelector("[data-project-hue]")?.getAttribute("data-project-hue")).toBe("1");
    expect(within(billing).getByRole("img", { name: "Working" })).toBeTruthy();
    fireEvent.click(billing);
    expect(slot.inspection.navigateCalls).toMatchObject([{ method: "toThread", threadId: "c" }]);
    expect(top.getByRole("link", { name: "Open Initiative panel for Billing revamp" }).getAttribute("href"))
      .toBe("/plugins/initiatives/initiatives/p1");
    const docs = top.getByRole("link", { name: /Docs search/ });
    expect(docs.getAttribute("href")).toBe("/plugins/initiatives/initiatives/p2");
    expect(within(docs).getByRole("img", { name: "Needs Attention" })).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Open Initiatives" }));
    expect(slot.inspection.sidebarNavigationCalls).toEqual([{ method: "activate", itemId: "initiatives/initiatives", target: "current" }]);
    expect(initiativeThreads).toHaveBeenCalledTimes(1);
    act(() => updateState((state) => ({ ...state, showInitiativeThreads: true })));
    expect(listed(slot)).toEqual(["c", "w", "plain"]);
    expect(top.queryByText("Worker")).toBeNull();
    expect(within(slot.getByRole("region", { name: "Alpha" })).getByText("Worker")).toBeTruthy();
    expect(initiativeThreads).toHaveBeenCalledTimes(1);
    await choose(slot, /Grouping/, "Recent");
    expect(stored().listing.groupBy).toBe("none");
  });

  it("lists every thread outside Initiatives at once, ungrouped and most recent first, with no Adventures picker", async () => {
    const slot = mount();
    await waitFor(() => expect(listed(slot)).toEqual(["b-new", "a-mid", "a-old"]));
    expect(sectionTitles(slot)).toEqual(["Threads"]);
    expect(slot.queryByRole("region", { name: "Adventures" })).toBeNull();
    expect(slot.queryByRole("button", { name: /^Other threads/ })).toBeNull();
    expect(slot.getByRole("button", { name: "New thread" })).toBeTruthy();
    expect(slot.container.querySelector("[data-group-header]")).toBeNull();
    expect(slot.getByRole("button", { name: "Thread list options" })).toBeTruthy();
    expect(slot.queryByRole("button", { name: "Threads display options" })).toBeNull();
  });

  it("names the current grouping and order in the list menu", async () => {
    const slot = mount();
    await waitFor(() => expect(listed(slot)).toHaveLength(3));
    const menu = await openListMenu(slot);
    expect(within(menu).getByRole("menuitem", { name: /Grouping/ }).textContent).toContain("Recent");
    expect(within(menu).getByRole("menuitem", { name: /Ordering/ }).textContent).toContain("Recent");
    expect(within(menu).getByRole("menuitemcheckbox", { name: /Archived/ })).toBeTruthy();
  });

  it("groups by project", async () => {
    const slot = mount();
    await waitFor(() => expect(listed(slot)).toHaveLength(3));
    await choose(slot, /Grouping/, "Project");
    expect(sectionTitles(slot)).toEqual(["Repositories"]);
    const groups = Array.from(slot.container.querySelectorAll("[data-group-header]"), (el) =>
      el.getAttribute("data-group-header"),
    );
    expect(groups).toEqual(["project:project-1", "project:project-2"]);
    expect(listed(slot)).toEqual(["a-mid", "a-old", "b-new"]);
    expect(stored().listing.groupBy).toBe("project");
  });

  it("groups by status", async () => {
    const slot = mount();
    await waitFor(() => expect(listed(slot)).toHaveLength(3));
    await choose(slot, /Grouping/, "Status");
    expect(slot.container.querySelector('[data-group-header="status:done"]')).toBeTruthy();
  });

  it("orders oldest first, or by creation", async () => {
    const slot = mount();
    await waitFor(() => expect(listed(slot)).toHaveLength(3));
    await choose(slot, /Ordering/, "Oldest first");
    expect(listed(slot)).toEqual(["a-old", "a-mid", "b-new"]);
    await choose(slot, /Ordering/, "Date created");
    // Created: b-new 500 min ago, a-old 400, a-mid 50; oldest first.
    expect(listed(slot)).toEqual(["b-new", "a-old", "a-mid"]);
  });

  it("separates Projects from Threads in Recent mode", async () => {
    const slot = mount({}, {}, [...threads, thread({ id: "pin", title: "Pinned", isPinned: true })]);
    await waitFor(() => expect(listed(slot)).toContain("pin"));
    const groups = Array.from(slot.container.querySelectorAll("[data-group-header]"), (el) =>
      el.getAttribute("data-group-header"),
    );
    expect(groups).toEqual(["pinned"]);
    expect(sectionTitles(slot)).toEqual(["Projects", "Threads"]);
  });
});

describe("Initiative threads", () => {
  const archivedThread = (id: string, parentThreadId: string | null) => ({
    id,
    projectId: "project-1",
    title: `Archived ${id}`,
    titleFallback: null,
    parentThreadId,
    providerId: "codex",
    createdAt: 1,
    updatedAt: 1,
    environmentId: null,
    environmentName: null,
    environmentBranchName: null,
    environmentProviderId: null,
    environmentWorkspaceDisplayKind: "other",
  });
  it("keeps Initiative threads and their descendants out of Archived", async () => {
    const listArchived = async () => [
      archivedThread("w-old", null),
      archivedThread("w-child", "w"),
      archivedThread("plain", null),
    ];
    const initiativeThreads = async () => ({
      available: true,
      threadIds: ["c", "w", "w-old"],
      status: "ready",
    });
    act(() => updateState((current) => ({ ...current, showArchives: true })));
    const slot = mount({ listArchived, initiativeThreads });
    const archive = await slot.findByRole("button", { name: "Archived" });
    // The section remembers being open across mounts.
    if (archive.getAttribute("aria-expanded") !== "true") fireEvent.click(archive);
    await waitFor(() =>
      expect(slot.container.querySelector('[data-sidebar-thread-id="plain"]')).toBeTruthy(),
    );
    expect(slot.container.querySelector('[data-sidebar-thread-id="w-old"]')).toBeNull();
    expect(slot.container.querySelector('[data-sidebar-thread-id="w-child"]')).toBeNull();
  });

  const workerThreads = [
    thread({ id: "c", title: "Coordinator", updatedAt: minutes(5) }),
    thread({ id: "w", title: "W1 Build the index", indicator: "runtime", updatedAt: minutes(30) }),
    thread({ id: "rev", title: "Review W1", parentThreadId: "w", updatedAt: minutes(25) }),
    thread({ id: "rev-helper", title: "Helper", parentThreadId: "rev", updatedAt: minutes(24) }),
    ...threads.filter((t) => !["c", "w"].includes(t.id)),
  ];

  it("never lists a worker, its child threads or the coordinator", async () => {
    const slot = mount({}, {}, workerThreads);
    await waitFor(() => expect(listed(slot)).toEqual(["b-new", "a-mid", "a-old"]));
    for (const id of ["c", "w", "rev", "rev-helper"])
      expect(slot.container.querySelector(`[data-sidebar-thread-id="${id}"]`)).toBeNull();
  });

  it("lists members and folds their children when the setting is on", async () => {
    updateState((current) => ({ ...current, showInitiativeThreads: true }));
    const initiativeThreads = vi.fn(baseRpc.initiativeThreads);
    // Mark all as read waits on known membership; listing everything needs none.
    const unread = workerThreads.map((t) => (t.id === "c" ? { ...t, isUnread: true } : t));
    const slot = mount({ initiativeThreads }, {}, unread);
    await waitFor(() => expect(listed(slot)).toEqual(["c", "b-new", "w", "a-mid", "a-old"]));
    fireEvent.click(slot.getByRole("button", { name: "Show 1 child of W1 Build the index" }));
    fireEvent.click(slot.getByRole("button", { name: "Show 1 descendant of Review W1" }));
    expect(listed(slot)).toEqual(["c", "b-new", "w", "rev", "rev-helper", "a-mid", "a-old"]);
    expect(initiativeThreads).toHaveBeenCalledTimes(1);
    expect(slot.getByRole("button", { name: "Mark all as read" })).toBeTruthy();
  });

  it("lists every thread, with no error, when Initiatives is not running", async () => {
    const slot = mount({ initiativeThreads: async () => ({ available: false, threadIds: [], status: "ready" }) });
    await waitFor(() => expect(listed(slot)).toEqual(["c", "b-new", "a-mid", "w", "a-old"]));
    expect(slot.queryByRole("alert")).toBeNull();
  });
});

