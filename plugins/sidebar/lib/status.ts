import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

export type Status = "attention" | "unread" | "working" | "draft" | "done";
export const STATUS_LABEL: Record<Status, string> = {
  attention: "Needs Attention",
  unread: "Unread",
  working: "Working",
  draft: "Draft",
  done: "Done",
};
const WORK_INDICATORS = new Set([
  "runtime",
  "background-agent",
  "background-command",
  "workflow",
  "plan-mode",
  "working-draft",
]);

// Unread replies outrank live work so new messages are not hidden by
// running turns or background subagents.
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
  if (thread.isUnread || thread.indicator === "unread-success") return "unread";
  if (
    WORK_INDICATORS.has(thread.indicator) ||
    Object.values(thread.activity).some((count) => count > 0)
  )
    return "working";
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

export function compareThreads(
  a: PluginSidebarThread,
  b: PluginSidebarThread,
  pinRank?: ReadonlyMap<string, number>,
): number {
  // BB's pinSortKey can change independently of the sidebar's saved order.
  if (a.isPinned && b.isPinned) {
    return (
      (pinRank?.get(a.id) ?? Infinity) - (pinRank?.get(b.id) ?? Infinity) ||
      (a.pinnedAt ?? Infinity) - (b.pinnedAt ?? Infinity) ||
      a.createdAt - b.createdAt ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
  }
  return (
    Number(b.isPinned) - Number(a.isPinned) ||
    activityAt(b) - activityAt(a) ||
    a.id.localeCompare(b.id)
  );
}
