// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot, type CapturedPluginApp, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import type { AccountSummary, PoolStatus, SignInFlow } from "../src/contract";

const NOW = Date.parse("2026-12-10T08:00:00.000Z");
const DAY = 86_400_000;
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A48603%2Foauth2callback&state=S";
const CALLBACK = "http://127.0.0.1:48603/oauth2callback?state=S&code=4/x";

function account(overrides: Partial<AccountSummary> = {}): AccountSummary {
  return {
    id: "default",
    label: "Default",
    fxHome: "/home/u/.fx",
    fxHomeDisplay: "~/.fx",
    managed: false,
    enabled: true,
    signedIn: true,
    auth: "ok",
    authMessage: null,
    checkedAt: NOW,
    lastSignedInAt: NOW - DAY,
    signedInAtEstimated: false,
    cooldownUntil: null,
    pinnedThreadCount: 2,
    createdAt: 1,
    lastAssignedAt: null,
    ...overrides,
  };
}

const waiting = (accountId: string, label: string): SignInFlow => ({
  id: `flow-${accountId}`,
  accountId,
  label,
  phase: "waiting",
  authorizationUrl: AUTH_URL,
  message: null,
  active: true,
});

let app: CapturedPluginApp;
let state: PoolStatus;
const slots: RenderedSlot[] = [];
const clone = () => structuredClone(state);

