// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { parseState, updateState } from "../lib/client-state";
import { EMPTY_DIRECTORY } from "../lib/projects-directory-schema";
import { projectHueStep } from "../lib/project-hue";
import { seedQueryCache, thread } from "./fixtures";

const app = await loadPluginApp(() => import("../app"));
const props = {
  activeThreadId: null,
  activeProjectId: "market",
  isCompactViewport: false,
  searchQuery: "",
  onNavigate: vi.fn(),
};
const directory = {
  available: true,
  projects: [
    { id: "p", name: "Equisafe", repoIds: ["market", "dev"] },
    { id: "q", name: "BB", repoIds: ["plugins"] },
  ],
  threadProjects: { override: "p", stale: "missing", worker: "q" },
  threadAppearance: { lead: { color: "teal", icon: "SpArkLes" } },
};
const projects = ["market", "dev", "plugins", "p"].map((id) => ({
  id, name: id === "p" ? "pulse-ui" : id, isPersonal: false, href: "/compose", settingsHref: "/settings",
}));
function fixture() {
  return [
    thread({ id: "lead", projectId: "dev", title: "Platform", isPinned: true, pinSortKey: "A" }),
    thread({ id: "ops", projectId: "market", title: "Operations", isPinned: true, pinSortKey: "a", updatedAt: 700 }),
    thread({ id: "worker", projectId: "plugins", parentThreadId: "lead", title: "Worker", indicator: "runtime" }),
    thread({ id: "reply", projectId: "dev", parentThreadId: "lead", isUnread: true }),
    thread({ id: "idle", projectId: "dev", parentThreadId: "lead" }),
    thread({ id: "old", projectId: "dev", parentThreadId: "lead", isArchived: true, hasPendingInteraction: true }),
    thread({ id: "stale", projectId: "market", updatedAt: 600 }),
    thread({ id: "override", projectId: "plugins", updatedAt: 800 }),
    thread({ id: "plain", projectId: "dev", updatedAt: 300 }),
    thread({ id: "bb", projectId: "plugins", updatedAt: 500 }),
    thread({ id: "solo", projectId: "p", updatedAt: 900 }),
  ];
}
let slot: ReturnType<typeof renderSlot>;
function mount(threads = fixture(), getProjectsDirectory: () => Promise<unknown> = async () => directory) {
  slot = renderSlot(app.threadLists[0], props, {
    sidebarThreads: { projects, threads },
    rpc: { getProjectsDirectory },
  });
  return slot;
}
const row = (id: string) => slot.container.querySelector(`[data-sidebar-thread-id="${id}"]`);
const marker = (id: string) => row(id)?.querySelector("[data-status-icon]")?.getAttribute("data-status-icon");
const regions = () => slot.queryAllByRole("region").map((el) => el.getAttribute("aria-label"));
const ids = (name: string) => Array.from(
  slot.getByRole("region", { name }).querySelectorAll("[data-sidebar-thread-id]"),
  (el) => el.getAttribute("data-sidebar-thread-id"),
);
beforeEach(() => {
  window.localStorage.clear();
  updateState(() => parseState(null));
});
afterEach(() => {
  slot.unmount();
  cleanup();
});

it.each([true, false])("ignores legacy flat layout and status filters in localStorage (compact=%s)", async (isCompactViewport) => {
  const key = "bb-plugin-sidebar:v1";
  // A closed group makes the storage read observable even if all legacy fields are ignored.
  updateState(state => ({ ...state, collapsed: ["project:p"] }));
  slot = renderSlot(app.threadLists[0], { ...props, isCompactViewport }, {
    sidebarThreads: { projects, threads: [
      thread({ id: "older", projectId: "market", createdAt: 100, updatedAt: 200 }),
      thread({ id: "pin", projectId: "dev", isPinned: true }),
      thread({ id: "newer", projectId: "dev", createdAt: 200, updatedAt: 400, indicator: "runtime" }),
      thread({ id: "solo", projectId: "p", updatedAt: 600 }),
    ] },
    rpc: { getProjectsDirectory: async () => directory },
  });
  await slot.findByRole("region", { name: "Equisafe" });
  expect(row("pin")).toBeNull();
  window.localStorage.setItem(key, JSON.stringify({
    listing: { groupBy: "none", sortBy: "created", sortDirection: "ascending" },
    hidden: ["done"],
  }));
  act(() => window.dispatchEvent(new StorageEvent("storage", { key })));
  expect(regions()).toEqual(["Equisafe", "pulse-ui"]);
  expect(ids("Equisafe")).toEqual(["pin", "newer", "older"]);
  expect(ids("pulse-ui")).toEqual(["solo"]);
  expect(slot.container.querySelector("[data-project-accent], [data-thread-branch]")).toBeNull();
  for (const id of ["pin", "newer", "older", "solo"]) {
    expect(row(id)?.classList.contains("h-8")).toBe(true);
    expect(row(id)?.querySelector(".truncate")).toBeTruthy();
    expect(row(id)?.querySelector("time")?.getAttribute("aria-label")).toMatch(/^Updated /);
  }
  expect(row("newer")?.querySelector("time")?.dateTime).toBe(new Date(400).toISOString());
});

