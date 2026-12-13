// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import {
  loadPluginApp,
  renderSlot as renderSdkSlot,
} from "@get-bb/plugin-sdk/testing/app";
import { parseState, updateState } from "../lib/client-state";
import { projectHueStep } from "../lib/project-hue";
import { STATUS_COLOR_CLASS } from "../components/status-icon";
import { inboxItem, thread } from "./fixtures";

const app = await loadPluginApp(() => import("../app"));
const mountedSlots: ReturnType<typeof renderSdkSlot>[] = [];
const renderSlot: typeof renderSdkSlot = (registration, props, options) => {
  const slot = renderSdkSlot(registration, props, {
    ...options,
    rpc: {
      listArchived: async () => [],
      archiveTree: async () => ({ ok: true }),
      restoreThread: async () => ({ ok: true }),
      ...options?.rpc,
    },
  });
  mountedSlots.push(slot);
  return slot;
};
const props = {
  activeThreadId: null,
  activeProjectId: "project-1",
  isCompactViewport: false,
  searchQuery: "",
  onNavigate: vi.fn(),
  Original: () => <p>BB fallback</p>,
};
const projects = [
  { id: "project-1", name: "One", isPersonal: false, href: "/compose", settingsHref: "/settings" },
  { id: "project-2", name: "Two", isPersonal: false, href: "/compose", settingsHref: "/settings" },
  { id: "personal", name: "Personal", isPersonal: true, href: "/compose", settingsHref: "/settings" },
];
const environment = {
  id: "env",
  name: "Local",
  branchName: "feat/colors",
  providerId: null,
  path: null, isWorktree: true, workspaceDisplayKind: "managed-worktree" as const,
};
const threads = [
  thread({ id: "done", title: "Read reply", environment }),
  thread({ id: "unread", title: "New reply", isUnread: true, projectId: "project-2" }),
  thread({ id: "working", title: "Running", indicator: "runtime", providerId: "claude-code" }),
  thread({ id: "attention", title: "Blocked", hasPendingInteraction: true }),
  thread({ id: "child", title: "Child", parentThreadId: "working", projectId: "project-2" }),
  thread({ id: "orphan", title: "Orphan child", parentThreadId: "missing" }),
  thread({ id: "personal", title: "Loose", projectId: "personal" }),
];
const row = (slot: { container: HTMLElement }, id: string) =>
  slot.container.querySelector(`[data-sidebar-thread-id="${id}"]`) as HTMLElement;
const wrapper = (slot: { container: HTMLElement }, id: string) =>
  row(slot, id).closest("[data-thread-status]") as HTMLElement;
