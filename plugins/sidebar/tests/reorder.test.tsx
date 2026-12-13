// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { parseState, updateState } from "../lib/client-state";
import { inboxItem, thread } from "./fixtures";

const app = await loadPluginApp(() => import("../app"));
const props = {
  activeThreadId: null, activeProjectId: "market", isCompactViewport: false,
  searchQuery: "", onNavigate: vi.fn(),
};
const directory = {
  available: true, projects: [{ id: "p", name: "Equisafe", repoIds: ["market", "dev"] }],
  threadProjects: {}, threadAppearance: {},
};
const projects = ["market", "dev", "tools", "new"].map(id => ({
  id, name: id, isPersonal: false, href: "/compose", settingsHref: "/settings",
}));
const pin = (id: string, projectId: string, pinSortKey: string) =>
  thread({ id, title: id, projectId, pinSortKey, isPinned: true, pinnedAt: 123 });
const pins = () => [
  pin("A", "market", "a0"), pin("B", "dev", "a1"),
  pin("C", "market", "a2"), pin("X", "tools", "a3"),
];
const reorderPinned = vi.fn();
const unpin = vi.fn();
const setParent = vi.fn();
const write = vi.fn();
let slot: ReturnType<typeof renderSlot>;
async function mount(
  threads = pins(), order: string[] = [], pinOrder: string[] = [], readDelay?: Promise<void>,
) {
  slot = renderSlot(app.threadLists[0], props, {
    sidebarNavigation: { items: [inboxItem] },
    sidebarThreads: { threads, projects },
    sdk: { threads: { reorderPinned, unpin } },
    rpc: {
      getProjectsDirectory: async () => directory,
      getSnoozes: async () => ({ revision: 1, entries: [] }),
      getSnoozePresets: async () => ({ revision: 1, presets: [] }),
      "uiPreferences.read": async () => {
        await readDelay;
        return {
          "sidebar.collapsedSections": { revision: 0, value: [] },
          "sidebar.collapsedProjects": { revision: 0, value: [] },
          "sidebar.projectOrder": { revision: 4, value: order },
          "sidebar.pinOrder": { revision: 7, value: pinOrder },
        };
      },
      "uiPreferences.write": write,
      setParent,
    },
  });
  await act(async () => {});
}
const headers = () => Array.from(slot.container.querySelectorAll<HTMLElement>("[data-group-header]"),
  el => el.dataset.groupHeader);
const ids = () => Array.from(slot.container.querySelectorAll<HTMLElement>("[data-thread-node]"),
  el => el.dataset.threadNode);
const row = (id: string) => slot.container.querySelector<HTMLElement>(`[data-sidebar-thread-id="${id}"]`)!;
const header = (name: string) => slot.getByRole("button", { name });
const line = () => slot.container.querySelector("[data-drop-line]");

beforeEach(() => {
  window.localStorage.clear();
  updateState(() => parseState(null));
  vi.resetAllMocks();
  write.mockImplementation(async ({ key, value, expectedRevision }) => ({ key, value, revision: expectedRevision + 1 }));
  setParent.mockResolvedValue({ ok: true });
  unpin.mockResolvedValue({});
  // Supply geometry only. Real dnd-kit mouse events run the sensor,
  // collision detection, preview, drop resolution and SDK call.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const group = this.matches("section") ? this.getAttribute("aria-label") : null;
    if (group === "Equisafe") return new DOMRect(0, 40, 260, 128);
    if (group === "tools") return new DOMRect(0, 176, 260, 64);
    if (this.matches("button")) return new DOMRect(0, this.textContent === "tools" ? 176 : 40, 260, 32);
    const y = ({ A: 72, B: 104, C: 136, X: 208 } as Record<string, number>)[this.dataset.sidebarThreadId ?? ""];
    return y ? new DOMRect(0, y, 260, 32) : new DOMRect();
  });
});
afterEach(() => {
  slot.unmount();
  cleanup();
  vi.restoreAllMocks();
});

