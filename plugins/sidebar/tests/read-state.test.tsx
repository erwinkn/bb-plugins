// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { parseState, updateState } from "../lib/client-state";
import type { SnoozeDoc } from "../lib/snooze-schema";
import { thread } from "./fixtures";

// BB's live thread list, which a test can change as the host would.
const host = vi.hoisted(() => {
  let threads: readonly PluginSidebarThread[] = [];
  const listeners = new Set<() => void>();
  return {
    get: () => threads,
    set(next: readonly PluginSidebarThread[]) {
      threads = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    experimental_useSidebarThreads: () => ({
      status: "ready" as const,
      threads: useSyncExternalStore(host.subscribe, host.get),
      projects: [{ id: "project-1", name: "One", isPersonal: false, href: "/compose", settingsHref: "/settings" }],
    }),
  };
});

const app = await loadPluginApp(() => import("../app"));
const now = Date.now();
const HOUR = 3_600_000;
const props = {
  activeThreadId: null,
  activeProjectId: "project-1",
  isCompactViewport: false,
  searchQuery: "",
  onNavigate: vi.fn(),
  Original: () => null,
};
const noSnoozes: SnoozeDoc = { revision: 0, entries: [] };
const slots: ReturnType<typeof renderSlot>[] = [];
const mount = (rpc: Record<string, unknown> = {}) => {
  const slot = renderSlot(app.threadLists[0], props, {
    rpc: {
      listArchived: async () => [],
      getSnoozes: async () => noSnoozes,
      ...rpc,
    },
  });
  slots.push(slot);
  return slot;
};
const listed = (slot: ReturnType<typeof renderSlot>) =>
  Array.from(slot.container.querySelectorAll("[data-thread-node]")).map((row) =>
    row.getAttribute("data-thread-node"),
  );
const shownTime = (slot: ReturnType<typeof renderSlot>, id: string) =>
  slot.container.querySelector(`[data-thread-node="${id}"] time`)?.textContent;

beforeEach(() => {
  localStorage.clear();
  updateState(() => parseState(null));
});
afterEach(() => {
  for (const slot of slots.splice(0)) slot.unmount();
  cleanup();
  updateState(() => parseState(null));
});

describe("thread list and read state", () => {
  it("keeps a thread's place and shown time when it is read", async () => {
    const unread = thread({
      id: "unread",
      title: "Finished two hours ago",
      isUnread: true,
      createdAt: now - 3 * HOUR,
      updatedAt: now - 2 * HOUR,
      lastReadAt: now - 3 * HOUR,
    });
    host.set([
      thread({ id: "recent", title: "Finished an hour ago", updatedAt: now - HOUR }),
      unread,
      thread({ id: "old", title: "Finished three hours ago", updatedAt: now - 3 * HOUR }),
    ]);
    const slot = mount();
    await waitFor(() => expect(listed(slot)).toEqual(["recent", "unread", "old"]));
    expect(shownTime(slot, "unread")).toBe("2h");
    // Opening it: BB stamps lastReadAt and, with it, updatedAt.
    await act(async () =>
      host.set(
        host.get().map((row) =>
          row.id === "unread"
            ? { ...unread, isUnread: false, lastReadAt: now, updatedAt: now }
            : row,
        ),
      ),
    );
    expect(listed(slot)).toEqual(["recent", "unread", "old"]);
    expect(shownTime(slot, "unread")).toBe("2h");
  });

  it("marks every unread thread read, and clears a woke snooze, from the thread menu", async () => {
    const woke: SnoozeDoc = {
      revision: 1,
      entries: [
        {
          threadId: "woke",
          until: now - HOUR,
          createdAt: now - 5 * HOUR,
          wokeAt: now - HOUR,
          wasPinned: false,
        },
      ],
    };
    host.set([
      thread({ id: "read", title: "Read", updatedAt: now - HOUR }),
      thread({ id: "unread", title: "Unread", isUnread: true, updatedAt: now - 2 * HOUR }),
      thread({ id: "woke", title: "Back from snooze", isUnread: true, updatedAt: now - 9 * HOUR }),
      thread({
        id: "child",
        title: "Unread child",
        parentThreadId: "read",
        isUnread: true,
        updatedAt: now - 3 * HOUR,
      }),
    ]);
    const markRead = vi.fn(async (_input: unknown) => ({
      doc: { revision: 2, entries: [] },
      failed: [],
    }));
    const slot = mount({ getSnoozes: async () => woke, markRead });
    // The woke thread resurfaces at its wake time, above the older unread one.
    await waitFor(() =>
      expect(listed(slot)).toEqual(["read", "woke", "unread"]),
    );
    fireEvent.contextMenu(slot.getByText("Unread"));
    fireEvent.click(await slot.findByRole("menuitem", { name: "Mark all as read" }));
    await waitFor(() => expect(markRead).toHaveBeenCalledTimes(1));
    expect(
      (markRead.mock.calls[0][0] as { threadIds: string[] }).threadIds.sort(),
    ).toEqual(["child", "unread", "woke"]);
    // BB pushes each thread read; the answer cleared the snooze.
    await act(async () =>
      host.set(host.get().map((row) => ({ ...row, isUnread: false }))),
    );
    fireEvent.contextMenu(slot.getByText("Read"));
    await slot.findByRole("menu", { name: "Actions for Read" });
    expect(slot.queryByRole("menuitem", { name: "Mark all as read" })).toBeNull();
  });

  it("offers Mark all as read without waiting on the project directory", async () => {
    host.set([
      thread({ id: "plain", title: "Plain", isUnread: true }),
      thread({ id: "worker", title: "Worker", isUnread: true }),
    ]);
    const slot = mount({ getProjectsDirectory: () => new Promise(() => {}) });
    expect(listed(slot)).toEqual(["plain", "worker"]);
    fireEvent.contextMenu(slot.getByText("Plain"));
    expect((await slot.findByRole("menuitem", { name: "Mark all as read" })).getAttribute("title")).toBe(
      "Mark all as read (2)",
    );
  });

  it("reports the threads BB refused to mark read", async () => {
    host.set([
      thread({ id: "a", title: "A", isUnread: true }),
      thread({ id: "b", title: "B", isUnread: true }),
    ]);
    const slot = mount({
      markRead: async () => ({ doc: noSnoozes, failed: ["b"] }),
    });
    fireEvent.contextMenu(slot.getByText("A"));
    fireEvent.click(await slot.findByRole("menuitem", { name: "Mark all as read" }));
    expect(
      await slot.findByText("Could not mark 1 of 2 threads as read."),
    ).toBeTruthy();
  });
});
