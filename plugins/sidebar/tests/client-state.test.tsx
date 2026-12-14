// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  parseState,
  updateState,
  useClientState,
} from "../lib/client-state";

const KEY = "bb-plugin-sidebar:v1";
const storage = window.localStorage;

beforeEach(() => {
  storage.clear();
  updateState(() => parseState(null));
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  updateState(() => parseState(null));
});

describe("client state persistence", () => {
  it("hides archives by default and accepts only a boolean setting", () => {
    expect(parseState(null).showArchives).toBe(false);
    expect(
      parseState(JSON.stringify({ showArchives: true })).showArchives,
    ).toBe(true);
    expect(
      parseState(JSON.stringify({ showArchives: "true" })).showArchives,
    ).toBe(false);
  });

  it("shows snoozed threads by default and accepts only a boolean setting", () => {
    expect(parseState(null).showSnoozed).toBe(true);
    expect(parseState(JSON.stringify({ showSnoozed: false })).showSnoozed).toBe(
      false,
    );
    expect(
      parseState(JSON.stringify({ showSnoozed: "false" })).showSnoozed,
    ).toBe(true);
  });

  it("keeps consecutive updates when reads work but writes fail", () => {
    storage.setItem(KEY, JSON.stringify(parseState(null)));
    const { result } = renderHook(useClientState);
    const write = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("Full", "QuotaExceededError");
      });
    act(() => {
      updateState(state => ({ ...state, showArchives: true }));
      updateState(state => ({ ...state, showSnoozed: false }));
    });
    expect(result.current).toMatchObject({
      showArchives: true,
      showSnoozed: false,
    });
    // A remote event must not replace the unsaved local snapshot.
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: KEY })));
    expect(result.current).toMatchObject({
      showArchives: true,
      showSnoozed: false,
    });
    write.mockRestore();
    // Even an unchanged update retries persistence once storage recovers.
    act(() => updateState((state) => state));
    expect(JSON.parse(storage.getItem(KEY)!)).toMatchObject({
      showArchives: true,
      showSnoozed: false,
    });
    storage.setItem(
      KEY,
      JSON.stringify({
        ...result.current,
        showArchives: false,
      }),
    );
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: KEY })));
    expect(result.current.showArchives).toBe(false);
  });

  it("writes a toggle that matches stale memory but differs from storage", () => {
    const { result } = renderHook(useClientState);
    storage.setItem(
      KEY,
      JSON.stringify({
        ...parseState(null),
        showArchives: true,
      }),
    );
    act(() =>
      updateState((state) => ({
        ...state,
        showArchives: !state.showArchives,
      })),
    );
    expect(result.current.showArchives).toBe(false);
    expect(JSON.parse(storage.getItem(KEY)!).showArchives).toBe(false);
  });

  it("does not reset preferences when a storage event arrives while reads fail", () => {
    const { result } = renderHook(useClientState);
    act(() => updateState(state => ({ ...state, showArchives: true })));
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("Blocked");
    });
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: KEY })));
    expect(result.current.showArchives).toBe(true);
  });
});