it("resolves root overrides before repository membership and keeps all pins ahead of sorted one-offs", async () => {
  mount();
  await slot.findByRole("region", { name: "Equisafe" });
  expect(regions()).toEqual(["Equisafe", "BB", "pulse-ui"]);
  expect(ids("Equisafe")).toEqual(["lead", "ops", "override", "stale", "plain"]);
  expect(ids("BB")).toEqual(["bb"]);
  expect(ids("pulse-ui")).toEqual(["solo"]);
  expect(slot.container.querySelectorAll("[data-child-arrow]")).toHaveLength(0);
  expect(row("lead")?.querySelector("svg[data-project-hue]")?.getAttribute("data-project-hue")).toBe("7");
  expect(row("lead")?.querySelector('svg[data-project-icon="sparkles"]')).toBeTruthy();
  expect(row("ops")?.querySelector("svg[data-project-hue]")?.getAttribute("data-project-hue")).toBe(String(projectHueStep("Operations")));
  expect(marker("ops")).toBeUndefined();
  expect(row("plain")?.querySelector("[data-thread-dot]")).toBeTruthy();
  expect(slot.container.querySelector('[data-group-header="project:p"] [data-project-header]')).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "New thread in Equisafe" }));
  expect(slot.inspection.navigateCalls).toEqual([
    { method: "toCompose", options: { projectId: "market", focusPrompt: true } },
  ]);
  fireEvent.click(slot.getByRole("button", { name: "Equisafe" }));
  expect(row("lead")).toBeNull();
  expect(row("solo")).toBeTruthy();
});

it("tracks hidden work and unread replies through live changes and selection", async () => {
  const threads = fixture();
  mount(threads);
  const group = await slot.findByRole("region", { name: "Equisafe" });
  expect(regions()[0]).toBe(group.getAttribute("aria-label"));
  expect(row("worker")).toBeNull();
  // Hidden unread child outranks hidden working child.
  expect(marker("lead")).toBe("unread");
  const button = within(group).getByRole("button", { name: "Show 3 children of Platform" });
  expect(button.textContent).toBe("");
  expect(button.querySelector('[data-icon="ChevronDown"]')).toBeTruthy();
  expect(button.classList.contains("pointer-fine:opacity-0")).toBe(true);
  fireEvent.click(button);
  expect(button.textContent).toBe("");
  expect(button.classList.contains("pointer-fine:opacity-0")).toBe(false);
  expect(marker("lead")).toBeUndefined();
  expect(marker("worker")).toBe("working");
  expect(marker("reply")).toBe("unread");
  fireEvent.click(button);
  const Component = app.threadLists[0].component;
  threads.push(thread({ id: "deep", parentThreadId: "worker", hasPendingInteraction: true }));
  slot.rerender(<Component {...props} />);
  expect(marker("lead")).toBe("attention");
  slot.rerender(<Component {...props} activeThreadId="deep" />);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(row("deep")?.getAttribute("aria-current")).toBe("page");
  expect(marker("lead")).toBeUndefined();
  expect(marker("worker")).toBe("working");
  threads.pop();
  threads[3] = { ...threads[3], isUnread: false };
  slot.rerender(<Component {...props} />);
  expect(row("lead")?.querySelector("svg[data-status-icon=working]")?.classList.contains("motion-safe:animate-spin")).toBe(true);
  // A pinned thread with its own unread message keeps the bell even while a hidden child runs.
  threads[0] = { ...threads[0], isUnread: true };
  slot.rerender(<Component {...props} />);
  expect(marker("lead")).toBe("unread");
});

