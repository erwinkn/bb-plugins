// @vitest-environment jsdom
import { act, fireEvent, waitFor } from "@testing-library/react";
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
Object.defineProperties(HTMLDialogElement.prototype, {
  showModal: {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = true;
    },
  },
  close: {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = false;
    },
  },
});
function mount() {
  const rpc = {
    overview: vi.fn(async () => overview),
    command: vi.fn(async () => ({})),
    prs: vi.fn(async () => ({ rows: [], errors: [], loading: false })),
    driveList: vi.fn(async () => ({ entries: [], root: "", truncated: false })),
    inventory: vi.fn(async () => []),
    defaults: vi.fn(async () => ({ coordinatorInstructions: "", workerInstructions: "", executionProfiles: "{}" })),
    draft: vi.fn(async () => ({ threadId: "draft" })),
  };
  return { slot: renderSlot(app.navPanels[0], { subPath: "p" }, { rpc }), rpc };
}
test("four tabs and a separate confirmation dialog", async () => {
  const { slot, rpc } = mount();
  try {
    await slot.findByText("Adventure");
    expect(slot.getAllByRole("tab").map((e) => e.textContent)).toEqual(["Overview", "PRs", "Drive", "Settings"]);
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
    expect(slot.getByRole("dialog", { name: "Replace Coordinator" }).closest(".menu")).toBeNull();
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
test("homepage filters initiatives and shows attention strip", async () => {
  const rpc = {
    tree: vi.fn(async () => ({
      version: 1,
      projects: [
        { id: "a", name: "Alpha", objective: "Ship API", paused: false, coordinatorThreadId: "c1", memberProjectIds: ["r1"], inFlight: 2, remaining: 3, opinions: 1, needsYou: 1, generation: 2, revisit: 0, appearance: { icon: "Zap", color: "blue" }, nodes: [], retired: 0 },
        { id: "b", name: "Beta", objective: "Retire batch", paused: true, coordinatorThreadId: "c2", memberProjectIds: ["r1"], inFlight: 0, remaining: 1, opinions: 0, needsYou: 0, generation: 1, revisit: 0, appearance: { icon: null, color: null }, nodes: [], retired: 0 },
      ],
    })),
    inventory: vi.fn(async () => [{ id: "r1", name: "acme/api" }]),
  };
  const slot = renderSlot(app.navPanels[0], { subPath: "" }, { rpc });
  try {
    await slot.findByText("Needs your input:");
    expect(slot.getByText("Beta")).toBeTruthy();
    fireEvent.click(slot.getByRole("radio", { name: /Paused/ }));
    expect(slot.queryByText("Ship API")).toBeNull();
    expect(slot.getByText("Retire batch")).toBeTruthy();
    fireEvent.click(slot.getByRole("radio", { name: /All/ }));
    fireEvent.change(slot.getByLabelText("Search initiatives"), { target: { value: "Alpha" } });
    expect(slot.queryByText("Retire batch")).toBeNull();
  } finally {
    slot.unmount();
  }
});
