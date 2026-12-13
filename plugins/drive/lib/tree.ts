import type { DriveEntry } from "../shared/contract";
import { parentOf } from "../shared/files";

export type TreeNode = { name: string; entry: DriveEntry; children: TreeNode[] };

/** Nests a listing (parents before children, folders first) into a tree. An orphan lands at the top. */
export function buildTree(entries: DriveEntry[]): TreeNode[] {
  const top: TreeNode[] = [];
  const dirs = new Map<string, TreeNode>();
  for (const entry of entries) {
    const node: TreeNode = { name: entry.path.slice(entry.path.lastIndexOf("/") + 1), entry, children: [] };
    if (entry.kind === "dir") dirs.set(entry.path, node);
    (dirs.get(parentOf(entry.path))?.children ?? top).push(node);
  }
  return top;
}

/** Every folder above `path`, nearest last: "a/b/c.md" → ["a", "a/b"]. */
export function ancestors(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

/**
 * The entries a search shows: those whose path or heading contains every word of the query, and
 * the folders above them, which open. Null for a blank query: everything shows.
 */
export function filterEntries(entries: DriveEntry[], query: string): { visible: Set<string>; open: Set<string> } | null {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (!words.length) return null;
  const visible = new Set<string>();
  const open = new Set<string>();
  for (const entry of entries) {
    const haystack = `${entry.path} ${entry.title ?? ""}`.toLowerCase();
    if (!words.every((word) => haystack.includes(word))) continue;
    visible.add(entry.path);
    for (const dir of ancestors(entry.path)) {
      visible.add(dir);
      open.add(dir);
    }
  }
  return { visible, open };
}
