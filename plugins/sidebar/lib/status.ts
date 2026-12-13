import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

export const STATUSES = [
  "attention",
  "unread",
  "working",
  "draft",
  "done",
] as const;
export type Status = (typeof STATUSES)[number];
export type SortBy = "updated" | "created";
/** Newest first is the default; ascending shows the oldest thread first. */
export type SortDirection = "descending" | "ascending";
export const STATUS_LABEL: Record<Status, string> = {
  attention: "Needs Attention",
  unread: "Unread",
  working: "Working",
  draft: "Draft",
  done: "Done",
};
export const STATUS_HELP: Record<Status, string> = {
  attention:
    "A question or approval needs your answer, a run has an unread error, or a snooze ended and the thread has not been opened since.",
  unread: "A reply is ready and has not been read.",
  working: "An agent, command, workflow, or plan is running.",
  draft:
    "Unsent text or attachments in the composer.",
  done: "No current work, unread reply, pending input, or known draft. This does not confirm that the task is complete.",
};
const WORK_INDICATORS = new Set([
  "runtime",
  "background-agent",
  "background-command",
  "workflow",
  "plan-mode",
  "working-draft",
]);

// Display order and precedence are separate: work outranks an old unread flag.
// `woke` is the sidebar's own signal: a snooze ended and the thread has not
// been opened since, so it needs attention even without a host indicator.
export function statusOf(
  thread: PluginSidebarThread,
  hasDraft = false,
  woke = false,
): Status {
  if (
    woke ||
    thread.hasPendingInteraction ||
    thread.indicator === "waiting-for-input" ||
    thread.indicator === "unread-error"
  )
    return "attention";
  if (
    WORK_INDICATORS.has(thread.indicator) ||
    Object.values(thread.activity).some((count) => count > 0)
  )
    return "working";
  if (thread.isUnread || thread.indicator === "unread-success") return "unread";
  if (hasDraft || thread.indicator === "draft") return "draft";
  return "done";
}

/** The threads Mark all as read clears: the unread ones and those back from snooze. */
export function unreadIds(
  rows: readonly { thread: PluginSidebarThread }[],
  woke: ReadonlySet<string> | ReadonlyMap<string, unknown>,
): string[] {
  return rows
    .filter(({ thread }) => thread.isUnread || woke.has(thread.id))
    .map(({ thread }) => thread.id);
}

export function threadTitle(thread: Pick<PluginSidebarThread, "title" | "titleFallback">): string {
  return (
    thread.title?.trim() || thread.titleFallback?.trim() || "Untitled thread"
  );
}

/**
 * When a thread last saw activity. Reading, pinning or renaming a thread
 * bumps its `updatedAt`, so a thread opened while unread would jump to the
 * top; BB's attention stamp (a turn finishing, a run failing) is what its own
 * list sorts by, and reading leaves it alone. BB stamps attention only on
 * root threads, so a child keeps `updatedAt`, which its turns bump.
 */
export function activityAt(
  thread: Pick<PluginSidebarThread, "parentThreadId" | "latestAttentionAt" | "updatedAt">,
): number {
  return thread.parentThreadId === null
    ? thread.latestAttentionAt
    : thread.updatedAt;
}

/** The time a list sorted by `sortBy` orders and shows a thread by. */
export function sortTime(thread: PluginSidebarThread, sortBy: SortBy): number {
  return sortBy === "created" ? thread.createdAt : activityAt(thread);
}

export function compareThreads(
  a: PluginSidebarThread,
  b: PluginSidebarThread,
  sortBy: SortBy = "updated",
  direction: SortDirection = "descending",
): number {
  // reorderPinned changes only pinSortKey. BB's server orders keyed
  // pins by binary key, then binary thread ID, even when timestamps differ.
  if (a.isPinned && b.isPinned) {
    if (a.pinSortKey !== null && b.pinSortKey !== null) {
      if (a.pinSortKey !== b.pinSortKey) return a.pinSortKey < b.pinSortKey ? -1 : 1;
      return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
    }
    if (a.pinSortKey !== null) return -1;
    if (b.pinSortKey !== null) return 1;
    // Legacy pins without keys retain their most-recently-pinned order.
    if (a.pinnedAt !== b.pinnedAt) return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
  }
  const delta = sortTime(a, sortBy) - sortTime(b, sortBy);
  // Pins lead in both directions; only the date order flips.
  return (
    Number(b.isPinned) - Number(a.isPinned) ||
    (direction === "ascending" ? delta : -delta) ||
    a.id.localeCompare(b.id)
  );
}