function drag(source: HTMLElement, y: number) {
  const start = source.getBoundingClientRect().top + 16;
  fireEvent.mouseDown(source, { button: 0, clientX: 60, clientY: start });
  fireEvent.mouseMove(document, { clientX: 60, clientY: start + 6 });
  move(y);
}
const move = (y: number) => fireEvent.mouseMove(document, { clientX: 60, clientY: y });
const drop = () => fireEvent.mouseUp(document);

it("moves a project by its header, stores stable keys and keeps new groups last", async () => {
  await mount();
  expect(headers()).toEqual(["project:p", "repo:tools"]);
  expect(slot.getByRole("button", { name: /Inbox/ }).nextElementSibling?.firstElementChild)
    .toBe(header("Equisafe").closest("section"));
  expect(slot.queryByText("Projects")).toBeNull();
  expect(slot.queryByTitle("Group, order and filter threads")).toBeNull();
  drag(header("Equisafe"), 182);
  expect(line()?.getAttribute("data-drop-line")).toBe("before");
  move(230);
  expect(line()?.getAttribute("data-drop-line")).toBe("after");
  expect(line()?.closest("section")).toBe(header("tools").closest("section"));
  expect(slot.container.querySelector("[data-thread-drag-overlay]")?.textContent).toBe("Equisafe");
  drop();
  const order = ["repo:tools", "project:p"];
  expect(headers()).toEqual(order);
  expect(line()).toBeNull();
  expect(parseState(window.localStorage.getItem("bb-plugin-sidebar:v1")).projectOrder).toEqual(order);
  await waitFor(() => expect(write).toHaveBeenCalledWith({
    key: "sidebar.projectOrder", expectedRevision: 4, value: order,
  }));
  expect(reorderPinned).not.toHaveBeenCalled();
  slot.unmount();
  updateState(state => ({ ...state, projectOrder: [] }));
  await mount([...pins(), pin("Z", "new", "Z0")], write.mock.calls[0][0].value);
  expect(headers()).toEqual([...order, "repo:new"]);
  expect(write).toHaveBeenCalledTimes(1);
});

it("preserves project collapse clicks below the distance threshold and the context menu", async () => {
  await mount();
  const button = header("tools");
  fireEvent.mouseDown(button, { clientX: 60, clientY: 196 });
  move(198);
  drop();
  fireEvent.click(button);
  expect(button.getAttribute("aria-expanded")).toBe("false");
  fireEvent.contextMenu(button);
  expect(await slot.findByRole("menuitem", { name: "Rename…" })).toBeTruthy();
  expect(headers()).toEqual(["project:p", "repo:tools"]);
});

it("appends newly pinned threads and ignores BB keys, status and activity", async () => {
  const threads = [
    { ...pin("B", "market", "z"), pinnedAt: 100 },
    { ...pin("A", "market", "a"), pinnedAt: 200 },
  ];
  await mount(threads);
  expect(ids()).toEqual(["B", "A"]);
  const List = app.threadLists[0].component;
  threads[1] = {
    ...threads[1], latestAttentionAt: 1000, updatedAt: 1100, status: "active", indicator: "runtime",
  };
  threads.reverse();
  slot.rerender(<List {...props} />);
  expect(ids()).toEqual(["B", "A"]);
  threads.unshift({ ...pin("0", "market", "0"), pinnedAt: 300 });
  slot.rerender(<List {...props} />);
  expect(ids()).toEqual(["B", "A", "0"]);
  expect(write).not.toHaveBeenCalled();
});

