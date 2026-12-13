import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import {
  compareThreads,
  type SortBy,
  type SortDirection,
  type Status,
} from "./status";

export interface ThreadNode {
  thread: PluginSidebarThread;
  status: Status;
  children: ThreadNode[];
}

export const CHILD_PAGE_SIZE = 3;
export const MAX_NESTING_DEPTH = 2;

// Pin ownership extends through every available descendant, before filters.
export function pinnedThreadIds(
  rows: { thread: PluginSidebarThread }[],
): Set<string> {
  const children = new Map<string, string[]>();
  const pending: string[] = [];
  for (const { thread } of rows) {
    if (thread.isPinned) pending.push(thread.id);
    if (thread.parentThreadId) {
      const siblings = children.get(thread.parentThreadId) ?? [];
      siblings.push(thread.id);
      children.set(thread.parentThreadId, siblings);
    }
  }
  const ids = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (ids.has(id)) continue;
    ids.add(id);
    for (const child of children.get(id) ?? []) pending.push(child);
  }
  return ids;
}

// Preserve family order and true parentThreadId, but stop adding visual levels.
export function flattenDescendants(nodes: ThreadNode[]): ThreadNode[] {
  const result: ThreadNode[] = [];
  const pending = [...nodes].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    result.push({ ...node, children: [] });
    for (let i = node.children.length - 1; i >= 0; i--) {
      pending.push(node.children[i]);
    }
  }
  return result;
}

export function containsThread(node: ThreadNode, id: string | null): boolean {
  if (!id) return false;
  const pending = [node];
  while (pending.length) {
    const current = pending.pop()!;
    if (current.thread.id === id) return true;
    for (const child of current.children) pending.push(child);
  }
  return false;
}

// Build after visibility filtering: a missing or hidden parent must not hide a
// visible child. Sorting applies to roots and siblings, never across a family.
export function buildThreadTree(
  rows: { thread: PluginSidebarThread; status: Status }[],
  sortBy: SortBy,
  direction: SortDirection = "descending",
  { pinsAsRoots = false, pinOrder }: {
    pinsAsRoots?: boolean;
    pinOrder?: readonly string[];
  } = {},
): ThreadNode[] {
  const nodes = new Map<string, ThreadNode>(
    rows.map((row) => [row.thread.id, { ...row, children: [] }]),
  );
  const roots: ThreadNode[] = [];
  const attachedParents = new Map<string, string>();
  for (const node of nodes.values()) {
    const parent = pinsAsRoots && node.thread.isPinned ? undefined : nodes.get(node.thread.parentThreadId ?? "");
    let ancestor = parent?.thread.id;
    while (ancestor && ancestor !== node.thread.id) {
      ancestor = attachedParents.get(ancestor);
    }
    if (parent && ancestor !== node.thread.id) {
      parent.children.push(node);
      attachedParents.set(node.thread.id, parent.thread.id);
    } else {
      roots.push(node);
    }
  }
  const pinRank = pinOrder?.length
    ? new Map(pinOrder.map((id, index) => [id, index]))
    : undefined;
  const sort = (siblings: ThreadNode[]) => {
    siblings.sort((a, b) =>
      compareThreads(a.thread, b.thread, sortBy, direction, pinRank),
    );
    for (const node of siblings) sort(node.children);
  };
  sort(roots);
  return roots;
}

// A hidden worker's live work outranks an older unread reply. A draft belongs
// only to the thread it was written in.
const priority = { attention: 3, working: 2, unread: 1, draft: 0, done: 0 };
export function familyStatus(node: ThreadNode, children = node.children): Status {
  return children.reduce((highest, child) => {
    const next = familyStatus(child);
    return priority[next] > priority[highest] ? next : highest;
  }, node.status);
}

// A thread belongs to a family when it is a member or any ancestor is: a
// snooze hides children created after it too. Missing or archived ancestors
// end the walk.
export function familyMemberIds(
  threads: readonly PluginSidebarThread[],
  memberIds: ReadonlySet<string>,
): Set<string> {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const memo = new Map<string, boolean>();
  const visit = (thread: PluginSidebarThread): boolean => {
    const cached = memo.get(thread.id);
    if (cached !== undefined) return cached;
    memo.set(thread.id, false); // Cycle guard.
    const parent = thread.parentThreadId
      ? byId.get(thread.parentThreadId)
      : undefined;
    const member = memberIds.has(thread.id) || (parent ? visit(parent) : false);
    memo.set(thread.id, member);
    return member;
  };
  const members = new Set<string>();
  for (const thread of threads) if (visit(thread)) members.add(thread.id);
  return members;
}