function handlers() {
  return {
    status: async () => clone(),
    refreshStatus: async () => clone(),
    addAccount: async (raw: unknown) => {
      const input = raw as { label: string; signIn?: boolean };
      const added = account({
        id: "acct_2",
        label: input.label,
        fxHome: "/data/profiles/acct_2",
        fxHomeDisplay: "~/.bb/plugins/provider-fx/profiles/acct_2",
        managed: true,
        signedIn: false,
        auth: "missing",
        lastSignedInAt: null,
        pinnedThreadCount: 0,
      });
      state = { ...state, accounts: [...state.accounts, added], flow: input.signIn ? waiting("acct_2", input.label) : null };
      return clone();
    },
    signInStart: async (raw: unknown) => {
      const { accountId } = raw as { accountId: string };
      const target = state.accounts.find((a) => a.id === accountId)!;
      state = { ...state, flow: waiting(accountId, target.label) };
      return clone();
    },
    signInSubmit: async (raw: unknown) => {
      const { flowId, callbackUrl } = raw as { flowId: string; callbackUrl: string };
      if (!callbackUrl.startsWith("http://127.0.0.1")) throw new Error("Paste the full address of the page Google redirected to.");
      const accountId = state.flow!.accountId;
      state = {
        ...state,
        accounts: state.accounts.map((a) =>
          a.id === accountId ? { ...a, signedIn: true, auth: "ok", lastSignedInAt: NOW } : a,
        ),
        flow: { ...state.flow!, id: flowId, phase: "succeeded", active: false, authorizationUrl: null, message: "Signed AI 2 in with Google." },
      };
      return clone();
    },
    signInCancel: async () => {
      state = { ...state, flow: null };
      return clone();
    },
    updateAccount: async (raw: unknown) => {
      const input = raw as { accountId: string; label?: string; enabled?: boolean };
      state = {
        ...state,
        accounts: state.accounts.map((a) =>
          a.id === input.accountId ? { ...a, label: input.label ?? a.label, enabled: input.enabled ?? a.enabled } : a,
        ),
      };
      return clone();
    },
    removeAccount: async (raw: unknown) => {
      const { accountId } = raw as { accountId: string };
      state = { ...state, accounts: state.accounts.filter((a) => a.id !== accountId) };
      return clone();
    },
  };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.resetModules();
  state = { installed: true, accounts: [account()], flow: null };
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

describe("fx Settings", () => {
  it("lists accounts with state, profile path, sign-in age and threads, and stays quiet while open", async () => {
    const slot = await mount();
    expect(slot.getByText("1 account · 1 ready")).toBeTruthy();
    expect(slot.getByText("Ready")).toBeTruthy();
    expect(slot.getByText("~/.fx")).toBeTruthy();
    expect(slot.getByText("Re-auth due in ~6d")).toBeTruthy();
    expect(slot.getByText("2 threads")).toBeTruthy();
    expect(slot.getByText("Re-authenticate")).toBeTruthy();
    expect(slot.queryByText("Remove")).toBeNull(); // the default account can only be disabled
    expect(slot.getByText(/No/u).textContent).toContain("customAgents");
    expect(counts(slot)).toEqual({ status: 1 });
    await advance(10 * 60_000);
    expect(counts(slot)).toEqual({ status: 1 });
  });

  it("shows Sign in needed, Cooldown and Disabled, and flags an old sign-in", async () => {
    state.accounts = [
      account({ id: "a", label: "Old", lastSignedInAt: NOW - 6.8 * DAY }),
      account({ id: "b", label: "Out", managed: true, signedIn: false, auth: "expired", authMessage: "The Google sign-in expired." }),
      account({ id: "c", label: "Hot", managed: true, cooldownUntil: NOW + 30 * 60_000 }),
      account({ id: "d", label: "Off", managed: true, enabled: false }),
    ];
    const slot = await mount();
    expect(slot.getByText("4 accounts · 1 ready")).toBeTruthy();
    expect(slot.getByText("Re-auth needed")).toBeTruthy();
    expect(slot.getAllByText("Sign in needed")).toHaveLength(2); // badge + age line
    expect(slot.getByText("The Google sign-in expired.")).toBeTruthy();
    expect(slot.getByText("Sign in")).toBeTruthy();
    expect(slot.getByText("Cooldown")).toBeTruthy();
    expect(slot.getByText(/Rate-limited: new turns use other accounts until/u).textContent).toContain("~30m");
    expect(slot.getByText("Disabled")).toBeTruthy();
    expect(slot.getByText("Enable")).toBeTruthy();
  });

  it("adds an account and completes its sign-in with Open, Copy and a pasted callback URL", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const slot = await mount();

    fireEvent.click(slot.getByText("Add account"));
    await advance(10);
    fireEvent.change(slot.getByLabelText("Account label"), { target: { value: "AI 2" } });
    fireEvent.click(slot.getByText("Add & sign in"));
    await advance(100);
    expect(counts(slot).addAccount).toBe(1);
    expect(slot.inspection.rpcCalls.find((c) => c.method === "addAccount")?.input).toEqual({ label: "AI 2", signIn: true });

    expect(slot.getByText("Sign “AI 2” in with Google")).toBeTruthy();
    const open = slot.getByText("Open in browser ↗").closest("a")!;
    expect(open.getAttribute("href")).toBe(AUTH_URL);
    expect(open.getAttribute("rel")).toBe("noreferrer noopener");
    fireEvent.click(slot.getByText("Copy URL"));
    await advance(10);
    expect(writeText).toHaveBeenCalledWith(AUTH_URL);
    expect(slot.getByText("Copied")).toBeTruthy();

    fireEvent.change(slot.getByLabelText("Callback URL"), { target: { value: "not a url" } });
    fireEvent.click(slot.getByText("Complete sign-in"));
    await advance(100);
    expect(slot.getByText(/Paste the full address/u)).toBeTruthy();

    fireEvent.change(slot.getByLabelText("Callback URL"), { target: { value: ` ${CALLBACK} ` } });
    fireEvent.click(slot.getByText("Complete sign-in"));
    await advance(100);
    expect(slot.inspection.rpcCalls.filter((c) => c.method === "signInSubmit").at(-1)?.input).toEqual({
      flowId: "flow-acct_2",
      callbackUrl: CALLBACK,
    });
    expect(slot.getByText("Signed AI 2 in with Google.")).toBeTruthy();
    expect(slot.queryByLabelText("Callback URL")).toBeNull();
    expect(slot.getByText("2 accounts · 2 ready")).toBeTruthy();
  });

  it("re-authenticates, cancels, renames, disables and removes", async () => {
    state.accounts.push(account({ id: "acct_2", label: "AI 2", managed: true, fxHomeDisplay: "~/p/acct_2" }));
    const slot = await mount();

    fireEvent.click(slot.getAllByText("Re-authenticate")[1]!);
    await advance(100);
    expect(slot.getByText("Sign “AI 2” in with Google")).toBeTruthy();
    fireEvent.click(slot.getByText("Cancel"));
    await advance(100);
    expect(slot.queryByText("Sign “AI 2” in with Google")).toBeNull();
    expect(counts(slot).signInCancel).toBe(1);

    fireEvent.click(slot.getAllByText("Rename")[1]!);
    await advance(10);
    fireEvent.change(slot.getByLabelText("Rename AI 2"), { target: { value: "Ultra B" } });
    fireEvent.click(slot.getByText("Save"));
    await advance(100);
    expect(slot.getByText("Ultra B")).toBeTruthy();

    fireEvent.click(slot.getAllByText("Disable")[1]!);
    await advance(100);
    expect(slot.getByText("Disabled")).toBeTruthy();

    fireEvent.click(slot.getByText("Remove"));
    await advance(10);
    fireEvent.click(slot.getByText("Confirm remove"));
    await advance(100);
    expect(slot.queryByText("Ultra B")).toBeNull();
  });

  // The SDK's test harness cannot drop the realtime connection, so the
  // reconnect refresh is not exercised here.
  it("coalesces realtime signals into one read", async () => {
    const slot = await mount();
    state.accounts[0]!.label = "Renamed elsewhere";
    await slot.emitRealtime("fx:changed", { at: 1 });
    await slot.emitRealtime("fx:changed", { at: 2 });
    await slot.emitRealtime("fx:changed", { at: 3 });
    await advance(300);
    expect(counts(slot)).toEqual({ status: 2 });
    expect(slot.getByText("Renamed elsewhere")).toBeTruthy();
  });

  it("hides the add form while a sign-in runs", async () => {
    const slot = await mount();
    fireEvent.click(slot.getByText("Add account"));
    await advance(10);
    expect(slot.getByLabelText("Account label")).toBeTruthy();
    fireEvent.click(slot.getByText("Re-authenticate"));
    await advance(100);
    expect(slot.getByText("Sign “Default” in with Google")).toBeTruthy();
    expect(slot.queryByLabelText("Account label")).toBeNull();
  });

  it("shows a cancel failure while fx is still starting", async () => {
    state.flow = { ...waiting("default", "Default"), phase: "starting", authorizationUrl: null, message: "Starting Google sign-in…" };
    const failing = renderSlot(app.settingsSections[0]!, {}, {
      rpc: {
        ...handlers(),
        signInCancel: async () => {
          throw new Error("fx did not stop");
        },
      },
    });
    slots.push(failing);
    await advance(100);
    expect(failing.getByText("Starting Google sign-in…")).toBeTruthy();
    fireEvent.click(failing.getByText("Cancel"));
    await advance(100);
    expect(failing.getByText("fx did not stop")).toBeTruthy();
  });

  it("shows install guidance when fx is missing", async () => {
    state = { installed: false, accounts: [], flow: null };
    const slot = await mount();
    expect(slot.getByText("Install fx")).toBeTruthy();
  });
});