it("rolls up hidden pages of one-off families until the worker is visible", () => {
  mount([
    thread({ id: "parent", title: "Parent", projectId: "p" }),
    ...[1, 2, 3, 4].map((n) => thread({
      id: String(n), parentThreadId: "parent", projectId: "market", hasPendingInteraction: n === 4,
    })),
  ], async () => EMPTY_DIRECTORY);
  expect(marker("parent")).toBe("attention");
  const button = slot.getByRole("button", { name: "Show 4 children of Parent" });
  expect(button.textContent).toBe("");
  expect(button.classList.contains("pointer-fine:opacity-0")).toBe(true);
  const icon = button.querySelector('[data-icon="ChevronDown"]')!;
  expect(icon.classList.contains("-rotate-90")).toBe(true);
  fireEvent.click(button);
  expect(button.textContent).toBe("");
  expect(button.classList.contains("pointer-fine:opacity-0")).toBe(false);
  expect(icon.classList.contains("-rotate-90")).toBe(false);
  expect(marker("parent")).toBe("attention");
  fireEvent.click(slot.getByRole("button", { name: /Show more children/ }));
  expect(marker("parent")).toBeUndefined();
  expect(marker("4")).toBe("attention");
});

it("draws the cached directory immediately, follows a push and falls back without hiding pins or drafts", async () => {
  seedQueryCache([[["projects-directory"], directory]]);
  updateState((state) => ({ ...state, drafts: ["new:market"] }));
  const read = vi.fn().mockResolvedValueOnce(directory).mockResolvedValue(EMPTY_DIRECTORY);
  mount(fixture(), read);
  expect(ids("Equisafe")).toContain("lead");
  expect(within(slot.getByRole("region", { name: "Equisafe" })).getByText("New thread draft")).toBeTruthy();
  await slot.behavior.emitRealtime("projects-changed", {});
  await slot.findByRole("region", { name: "market" });
  expect(ids("market")).toEqual(["ops", "stale"]);
  expect(ids("dev")).toEqual(["lead", "plain"]);
  expect(ids("plugins")).toEqual(["override", "bb"]);
  expect(slot.getByText("New thread draft")).toBeTruthy();
  expect(slot.queryByRole("alert")).toBeNull();
});

it("keeps Drive and BB addition order through activity, status and pin changes", async () => {
  const threads = [
    thread({ id: "solo", projectId: "p", updatedAt: 500 }),
    thread({ id: "one", projectId: "plugins", updatedAt: 300 }),
    thread({ id: "two", projectId: "plugins", updatedAt: 200 }),
    thread({ id: "first", projectId: "market", updatedAt: 100 }),
  ];
  const List = app.threadLists[0].component;
  mount(threads);
  await slot.findByRole("region", { name: "Equisafe" });
  const expected = ["Equisafe", "BB", "pulse-ui"];
  expect(regions()).toEqual(expected);
  expect(ids("BB")).toEqual(["one", "two"]);
  threads[2] = { ...threads[2], latestAttentionAt: 800, updatedAt: 900, status: "active", indicator: "runtime" };
  slot.rerender(<List {...props} />);
  expect(ids("BB")).toEqual(["two", "one"]);
  expect(regions()).toEqual(expected);
  for (const isPinned of [true, false]) {
    threads[0] = { ...threads[0], isPinned, pinnedAt: isPinned ? 1000 : null };
    slot.rerender(<List {...props} />);
    expect(!!row("solo")?.closest('[aria-label="Pinned threads"]')).toBe(isPinned);
    expect(regions()).toEqual(expected);
  }
});

it("inserts new Drive groups before standalone repos, preserving both lists' order", async () => {
  const threads = ["p", "plugins", "dev", "market"].map(projectId =>
    thread({ projectId, id: projectId }),
  );
  const read = vi.fn().mockResolvedValueOnce({
    ...directory, projects: [{ ...directory.projects[0], repoIds: ["market"] }],
  }).mockResolvedValue({
    ...directory, projects: [
      { ...directory.projects[0], repoIds: ["market"] },
      directory.projects[1],
    ],
  });
  mount(threads, read);
  await slot.findByRole("region", { name: "Equisafe" });
  expect(regions()).toEqual(["Equisafe", "dev", "plugins", "pulse-ui"]);
  await slot.behavior.emitRealtime("projects-changed", {});
  await slot.findByRole("region", { name: "BB" });
  expect(regions()).toEqual(["Equisafe", "BB", "dev", "pulse-ui"]);
});