it.each(["project", "none", "status"] as const)("persists a pin drag in %s through activity, BB responses and reload", async groupBy => {
  updateState(state => ({ ...state, listing: { ...state.listing, groupBy } }));
  const threads = pins();
  let resolve!: (rows: typeof threads) => void;
  reorderPinned.mockReturnValue(new Promise(done => { resolve = done; }));
  await mount(threads);
  drag(row("A"), 165);
  expect(line()?.getAttribute("data-drop-line")).toBe("after");
  expect(line()?.closest("li")).toBe(row("C").closest("li"));
  drop();
  const order = ["B", "C", "A", "X"];
  expect(ids()).toEqual(order);
  expect(parseState(window.localStorage.getItem("bb-plugin-sidebar:v1")).pinOrder).toEqual(order);
  await waitFor(() => expect(write).toHaveBeenCalledWith({
    key: "sidebar.pinOrder", expectedRevision: 7, value: order,
  }));
  expect(reorderPinned).toHaveBeenCalledWith({
    threadId: "A", previousThreadId: "C", nextThreadId: "X",
  });
  const List = app.threadLists[0].component;
  threads[0] = {
    ...threads[0], pinSortKey: "Z0", updatedAt: 400, latestAttentionAt: 390, status: "active", indicator: "runtime",
  };
  slot.rerender(<List {...props} />);
  expect(ids()).toEqual(order);
  await act(async () => resolve(threads));
  expect(ids()).toEqual(order);
  threads[0] = { ...threads[0], pinSortKey: "0", updatedAt: 500, latestAttentionAt: 490, status: "idle" };
  slot.rerender(<List {...props} />);
  expect(ids()).toEqual(order);
  expect(unpin).not.toHaveBeenCalled();
  expect(setParent).not.toHaveBeenCalled();

  // A fresh device with no cached order uses the saved preference.
  slot.unmount();
  updateState(state => ({ ...state, pinOrder: [] }));
  await mount(threads, [], write.mock.calls[0][0].value);
  expect(ids()).toEqual(order);
  threads.unshift({ ...pin("0", "tools", "0"), pinnedAt: 301 });
  threads.unshift({ ...pin("1", "tools", "1"), pinnedAt: 300 });
  slot.rerender(<List {...props} />);
  expect(ids()).toEqual([...order, "1", "0"]);
  expect(write).toHaveBeenCalledTimes(1);
});

it("renders the cached pin order immediately and keeps a drag made before the first read settles", async () => {
  const cached = ["B", "A", "C", "X"];
  updateState(state => ({ ...state, pinOrder: cached }));
  let release!: () => void;
  const delay = new Promise<void>(resolve => { release = resolve; });
  await mount(pins(), [], cached, delay);
  expect(ids()).toEqual(cached);
  drag(row("C"), 106);
  drop();
  const order = ["C", "B", "A", "X"];
  expect(ids()).toEqual(order);
  expect(write).not.toHaveBeenCalled();
  await act(async () => release());
  expect(ids()).toEqual(order);
  expect(write).toHaveBeenCalledWith({
    key: "sidebar.pinOrder", expectedRevision: 7, value: order,
  });
});

it("keeps a saved move when BB rejects the background reorder", async () => {
  reorderPinned.mockRejectedValue(new Error("Order changed"));
  await mount();
  drag(row("C"), 74);
  drop();
  await act(async () => {});
  expect(reorderPinned).toHaveBeenCalledWith({ threadId: "C", previousThreadId: null, nextThreadId: "A" });
  expect(ids()).toEqual(["C", "A", "B", "X"]);
  expect(slot.queryByText("Order changed")).toBeNull();
});

it("keeps hidden pin slots through a drag and follows a newer remote order without echoing it", async () => {
  const threads = pins();
  const hidden = { ...pin("H", "market", "h"), isHidden: true };
  threads.push(hidden);
  await mount(threads, [], ["A", "H", "B", "C", "X"]);
  drag(row("C"), 74);
  drop();
  await waitFor(() => expect(write).toHaveBeenCalledWith({
    key: "sidebar.pinOrder", expectedRevision: 7, value: ["C", "H", "A", "B", "X"],
  }));
  threads[4] = { ...hidden, isHidden: false };
  const List = app.threadLists[0].component;
  slot.rerender(<List {...props} />);
  expect(ids()).toEqual(["C", "H", "A", "B", "X"]);
  const remote = ["B", "H", "A", "C", "X"];
  await slot.behavior.emitRealtime("ui-preferences-changed", {
    key: "sidebar.pinOrder", revision: 9, value: remote,
  });
  await slot.behavior.emitRealtime("ui-preferences-changed", {
    key: "sidebar.pinOrder", revision: 8, value: [],
  });
  expect(ids()).toEqual(remote);
  expect(write).toHaveBeenCalledTimes(1);
});

