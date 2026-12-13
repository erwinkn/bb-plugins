import { CACHE_VERSION, STORAGE_KEY } from "../lib/query";
import type { ExperimentalSidebarNavigationItem, PluginSidebarThread } from "@get-bb/plugin-sdk/app";

export const inboxItem: ExperimentalSidebarNavigationItem = {
  id: "questions/inbox",
  label: "Inbox",
  icon: { kind: "plugin", pluginId: "questions", icon: "Inbox" },
  action: { kind: "open-plugin-panel", pluginId: "questions", panelId: "inbox" },
  isVisible: false,
  isDisabled: false,
  isLoading: false,
  pluginId: "questions",
  shortcut: null,
  badge: { count: 2, label: "2 unanswered questions", tone: "critical" },
};

// dnd-kit mounts a visually-hidden aria-live="assertive" role="status" region
// for drag announcements; the sidebar's own status elements never set
// aria-live, so this picks the user-visible message.
export function visibleStatus(slot: {
  getAllByRole(role: string): HTMLElement[];
}): HTMLElement | undefined {
  return slot
    .getAllByRole("status")
    .find((element) => !element.hasAttribute("aria-live"));
}

export function thread(
  overrides: Partial<PluginSidebarThread> = {},
): PluginSidebarThread {
  return {
    id: "thread-1",
    projectId: "project-1",
    title: "Test thread",
    titleFallback: null,
    parentThreadId: null,
    lifecycleOwnerThreadId: null,
    parentNotifications: "auto",
    sourceThreadId: null,
    status: "idle",
    runtimeStatus: "idle",
    queuedWork: "none",
    pinnedAt: null,
    pinSortKey: null,
    isHidden: false,
    archivedAt: null,
    displayTitle: overrides.title ?? "Test thread",
    href: `/projects/${overrides.projectId ?? "project-1"}/threads/${overrides.id ?? "thread-1"}`,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: "codex",
    hasPendingInteraction: false,
    activity: {
      workflows: 0,
      backgroundAgents: 0,
      backgroundCommands: 0,
      planMode: 0,
    },
    indicator: "none",
    indicatorLabel: null,
    isUnread: false,
    isPinned: false,
    isArchived: false,
    environment: null,
    host: null,
    createdAt: 100,
    updatedAt: 100,
    lastReadAt: 100,
    // A turn finishing stamps both; a fixture's `updatedAt` is its activity.
    latestAttentionAt: overrides.updatedAt ?? 100,
    ...overrides,
  };
}

/**
 * Stores query data as a page would have persisted it, for the next mount to
 * restore: each entry is a query key and its data, read `ageMs` ago.
 */
export function seedQueryCache(entries: [readonly unknown[], unknown][], ageMs = 60_000) {
  const at = Date.now() - ageMs;
  window.localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      buster: CACHE_VERSION,
      timestamp: Date.now(),
      clientState: {
        mutations: [],
        queries: entries.map(([queryKey, data]) => ({
          queryKey,
          queryHash: JSON.stringify(queryKey),
          state: {
            data,
            dataUpdateCount: 1,
            dataUpdatedAt: at,
            error: null,
            errorUpdateCount: 0,
            errorUpdatedAt: 0,
            fetchFailureCount: 0,
            fetchFailureReason: null,
            fetchMeta: null,
            isInvalidated: false,
            status: "success",
            fetchStatus: "idle",
          },
        })),
      },
    }),
  );
}

/** The persisted query entries, by root key; empty without a stored cache. */
export function persistedQueries(): Record<string, unknown[]> {
  const raw = window.localStorage.getItem(STORAGE_KEY);
  const out: Record<string, unknown[]> = {};
  if (!raw) return out;
  for (const query of JSON.parse(raw).clientState.queries as { queryKey: string[]; state: { data: unknown } }[])
    (out[query.queryKey[0]!] ??= []).push(query.state.data);
  return out;
}
