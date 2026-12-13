import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { useEffect, useRef } from "react";

import type { TreeNode } from "../lib/tree";
import { humanSize } from "../shared/files";
import { cn, fileStyle, shortDate } from "./kit";

/** How long a pointer rests on a file before its content is prefetched: a passing pointer reads nothing. */
export const PREFETCH_DWELL_MS = 150;

export function TreeView({
  nodes,
  selected,
  folder,
  expanded,
  filter,
  onToggle,
  onOpen,
  onPrefetch,
}: {
  nodes: TreeNode[];
  selected: string | null;
  folder: string;
  expanded: Set<string>;
  filter: { visible: Set<string>; open: Set<string> } | null;
  onToggle: (path: string) => void;
  onOpen: (path: string) => void;
  onPrefetch: (path: string) => void;
}) {
  const dwell = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(dwell.current), []);
  const hover = (path: string | null) => {
    clearTimeout(dwell.current);
    if (path) dwell.current = setTimeout(() => onPrefetch(path), PREFETCH_DWELL_MS);
  };

  const rows = (list: TreeNode[], depth: number): React.ReactNode[] =>
    list.flatMap((node) => {
      const { entry } = node;
      if (filter && !filter.visible.has(entry.path)) return [];
      const isDir = entry.kind === "dir";
      const open = isDir && (filter ? filter.open.has(entry.path) : expanded.has(entry.path));
      const { icon, tint } = fileStyle(entry.path, entry.kind, open);
      const active = isDir ? folder === entry.path && !selected : selected === entry.path;
      const row = (
        <button
          key={entry.path}
          type="button"
          role="treeitem"
          aria-level={depth + 1}
          aria-expanded={isDir ? open : undefined}
          aria-selected={active}
          data-path={entry.path}
          title={entry.title ? `${entry.path}\n${entry.title}` : entry.path}
          onClick={() => {
            clearTimeout(dwell.current);
            if (isDir) onToggle(entry.path);
            else onOpen(entry.path);
          }}
          onPointerEnter={() => !isDir && hover(entry.path)}
          onPointerLeave={() => hover(null)}
          onFocus={() => !isDir && onPrefetch(entry.path)}
          style={{ paddingLeft: 6 + depth * 14 }}
          className={cn(
            "group flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md pr-2 text-left text-[13px] transition-colors",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            active ? "bg-accent text-accent-foreground" : "text-foreground/90 hover:bg-accent/60",
          )}
        >
          <span className="flex w-3.5 shrink-0 justify-center text-muted-foreground">
            {isDir && <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3" aria-hidden />}
          </span>
          <Icon name={icon} className={cn("size-3.5 shrink-0", tint)} aria-hidden />
          <span className="min-w-0 flex-1 truncate">{node.name}</span>
          {!isDir && (
            <span className="hidden shrink-0 text-[11px] tabular-nums text-muted-foreground/70 group-hover:inline">
              {humanSize(entry.size)} · {shortDate(entry.mtimeMs)}
            </span>
          )}
        </button>
      );
      return open ? [row, ...rows(node.children, depth + 1)] : [row];
    });

  return (
    <div role="tree" aria-label="Files" className="flex flex-col gap-px px-1.5">
      {rows(nodes, 0)}
    </div>
  );
}