it.each([["a different group", 210], ["an unarmed center", 120], ["outside the list", 300]])(
  "does not reorder, nest or unpin over %s", async (_, y) => {
    await mount();
    drag(row("A"), Number(y));
    expect(line()).toBeNull();
    drop();
    await act(async () => {});
    expect(reorderPinned).not.toHaveBeenCalled();
    expect(unpin).not.toHaveBeenCalled();
    expect(setParent).not.toHaveBeenCalled();
  },
);

it("keeps the pin's center band available for nesting after dwelling", async () => {
  await mount();
  drag(row("C"), 74);
  expect(line()).toBeTruthy();
  move(88);
  expect(line()).toBeNull();
  await waitFor(() => expect(row("A").parentElement?.className).toContain("ring-inset"));
  drop();
  expect(setParent).toHaveBeenCalledWith({ threadId: "C", parentThreadId: "A" });
  expect(reorderPinned).not.toHaveBeenCalled();
});

it("cancels a project drag with Escape without collapsing or writing", async () => {
  await mount();
  drag(header("tools"), 58);
  expect(line()?.getAttribute("data-drop-line")).toBe("before");
  fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
  drop();
  expect(line()).toBeNull();
  expect(headers()).toEqual(["project:p", "repo:tools"]);
  expect(write).not.toHaveBeenCalled();
  expect(header("tools").getAttribute("aria-expanded")).toBe("true");
});

it("reorders a pin under another pin without calling the unsupported BB API", async () => {
  const threads = pins();
  threads[1] = { ...threads[1]!, parentThreadId: "A" };
  await mount(threads);
  drag(row("C"), 106);
  expect(line()).toBeTruthy();
  drop();
  await act(async () => {});
  expect(ids()).toEqual(["A", "C", "B", "X"]);
  expect(write).toHaveBeenCalledWith({
    key: "sidebar.pinOrder", expectedRevision: 7, value: ["A", "C", "B", "X"],
  });
  expect(reorderPinned).not.toHaveBeenCalled();
  expect(unpin).not.toHaveBeenCalled();
});

it("retains slots for hidden projects and follows newer remote order without writing it back", async () => {
  await mount(pins(), ["repo:tools", "project:away", "project:p"]);
  drag(header("tools"), 160);
  drop();
  await waitFor(() => expect(write).toHaveBeenCalledWith({
    key: "sidebar.projectOrder", expectedRevision: 4,
    value: ["project:p", "project:away", "repo:tools"],
  }));
  await slot.behavior.emitRealtime("ui-preferences-changed", {
    key: "sidebar.projectOrder", revision: 6, value: ["repo:tools", "project:p"],
  });
  expect(headers()).toEqual(["repo:tools", "project:p"]);
  expect(write).toHaveBeenCalledTimes(1);
});

it("skips a no-op beside the next visible pin even with interleaved projects", async () => {
  const threads = pins();
  await mount(threads, [], ["A", "X", "B", "C"]);
  drag(row("A"), 106);
  drop();
  await act(async () => {});
  expect(reorderPinned).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(ids()).toEqual(["A", "B", "C", "X"]);
});

it("serializes BB moves independently of the two saved orders", async () => {
  const threads = pins();
  let resolve!: (rows: typeof threads) => void;
  reorderPinned.mockReturnValueOnce(new Promise(done => { resolve = done; }))
    .mockRejectedValueOnce(new Error("Second move failed"));
  await mount(threads);
  drag(row("A"), 165);
  drop();
  await waitFor(() => expect(reorderPinned).toHaveBeenCalledTimes(1));
  expect(ids()).toEqual(["B", "C", "A", "X"]);
  drag(row("C"), 106);
  drop();
  expect(ids()).toEqual(["C", "B", "A", "X"]);
  expect(reorderPinned).toHaveBeenCalledTimes(1);
  await act(async () => resolve([{ ...threads[0]!, pinSortKey: "a2V", updatedAt: 300 }]));
  await waitFor(() => expect(reorderPinned).toHaveBeenCalledTimes(2));
  expect(reorderPinned).toHaveBeenLastCalledWith({
    threadId: "C", previousThreadId: null, nextThreadId: "B",
  });
  expect(ids()).toEqual(["C", "B", "A", "X"]);
  expect(write).toHaveBeenLastCalledWith({
    key: "sidebar.pinOrder", expectedRevision: 8, value: ["C", "B", "A", "X"],
  });
});
