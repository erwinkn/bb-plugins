// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot, type CapturedPluginApp, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import type { AccountSummary, PoolStatus, SignInFlow } from "../src/contract";

function makeAccount(overrides: Partial<AccountSummary> = {}): AccountSummary {
  return {
    id: "default",
    label: "Default",
    email: "a@example.com",
    managed: false,
    enabled: true,
    signedIn: true,
    exhausted: false,
    pinnedThreadCount: 2,
    createdAt: 1000,
    lastUsedAt: 2000,
    lastAssignedAt: 1500,
    observedAt: 2000,
    usage: {
      status: "ok",
      accountEmail: "a@example.com",
      fetchedAt: "2026-12-05T01:00:00.000Z",
      windows: [
        {
          id: "gemini-5h",
          label: "Gemini 5h",
          kind: "five-hour",
          group: "gemini",
          usedPercent: 18,
          resetsAt: "2026-12-05T05:00:00.000Z",
        },
        {
          id: "gemini-weekly",
          label: "Gemini 7d",
          kind: "weekly",
          group: "gemini",
          usedPercent: 42,
          resetsAt: "2026-12-10T00:00:00.000Z",
        },
      ],
    },
    ...overrides,
  };
}

const waitingFlow: SignInFlow = {
  id: "flow-1",
  mode: "add",
  accountId: "acct_2",
  label: "Work",
  phase: "waiting",
  authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=s",
  message: null,
  active: true,
};

let app: CapturedPluginApp;
let state: PoolStatus;
const slots: RenderedSlot[] = [];

function handlers() {
  return {
    status: async () => structuredClone(state),
    refreshUsage: async (raw: unknown) => {
      const input = (raw ?? {}) as { accountId?: string };
      for (const acct of state.accounts) {
        if (!input.accountId || acct.id === input.accountId) {
          if (acct.usage?.status === "ok" && acct.usage.windows[0]) {
            acct.usage.windows[0].usedPercent = 55;
          }
        }
      }
      return structuredClone(state);
    },
    signInStart: async (raw: unknown) => {
      const input = (raw ?? {}) as { accountId?: string; label?: string };
      state = {
        ...state,
        flow: {
          ...waitingFlow,
          mode: input.accountId ? "reauth" : "add",
          accountId: input.accountId ?? "acct_2",
          label: input.label ?? null,
        },
      };
      return structuredClone(state);
    },
    signInSubmit: async () => {
      state = {
        ...state,
        accounts: [
          ...state.accounts,
          makeAccount({
            id: "acct_2",
            label: "Work",
            email: "work@example.com",
            managed: true,
            pinnedThreadCount: 0,
            exhausted: true,
          }),
        ],
        flow: {
          id: "flow-1",
          mode: "add",
          accountId: "acct_2",
          label: "Work",
          phase: "succeeded",
          authorizationUrl: null,
          message: "Added work@example.com to the Antigravity pool.",
          active: false,
        },
      };
      return structuredClone(state);
    },
    signInCancel: async () => {
      state = { ...state, flow: null };
      return structuredClone(state);
    },
    updateAccount: async (raw: unknown) => {
      const input = raw as { accountId: string; label?: string; enabled?: boolean };
      state = {
        ...state,
        accounts: state.accounts.map((a) =>
          a.id === input.accountId
            ? {
                ...a,
                label: input.label !== undefined ? input.label : a.label,
                enabled: input.enabled !== undefined ? input.enabled : a.enabled,
              }
            : a,
        ),
      };
      return structuredClone(state);
    },
    removeAccount: async (raw: unknown) => {
      const input = raw as { accountId: string };
      state = {
        ...state,
        accounts: state.accounts.filter((a) => a.id !== input.accountId),
      };
      return structuredClone(state);
    },
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  state = {
    installed: true,
    accounts: [makeAccount()],
    flow: null,
  };
  app = await loadPluginApp(() => import("../app"));
});

afterEach(() => {
  for (const slot of slots.splice(0)) slot.unmount();
  cleanup();
  vi.useRealTimers();
});

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

async function mount() {
  const slot = renderSlot(app.settingsSections[0]!, {}, { rpc: handlers() });
  slots.push(slot);
  await advance(100);
  return slot;
}

const counts = (slot: RenderedSlot) => {
  const byMethod: Record<string, number> = {};
  for (const call of slot.inspection.rpcCalls) byMethod[call.method] = (byMethod[call.method] ?? 0) + 1;
  return byMethod;
};

