// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, expect, test, vi } from "vitest";
import type { FullOverview } from "../shared/contract";
const app = await loadPluginApp(() => import("../ui/app"));
const overview: FullOverview = {
  project: {
    id: "p",
    name: "Adventure",
    objective: "Ship",
    paused: false,
    memberProjectIds: ["repo"],
    profiles: {},
    coordinatorThreadId: "lead",
    generation: 1,
    appearance: { icon: null, color: null },
  },
  questions: [],
  updates: [],
  tasks: [],
  workers: { current: [] },
  workerGroups: {},
};
const { resetQueryClient } = await import("../ui/query");
afterEach(() => {
  resetQueryClient();
  localStorage.clear();
  vi.useRealTimers();
});
const node = (threadId: string, label: string, role: string, worker: string | null = null, state = "active") =>
  ({ threadId, label, role, worker, parentWorker: null, state, bbProjectId: "repo" });
const project = (id: string, name: string, extra = {}) => ({
  id, name, objective: "Ship " + name, paused: false, coordinatorThreadId: "lead", memberProjectIds: ["repo"], inFlight: 0,
  remaining: 0, opinions: 0, needsYou: 0, generation: 1, revisit: 0, appearance: { icon: null, color: null }, retired: 3,
  nodes: [node("lead", "Adventure", "coordinator", null, "coordinating"), node("w1", "Old worker", "work", "W1"),
    node("w2", "Panel polish", "work", "W2"), node("d1", "Kickoff chat", "adhoc", null, "member"),
    node("r1", "Review W2", "adhoc", null, "member"), node("gone", "Archived helper", "adhoc", null, "member"),
    node("h1", "Lead helper", "adhoc", null, "member"), node("x1", "Old review", "adhoc", null, "member")],
  formerThreadIds: ["w0"], ...extra,
});
function mount(data = overview, subPath = "p") {
  const rpc = {
    tree: vi.fn(async () => ({ version: 1, projects: [project("p", "Adventure"), project("q", "Quest", { paused: true, needsYou: 2, inFlight: 1 })] })),
    childPage: vi.fn(async ({ offset }) => ({ rows: [{ id: "c1", title: offset ? "Second page" : "Helper", status: "idle" }], next: offset ? null : 50, loading: false })),
    overview: vi.fn(async () => data),
    command: vi.fn(async () => ({})),
    prs: vi.fn(async () => ({ rows: [], errors: [], loading: false })),
    driveList: vi.fn(async () => ({ entries: [], root: "", truncated: false })),
    inventory: vi.fn(async () => []),
    defaults: vi.fn(async () => ({ coordinatorInstructions: "", workerInstructions: "", executionProfiles: "{}" })),
    draft: vi.fn(async () => ({ threadId: "draft" })),
  };
  const live = (id: string, parentThreadId: string | null, indicator = "none") =>
    ({ id, parentThreadId, indicator, isUnread: false, hasPendingInteraction: false, displayTitle: id });
  // d1 is a composed discussion (no parent). r1, h1 and x1 are children of W2, the coordinator and the retired W0:
  // their owners' toggles list them. "gone" is archived, so BB does not list it.
  const sidebarThreads = { threads: [live("w2", null, "runtime"), live("d1", null), live("r1", "w2"), live("h1", "lead"), live("x1", "w0")] as never };
  return { slot: renderSlot(app.navPanels[0], { subPath }, { rpc, sidebarThreads }), rpc };
}
test("five tabs and a separate confirmation dialog", async () => {
  const { slot, rpc } = mount();
  try {
    await slot.findByRole("heading", { name: "Adventure" });
    expect(slot.getAllByRole("tab").map((e) => e.textContent)).toEqual(["Overview", "Threads", "PRs", "Drive", "Settings"]);
    fireEvent.click(slot.getByRole("tab", { name: "PRs" }));
    await slot.findByText("No open pull requests.");
    fireEvent.click(slot.getByRole("tab", { name: "Drive" }));
    await slot.findByText("New folder");
    fireEvent.click(slot.getByRole("tab", { name: "Settings" }));
    fireEvent.click(await slot.findByText("Save details"));
    await waitFor(() =>
      expect(rpc.command).toHaveBeenCalledWith({
        projectId: "p",
        command: { action: "edit", name: "Adventure", objective: "Ship", memberProjectIds: ["repo"] },
      }),
    );
    fireEvent.click(slot.getByLabelText("Initiative actions"));
    fireEvent.click(slot.getByText("Replace Coordinator…"));
    expect(screen.getByRole("dialog", { name: "Replace Coordinator" }).closest(".menu")).toBeNull();
    expect(rpc.draft).not.toHaveBeenCalled();
    fireEvent.click(slot.getByText("Cancel"));
    fireEvent.click(slot.getByLabelText("Initiative actions"));
    fireEvent.click(slot.getByText("Archive Initiative…"));
    fireEvent.click(slot.getByRole("button", { name: "Archive" }));
    await waitFor(() =>
      expect(rpc.command).toHaveBeenCalledWith({ projectId: "p", command: { action: "archive" } }),
    );
  } finally {
    slot.unmount();
  }
});
test("the dialog is a portaled overlay that leaves BB's popovers above it", async () => {
  const { slot } = mount();
  const open = () => {
    fireEvent.click(slot.getByLabelText("Initiative actions"));
    fireEvent.click(slot.getByText("Archive Initiative…"));
    return screen.getByRole("dialog", { name: "Confirm Archive" });
  };
  try {
    await slot.findByRole("heading", { name: "Adventure" });
    // Not a native <dialog>: showModal() would lift it into the Top Layer, above the picker's z-50 menu.
    const dialog = open();
    expect(dialog).not.toBeInstanceOf(HTMLDialogElement);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.parentElement?.className).toBe("ini-dialog-backdrop");
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Escape already handled by a popover inside the dialog (the picker's menu) leaves the dialog open.
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    document.dispatchEvent(handled);
    expect(screen.getByRole("dialog", { name: "Confirm Archive" })).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    // A click inside the box keeps it; a click on the backdrop closes it.
    const again = open();
    fireEvent.click(again);
    expect(screen.getByRole("dialog", { name: "Confirm Archive" })).toBe(again);
    fireEvent.click(again.parentElement!);
    expect(screen.queryByRole("dialog")).toBeNull();
  } finally {
    slot.unmount();
  }
});
test("visible panel reads twice in 61 seconds and coalesces a burst of signals", async () => {
  vi.useFakeTimers();
  const { slot, rpc } = mount();
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61000);
    });
    expect(rpc.overview).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 50; i++) await slot.emitRealtime("initiatives-changed", { projectId: "p" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(rpc.overview).toHaveBeenCalledTimes(3);
  } finally {
    slot.unmount();
  }
});
test("the rail lists Initiatives beside the first one's panel and navigates on pick", async () => {
  const { slot, rpc } = mount(overview, "");
  try {
    await slot.findByRole("heading", { name: "Adventure" });
    const rail = slot.getByRole("navigation", { name: "Initiatives" });
    expect(rail.closest("[data-picked]")).toBeNull();
    // The first Initiative shows, but nothing is picked yet.
    expect(rail.querySelectorAll("button[aria-current]")).toHaveLength(0);
    expect(rail.textContent).toContain("Paused · 1 working");
    expect(rpc.overview).toHaveBeenCalledWith({ projectId: "p", detail: "full" });
    fireEvent.click(slot.getByText("Quest"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", options: { subPath: "q" } });
  } finally {
    slot.unmount();
  }
});
test("the Threads tab lists the coordinator, workers newest first and discussions, with live status", async () => {
  const { slot, rpc } = mount();
  try {
    fireEvent.keyDown(await slot.findByRole("tab", { name: "Overview" }), { key: "ArrowRight" });
    expect(document.activeElement).toBe(slot.getByRole("tab", { name: "Threads", selected: true }));
    expect(slot.getByText(/3 retired workers/)).toBeTruthy();
    const workers = await slot.findByRole("region", { name: "Workers" });
    expect(Array.from(workers.querySelectorAll("button[title], button:not([aria-label])")).map((b) => b.textContent))
      .toEqual(["W2Panel polishWorking", "W1Old workerIdle"]);
    const talk = slot.getByRole("region", { name: "Discussions" }).textContent;
    expect(talk).toContain("Kickoff chat");
    expect(talk).not.toContain("Review W2");
    expect(talk).not.toContain("Archived helper");
    expect(talk).not.toContain("Lead helper");
    expect(talk).not.toContain("Old review");
    expect(slot.getByText("4 threads")).toBeTruthy();
    expect(slot.getByRole("region", { name: "Coordinator" }).textContent).toContain("G1");
    fireEvent.click(slot.getByText("Panel polish"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "w2" });
    fireEvent.click(slot.getByLabelText("Child threads of Panel polish"));
    fireEvent.click(await slot.findByText("Helper"));
    expect(rpc.childPage).toHaveBeenCalledWith({ projectId: "p", threadId: "w2", offset: 0 });
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toThread", threadId: "c1" });
    fireEvent.click(slot.getByText("Next"));
    await slot.findByText("Second page");
    fireEvent.click(slot.getByText("Previous"));
    await slot.findByText("Helper");
    fireEvent.click(slot.getByText("New thread"));
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", options: { subPath: "p/compose" } });
  } finally {
    slot.unmount();
  }
});
test("tasks open by priority, switch filters, search and close or reopen inline", async () => {
  const tasks = ["done", "blocked", "in_progress", "cancelled", ...Array(8).fill("planned")].map((status, i) =>
    ({ num: i+1, status, title: "Task " + (i+1), summary: "", progress: i === 1 ? "Waiting for review" : null }));
  const { slot, rpc } = mount({ ...overview, tasks });
  try {
    await slot.findByText("Open (10)");
    expect(slot.queryByText("Task 1")).toBeNull();
    expect(slot.getAllByText(/^Task \d+$/).slice(0,3).map(e => e.textContent)).toEqual(["Task 3", "Task 2", "Task 12"]);
    fireEvent.change(slot.getByLabelText("Search tasks"), { target: { value: "T12" } });
    expect(slot.getAllByText(/^Task \d+$/)).toHaveLength(1);
    fireEvent.click(slot.getByText("Blocked (1)"));
    expect(slot.getByText("Waiting for review")).toBeTruthy();
    fireEvent.click(slot.getByText("Done"));
    await waitFor(() => expect(rpc.command).toHaveBeenCalledWith({ projectId: "p", command: { tool: "task", action: "close", task: "T2" } }));
    fireEvent.click(slot.getByText("Done (2)"));
    fireEvent.click(slot.getAllByText("Reopen")[0]);
    await waitFor(() => expect(rpc.command).toHaveBeenCalledWith({ projectId: "p", command: { tool: "task", action: "reopen", task: "T1" } }));
    fireEvent.click(slot.getByText("All (12)"));
    expect(slot.getAllByText(/^Task \d+$/)).toHaveLength(12);
  } finally { slot.unmount(); }
});
