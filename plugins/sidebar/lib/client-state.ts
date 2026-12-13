import { useSidebarThreadDraftIds } from "@get-bb/plugin-sdk/app";
import { useMemo, useSyncExternalStore } from "react";
import {
  STATUSES,
  type Status,
  type SortBy,
  type SortDirection,
} from "./status";

/** Grouping and order of the thread list, local to this client. */
export interface ThreadListing {
  groupBy: "none" | "status" | "project";
  sortBy: SortBy;
  sortDirection: SortDirection;
}

export interface ClientState {
  listing: ThreadListing;
  hidden: Status[];
  /** Opt in to listing Initiative members alongside regular threads. */
  showInitiativeThreads: boolean;
  showArchives: boolean;
  showSnoozed: boolean;
  collapsed: string[];
  drafts: string[];
  expandedArchives: string[];
}
/**
 * Local-storage key of this client's state. Fields of removed features (the
 * view switch's `mode`, `spaceId`, the Adventures picker's `selected` and
 * `workerListing`, the folded Other threads entry) may linger in it; parsing
 * drops them.
 */
const KEY = "bb-plugin-sidebar:v1";
const DISPLAY_VERSION = 3;
export const DEFAULT_LISTING: ThreadListing = {
  groupBy: "project",
  sortBy: "updated",
  sortDirection: "descending",
};
const DEFAULT: ClientState = {
  listing: DEFAULT_LISTING,
  hidden: [],
  showInitiativeThreads: false,
  showArchives: false,
  showSnoozed: true,
  collapsed: [],
  drafts: [],
  expandedArchives: [],
};
const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? [...new Set(value.filter((v): v is string => typeof v === "string"))]
    : [];

function parseListing(value: unknown): ThreadListing {
  if (!value || typeof value !== "object") return DEFAULT_LISTING;
  const listing = value as Record<string, unknown>;
  return {
    groupBy:
      listing.groupBy === "status" || listing.groupBy === "none"
        ? listing.groupBy
        : DEFAULT_LISTING.groupBy,
    sortBy: listing.sortBy === "created" ? "created" : "updated",
    sortDirection:
      listing.sortDirection === "ascending" ? "ascending" : "descending",
  };
}

export function parseState(raw: string | null): ClientState {
  try {
    const value = JSON.parse(raw ?? "null");
    if (!value || typeof value !== "object") return DEFAULT;
    // Older clients saved both defaults on every write, including draft edits.
    // Migrate the old pair together. Preserve other grouping and sort choices.
    const legacy = !value.displayVersion || value.displayVersion < 2;
    const listing = parseListing(value.listing ?? value.initiativesListing);
    if (legacy && value.showInitiativeThreads === false && listing.groupBy === "none")
      listing.groupBy = DEFAULT_LISTING.groupBy;
    return {
      listing,
      hidden: strings(value.hidden).filter((s): s is Status =>
        STATUSES.includes(s as Status),
      ),
      // v2 wrote true by default, even on unrelated draft edits.
      showInitiativeThreads: value.displayVersion === DISPLAY_VERSION && value.showInitiativeThreads === true,
      showArchives: value.showArchives === true,
      showSnoozed: value.showSnoozed !== false,
      collapsed: strings(value.collapsed).filter((key) => key !== "other-threads"),
      expandedArchives: strings(value.expandedArchives),
      drafts: strings(value.drafts).filter(
        (key) => key.startsWith("thread:") || key.startsWith("new:"),
      ),
    };
  } catch {
    return DEFAULT;
  }
}
function readState(fallback = DEFAULT): ClientState {
  try {
    return parseState(window.localStorage.getItem(KEY));
  } catch {
    return fallback;
  }
}
let state = readState();
let pendingWrite = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());
function onStorage(event: StorageEvent) {
  if (event.key === KEY || event.key === null) {
    // A failed write leaves this tab's snapshot ahead of storage. Do not
    // discard it in response to another tab; retry on the next local update.
    if (pendingWrite) return;
    state = readState(state);
    emit();
  }
}
function subscribe(listener: () => void) {
  if (!listeners.size) window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener("storage", onStorage);
  };
}
export function useClientState() {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => DEFAULT,
  );
}

export function useDraftKeys(projectDrafts: string[]) {
  const threadIds = useSidebarThreadDraftIds();
  return useMemo(() => [
    ...projectDrafts.filter(key => key.startsWith("new:")),
    ...Array.from(threadIds, id => `thread:${id}`),
  ], [projectDrafts, threadIds]);
}
export function updateState(change: (current: ClientState) => ClientState) {
  // Merge with the last stored state so another window's flags are preserved.
  let current = state;
  if (!pendingWrite) {
    try {
      const raw = window.localStorage.getItem(KEY);
      if (raw !== null) current = parseState(raw);
    } catch {
      /* Memory-only mode. */
    }
  }
  const next = change(current);
  const serialized = JSON.stringify(next);
  const changed = serialized !== JSON.stringify(state);
  // Compare with both baselines. A stale in-memory snapshot can match next
  // even though the persisted value needs to change.
  if (!changed && serialized === JSON.stringify(current) && !pendingWrite)
    return;
  state = next;
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ ...next, displayVersion: DISPLAY_VERSION }));
    pendingWrite = false;
  } catch {
    pendingWrite = true;
  }
  if (changed) emit();
}
export function recordDraft(key: string, present: boolean) {
  updateState((current) => ({
    ...current,
    drafts: present
      ? [...new Set([...current.drafts, key])]
      : current.drafts.filter((id) => id !== key),
  }));
}
export function toggleValue<T>(values: T[], value: T): T[] {
  return values.includes(value)
    ? values.filter((item) => item !== value)
    : [...values, value];
}