// jsdom has no matchMedia; the sidebar treats that as a touch viewport.
let finePointer = false;
const originalMatchMedia = window.matchMedia;
beforeEach(() => {
  window.localStorage.clear();
  // Most tests read the status groups.
  updateState(() => {
    const state = parseState(null);
    return { ...state, listing: { ...state.listing, groupBy: "status" } };
  });
  vi.clearAllMocks();
  finePointer = false;
  window.matchMedia = ((query: string) =>
    ({
      matches: query.includes("pointer") && finePointer,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }) as unknown as MediaQueryList) as typeof window.matchMedia;
});
afterEach(async () => {
  for (const slot of mountedSlots.splice(0)) slot.lifecycle.unmount();
  cleanup();
  window.matchMedia = originalMatchMedia;
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
const group = (groupBy: "none" | "status" | "project") =>
  act(() => updateState((current) => ({ ...current, listing: { ...current.listing, groupBy } })));
const mount = (options: Parameters<typeof renderSlot>[2] = {}) =>
  renderSlot(app.threadLists[0], props, {
    sidebarThreads: { threads, projects },
    ...options,
  });

describe("Inbox", () => {
  it("omits the row when Questions is unavailable", () => {
    expect(mount().queryByRole("button", { name: /Inbox/ })).toBeNull();
  });

  it("shows a hidden panel's badge above Projects and opens it in place", () => {
    group("project");
    const slot = mount({ sidebarNavigation: { items: [inboxItem] } });
    const button = slot.getByRole("button", { name: "Inbox, 2 unanswered questions" });
    expect(slot.container.querySelector("[data-sidebar-view] button")).toBe(button);
    expect(button.textContent).toBe("Inbox2");
    expect(button.hasAttribute("aria-current")).toBe(false);
    const icon = button.querySelector('[data-icon="Inbox"]');
    expect(app.icons.some(({ name }) => name === icon?.getAttribute("data-icon-fallback"))).toBe(true);
    fireEvent.click(button);
    expect(slot.inspection.sidebarNavigationCalls).toEqual([
      { method: "activate", itemId: inboxItem.id, target: "current" },
    ]);
    expect(props.onNavigate).toHaveBeenCalledOnce();
  });

  it.each([null, { count: 0, label: "No questions" }])("marks the active Inbox without a zero badge (%j)", (badge) => {
    const slot = mount({
      sidebarNavigation: { items: [{ ...inboxItem, badge }], activeItemId: inboxItem.id },
    });
    const button = slot.getByRole("button", { name: "Inbox" });
    expect(button.getAttribute("aria-current")).toBe("page");
    expect(button.classList.contains("bg-accent")).toBe(true);
    expect(button.textContent).toBe("Inbox");
  });
});

describe("status colors", () => {
  it("maps every status onto a palette role with a BB fallback", () => {
    expect(STATUS_COLOR_CLASS).toEqual({
      attention: "text-[var(--bbp-attention,var(--warning-text))]",
      unread: "text-[var(--bbp-file,var(--timeline-accent))]",
      working: "text-[var(--bbp-done,var(--success))]",
      draft: "text-[var(--bbp-agent,var(--pr-merged))]",
      done: "text-[var(--subtle-foreground)]",
    });
    for (const value of Object.values(STATUS_COLOR_CLASS)) {
      expect(value).not.toMatch(/oklch|sky-|violet-/);
    }
  });
  it("washes attention rows, keeps the green spinner, colors the unread bell, and keeps child arrows subtle", () => {
    const slot = mount();
    expect(wrapper(slot, "attention").className).toContain("bg-[var(--surface-attention)]");
    expect(wrapper(slot, "attention").getAttribute("data-thread-status")).toBe("attention");
    expect(wrapper(slot, "working").className).not.toContain("surface-attention");
    const spinner = within(row(slot, "working")).getByRole("img", { name: "Working" }).querySelector("svg")!;
    expect(spinner.getAttribute("data-status-icon")).toBe("working");
    expect(spinner.classList.contains("text-[var(--bbp-done,var(--success))]")).toBe(true);
    expect(spinner.classList.contains("motion-safe:animate-spin")).toBe(true);
    const bell = row(slot, "unread").querySelector("[data-status-icon='unread']")!;
    expect(bell.classList.contains("text-[var(--bbp-file,var(--timeline-accent))]")).toBe(true);
    // Both child arrows, the inset arrow under a parent and the ↳ of a child
    // whose parent is missing, stay in the subtle text color: no agent purple.
    fireEvent.click(slot.getByRole("button", { name: "Show 1 child of Running" }));
    const arrow = row(slot, "child").querySelector("[data-child-arrow]")!;
    expect(arrow.classList.contains("text-[var(--subtle-foreground)]")).toBe(true);
    expect(arrow.getAttribute("class")).not.toContain("bbp-agent");
    const orphanArrow = Array.from(row(slot, "orphan").querySelectorAll("span")).find((e) => e.textContent === "↳")!;
    expect(orphanArrow.classList.contains("text-[var(--subtle-foreground)]")).toBe(true);
    expect(orphanArrow.className).not.toContain("bbp-agent");
    expect(orphanArrow.getAttribute("aria-hidden")).toBe("true");
  });
  it("does not wash the selected row", () => {
    const slot = renderSlot(app.threadLists[0], { ...props, activeThreadId: "attention" }, {
      sidebarThreads: { threads, projects },
    });
    expect(wrapper(slot, "attention").className).toContain("bg-accent");
    expect(wrapper(slot, "attention").className).not.toContain("surface-attention");
  });
});

describe("thread row glyphs", () => {
  it.each(["project", "status", "none"] as const)(
    "keeps pin glyphs and regular dots fixed while actions replace the status and age in %s",
    (groupBy) => {
      finePointer = true;
      group(groupBy);
      const states = [
        ["working", { indicator: "runtime" }],
        ["attention", { hasPendingInteraction: true }],
        ["unread", { isUnread: true }],
        ["draft", {}],
        ["done", {}],
      ] as const;
      const cases = [true, false].flatMap((isPinned) =>
        states.map(([status, overrides]) => ({
          status,
          row: thread({ id: `${isPinned ? "pin" : "regular"}-${status}`, isPinned, ...overrides }),
        })),
      );
      const slot = mount({
        sidebarThreads: { projects, threads: cases.map((entry) => entry.row) },
        sidebarDraftThreadIds: ["pin-draft", "regular-draft"],
      });
      for (const { status, row: { id, isPinned } } of cases) {
        const line = row(slot, id).firstElementChild!;
        const leading = line.firstElementChild!;
        const identity = leading.querySelector(isPinned ? "[data-project-icon]" : "[data-thread-dot]");
        expect(identity).toBeTruthy();
        expect(leading.querySelector("[data-status-icon]")).toBeNull();
        const checkStatus = () => {
          const time = line.querySelector("time")!;
          expect(time).toBe(line.lastElementChild?.lastElementChild);
          for (const token of ["w-8", "shrink-0", "text-right", "tabular-nums"])
            expect(time.classList.contains(token)).toBe(true);
          const slot = time.previousElementSibling!;
          expect(slot.classList.contains("size-4")).toBe(true);
          const marker = slot.querySelector("[data-status-icon]");
          if (status === "done") expect(marker).toBeNull();
          else expect(marker?.getAttribute("data-status-icon")).toBe(status);
        };
        checkStatus();
        const container = wrapper(slot, id);
        fireEvent.pointerOver(container);
        expect(row(slot, id).firstElementChild?.firstElementChild?.contains(identity)).toBe(true);
        expect(line.querySelector("time, [data-status-icon]")).toBeNull();
        expect(container.querySelector("[data-thread-snooze-action]")).toBeTruthy();
        expect(container.querySelector("[data-thread-archive-action]")).toBeTruthy();
        fireEvent.pointerOut(container);
        checkStatus();
      }
    },
  );
  it("puts a neutral git-branch glyph, as large as the pull request glyph, before the branch name", () => {
    const slot = mount();
    const branch = row(slot, "done").querySelector("[data-thread-branch]")!;
    expect(branch.textContent).toBe("feat/colors");
    const glyph = branch.querySelector("[data-icon='GitBranch']")!;
    // No color of its own: it inherits the muted metadata text.
    expect(glyph.getAttribute("class") ?? "").not.toMatch(/text-\[|bbp-/);
    expect(glyph.classList.contains("size-3.5")).toBe(true);
    expect(glyph.classList.contains("size-3")).toBe(false);
    // The flex row centers the glyph on the text.
    expect(branch.className).toContain("items-center");
    expect(row(slot, "unread").querySelector("[data-thread-branch]")).toBeNull();
  });
});

describe("project identity color", () => {
  it("accents rows in status view and omits the accent in project view", () => {
    const slot = mount();
    // Status view lists every project, so rows carry their project's accent.
    const accent = wrapper(slot, "done").querySelector("[data-project-accent]")!;
    expect(accent.getAttribute("data-project-hue")).toBe(String(projectHueStep("One")));
    expect(wrapper(slot, "unread").querySelector("[data-project-accent]")?.getAttribute("data-project-hue")).toBe(String(projectHueStep("Two")));
    expect(projectHueStep("One")).not.toBe(projectHueStep("Two"));
    expect(slot.container.querySelector("style[data-project-hue-style]")?.textContent).toContain('[data-project-hue="0"]');
    group("project");
    // Under its own header the project is implied, so no accent.
    expect(wrapper(slot, "done").querySelector("[data-project-accent]")).toBeNull();
    group("status");
  });
});

describe("group headers", () => {
  it("shows a tinted glyph and a count; Needs Attention colors its count only while non-zero", () => {
    const slot = mount();
    const count = (name: string) => slot.getByRole("button", { name }).querySelector("[data-group-count]")!;
    expect(count("Needs Attention").textContent).toBe("1");
    expect(count("Needs Attention").getAttribute("data-group-count-tone")).toBe("attention");
    expect(count("Needs Attention").className).toContain("text-[var(--warning-text)]");
    expect(count("Working").textContent).toBe("1");
    expect(count("Working").getAttribute("data-group-count-tone")).toBe("muted");
    expect(count("Done").textContent).toBe("3");
    expect(slot.getByRole("button", { name: "Needs Attention" }).querySelector("[data-group-icon] [data-status-icon='attention']")).not.toBeNull();
    expect(slot.getByRole("button", { name: "Working" }).querySelector("[data-group-icon] [data-status-icon='working']")).not.toBeNull();
    // An empty group is not rendered, so an attention count is never a colored zero.
    expect(slot.container.querySelector("[data-group-count-tone='attention'][data-group-count='0']")).toBeNull();
  });
  it("keeps Pinned and repository headers free of counts", () => {
    const slot = mount({
      sidebarThreads: {
        projects,
        threads: [...threads, thread({ id: "pin", title: "Pinned one", isPinned: true, projectId: "project-2" })],
      },
    });
    expect(slot.getByRole("button", { name: "Pinned" }).querySelector("[data-group-count]")).toBeNull();
    expect(row(slot, "pin").querySelector("[data-project-hue]")).not.toBeNull();
    group("project");
    for (const name of ["One", "Two", "No project"]) {
      const header = slot.getByRole("button", { name });
      expect(header.querySelector("[data-group-count]")).toBeNull();
      expect(header.querySelector("[data-group-icon]")).toBeNull();
    }
    // Status groups keep their chips.
    group("status");
    expect(slot.getByRole("button", { name: "Done" }).querySelector("[data-group-count]")).not.toBeNull();
  });
});

describe("project header new thread", () => {
  const project = () => group("project");
  const headerLine = (slot: { container: HTMLElement }, id: string) =>
    slot.container.querySelector(`[data-group-header="repo:${id}"]`) as HTMLElement;
  const plus = (slot: { container: HTMLElement }, id: string) =>
    slot.container.querySelector(`[data-project-new-thread="${id}"]`) as HTMLElement | null;
  it("always shows a '+' on touch viewports that opens a new thread in that project", () => {
    finePointer = false;
    const slot = mount();
    project();
    const button = plus(slot, "project-2")!;
    expect(button).not.toBeNull();
    expect(button.getAttribute("aria-label")).toBe("New thread in Two");
    expect(button.querySelector("[data-icon='Plus']")).not.toBeNull();
    // The shortcut sits outside the group button.
    const header = slot.getByRole("button", { name: "Two" });
    expect(header.contains(button)).toBe(false);
    expect(headerLine(slot, "project-2").contains(button)).toBe(true);
    expect(header.querySelector("[data-group-count]")).toBeNull();
    expect(header.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(button);
    expect(slot.inspection.navigateCalls).toEqual([
      { method: "toCompose", options: { projectId: "project-2", focusPrompt: true } },
    ]);
    expect(props.onNavigate).toHaveBeenCalledTimes(1);
    // The header did not collapse.
    expect(header.getAttribute("aria-expanded")).toBe("true");
    // No project is a real BB project too, so it gets the control.
    expect(plus(slot, "personal")).not.toBeNull();
  });
  it("shows the '+' only while the header line is hovered or focused on a fine pointer", () => {
    finePointer = true;
    const slot = mount();
    project();
    expect(plus(slot, "project-1")).toBeNull();
    const line = headerLine(slot, "project-1");
    fireEvent.pointerOver(line);
    expect(plus(slot, "project-1")).not.toBeNull();
    expect(plus(slot, "project-2")).toBeNull();
    fireEvent.pointerOut(line);
    expect(plus(slot, "project-1")).toBeNull();
    // Keyboard focus on the header reveals it as well.
    fireEvent.focus(slot.getByRole("button", { name: "One" }));
    expect(plus(slot, "project-1")).not.toBeNull();
    fireEvent.blur(slot.getByRole("button", { name: "One" }));
    expect(plus(slot, "project-1")).toBeNull();
    fireEvent.pointerOver(line);
    fireEvent.click(plus(slot, "project-1")!);
    expect(slot.inspection.navigateCalls).toEqual([
      { method: "toCompose", options: { projectId: "project-1", focusPrompt: true } },
    ]);
  });
  it("gives an unknown project no '+'", () => {
    finePointer = false;
    const slot = mount({
      sidebarThreads: {
        projects,
        threads: [...threads, thread({ id: "lost", title: "Lost", projectId: "gone" })],
      },
    });
    project();
    expect(slot.getByRole("button", { name: "Unknown project" })).toBeTruthy();
    expect(plus(slot, "gone")).toBeNull();
    expect(plus(slot, "project-1")).not.toBeNull();
  });
});

describe("hover archive", () => {
  const hover = (target: Element) => fireEvent.pointerOver(target);
  const leave = (target: Element) => fireEvent.pointerOut(target);
  it("swaps the status marker for an archive control on a fine pointer", async () => {
    finePointer = true;
    const archiveTree = vi.fn(async () => ({ ok: true as const }));
    const slot = mount({ rpc: { archiveTree } });
    const working = wrapper(slot, "working");
    expect(within(working).getByRole("img", { name: "Working" })).toBeTruthy();
    hover(working);
    expect(within(working).queryByRole("img", { name: "Working" })).toBeNull();
    const control = within(working).getByRole("button", { name: "Archive thread" });
    expect(control.getAttribute("data-thread-archive-action")).toBe("archive");
    expect(control.querySelector("[data-icon='Archive']")).not.toBeNull();
    // Other rows keep their markers; a Done row gains the control in its empty slot.
    expect(within(wrapper(slot, "attention")).getByRole("img", { name: "Needs Attention" })).toBeTruthy();
    hover(wrapper(slot, "done"));
    expect(within(wrapper(slot, "done")).getByRole("button", { name: "Archive thread" })).toBeTruthy();
    leave(working);
    expect(within(working).getByRole("img", { name: "Working" })).toBeTruthy();
    hover(working);
    fireEvent.click(within(working).getByRole("button", { name: "Archive thread" }));
    await act(async () => {});
    expect(archiveTree).toHaveBeenCalledWith({ threadId: "working" });
    expect(slot.inspection.navigateCalls).toEqual([]);
    expect(props.onNavigate).not.toHaveBeenCalled();
  });
  it("keeps the marker on touch viewports", () => {
    finePointer = false;
    const slot = mount();
    const working = wrapper(slot, "working");
    hover(working);
    expect(within(working).getByRole("img", { name: "Working" })).toBeTruthy();
    expect(within(working).queryByRole("button", { name: "Archive thread" })).toBeNull();
  });
  it("offers Unarchive on archived rows and restores without navigating", async () => {
    finePointer = true;
    const restoreThread = vi.fn(async () => ({ ok: true as const }));
    const slot = mount({
      rpc: {
        listArchived: async () => [
          {
            id: "old",
            projectId: "project-1",
            title: "Old thread",
            titleFallback: null,
            parentThreadId: null,
            providerId: "codex",
            createdAt: 1,
            updatedAt: 1,
            environmentId: null,
            environmentName: null,
            environmentBranchName: null,
            environmentProviderId: null,
            environmentWorkspaceDisplayKind: "other",
          },
        ],
        restoreThread,
      },
    });
    act(() => updateState((current) => ({ ...current, showArchives: true })));
    fireEvent.click(await slot.findByRole("button", { name: "Archived" }));
    const old = wrapper(slot, "old");
    expect(old.getAttribute("data-thread-status")).toBe("archived");
    expect(within(old).getByRole("img", { name: "Archived" })).toBeTruthy();
    hover(old);
    const control = within(old).getByRole("button", { name: "Unarchive thread" });
    expect(control.getAttribute("data-thread-archive-action")).toBe("unarchive");
    expect(control.querySelector("[data-icon='ArchiveRestore']")).not.toBeNull();
    fireEvent.click(control);
    await act(async () => {});
    expect(restoreThread).toHaveBeenCalledWith({ threadId: "old" });
    expect(slot.inspection.navigateCalls).toEqual([]);
  });
});