describe("Antigravity multi-account Settings UI", () => {
  it("reads status once on mount and stays completely quiet while open (no polling)", async () => {
    const slot = await mount();
    expect(slot.getByText("1 account · 1 ready")).toBeTruthy();
    expect(slot.getByText("a@example.com")).toBeTruthy();
    expect(slot.getByText("2 threads")).toBeTruthy();
    expect(slot.getByText(/18% used/u)).toBeTruthy();
    expect(counts(slot)).toEqual({ status: 1 });

    await advance(10 * 60_000);
    expect(counts(slot)).toEqual({ status: 1 });
  });

  it("supports adding a second account with label, refreshing, disabling, and removing default account safely", async () => {
    const slot = await mount();

    // Refresh single account
    fireEvent.click(slot.getByText("Refresh"));
    await advance(100);
    expect(slot.getByText(/55% used/u)).toBeTruthy();
    expect(counts(slot)).toEqual({ status: 1, refreshUsage: 1 });

    // Add account flow
    fireEvent.click(slot.getByText("Add account"));
    await advance(50);
    fireEvent.change(slot.getByLabelText("Account label (optional)"), { target: { value: "Work" } });
    fireEvent.click(slot.getByText("Continue with Google"));
    await advance(100);
    expect(slot.getByText("Open sign-in page ↗")).toBeTruthy();

    fireEvent.change(slot.getByLabelText("Authorization code"), { target: { value: "4/code" } });
    fireEvent.click(slot.getByText("Sign in"));
    await advance(100);
    expect(slot.getByText("work@example.com")).toBeTruthy();
    expect(slot.getByText("Exhausted")).toBeTruthy();

    // Disable first account
    fireEvent.click(slot.getAllByText("Disable")[0]!);
    await advance(100);
    expect(slot.getByText("Disabled")).toBeTruthy();

    // Remove confirmation for default account explicitly notes disk files are kept
    fireEvent.click(slot.getAllByText("Remove")[0]!);
    await advance(50);
    expect(slot.getByText(/~\/\.gemini\/antigravity-cli on disk will be kept/u)).toBeTruthy();
    fireEvent.click(slot.getByText("Confirm remove"));
    await advance(100);
    expect(slot.queryByText("a@example.com")).toBeNull();
    expect(slot.getByText("work@example.com")).toBeTruthy();

    // Rename remaining account
    fireEvent.click(slot.getByText("Rename"));
    await advance(50);
    fireEvent.change(slot.getByLabelText("Rename Work"), { target: { value: "Ultra Pro" } });
    fireEvent.click(slot.getByText("Save"));
    await advance(100);
    expect(slot.getByText("Ultra Pro")).toBeTruthy();

    // Refresh all
    fireEvent.click(slot.getByText("Refresh all"));
    await advance(100);
    expect(counts(slot).refreshUsage).toBe(2);
  });

  it("shows install guidance when agy is not installed", async () => {
    state = { installed: false, accounts: [], flow: null };
    const slot = await mount();
    expect(slot.getByText("Install Antigravity CLI")).toBeTruthy();
  });

  it("excludes expired accounts from ready count and coalesces realtime signals without polling", async () => {
    state = {
      installed: true,
      accounts: [
        makeAccount({ id: "a1", label: "Ready", email: "ok@example.com" }),
        makeAccount({
          id: "a2",
          label: "ExpiredAcct",
          email: "exp@example.com",
          managed: true,
          usage: { status: "expired" },
        }),
      ],
      flow: null,
    };
    const slot = await mount();
    expect(slot.getByText("2 accounts · 1 ready")).toBeTruthy();
    expect(counts(slot)).toEqual({ status: 1 });

    // Burst of realtime signals coalesces into one status refresh
    state.accounts[0]!.label = "Updated via signal";
    await slot.emitRealtime("antigravity:changed", { at: 1 });
    await slot.emitRealtime("antigravity:changed", { at: 2 });
    await slot.emitRealtime("antigravity:changed", { at: 3 });
    await advance(300);
    expect(counts(slot)).toEqual({ status: 2 });
    expect(slot.getByText("Updated via signal")).toBeTruthy();
  });

  it("shows the verification box with open, copy, and refresh for an account Google must verify", async () => {
    const url = "https://accounts.google.com/v3/signin/continue?plt=abc";
    state.accounts = [
      makeAccount({
        id: "acct_2",
        label: "Second",
        email: "second@example.com",
        managed: true,
        usage: {
          status: "error",
          message:
            "Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.",
          verificationUrl: url,
        },
      }),
    ];
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const slot = await mount();

    expect(slot.getByText(/Eligibility check failed: Your current account is not eligible/u)).toBeTruthy();
    expect(slot.queryByText(/<link>/u)).toBeNull();
    const open = slot.getByText("Open verification ↗").closest("a")!;
    expect(open.getAttribute("href")).toBe(url);
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noreferrer noopener");
    expect(slot.getAllByText("second@example.com").length).toBeGreaterThan(0);

    fireEvent.click(slot.getByText("Copy link"));
    await advance(10);
    expect(writeText).toHaveBeenCalledWith(url);
    expect(slot.getByText("Copied")).toBeTruthy();
    await advance(2_000);
    expect(slot.getByText("Copy link")).toBeTruthy();

    // Refresh appears in the card header and in the verification box; both re-check usage.
    const refreshButtons = slot.getAllByText("Refresh");
    expect(refreshButtons).toHaveLength(2);
    fireEvent.click(refreshButtons[1]!);
    await advance(100);
    expect(counts(slot)).toEqual({ status: 1, refreshUsage: 1 });
  });

  it("falls back to a selectable link when the clipboard is unavailable, and never links unsafe URLs", async () => {
    state.accounts = [
      makeAccount({
        id: "a1",
        usage: { status: "error", message: "Verify first", verificationUrl: "https://accounts.google.com/x" },
      }),
      makeAccount({
        id: "a2",
        label: "Unsafe",
        email: "u@example.com",
        usage: { status: "error", message: "Unsafe link", verificationUrl: "javascript:alert(1)" },
      }),
    ];
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    const slot = await mount();

    expect(slot.getAllByText("Open verification ↗")).toHaveLength(1);
    expect(slot.getByText("Unsafe link")).toBeTruthy();
    fireEvent.click(slot.getByText("Copy link"));
    await advance(10);
    expect((slot.getByLabelText("Verification link") as HTMLInputElement).value).toBe(
      "https://accounts.google.com/x",
    );
  });
});
