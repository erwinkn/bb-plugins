import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import type { TreeNode } from "../lib/tree";
import { humanSize } from "../shared/files";
import { FileName, cn, fileStyle, shortDate } from "./kit";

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

  const [focused, setFocused] = useState<string | null>(null);
  const rows: { node: TreeNode; depth: number; open: boolean }[] = [];
  const append = (nodes: TreeNode[], depth: number) => {
    for (const node of nodes) {
      const { path, kind } = node.entry;
      if (filter && !filter.visible.has(path)) continue;
      const open = kind === "dir" && (filter?.open ?? expanded).has(path);
      rows.push({ node, depth, open });
      if (open) append(node.children, depth + 1);
    }
  };
  append(nodes, 0);

  const cursor = rows.find((row) => row.node.entry.path === focused)
    ?? rows.find((row) => row.node.entry.path === (selected ?? folder))
    ?? rows[0];
  const navigate = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const row = rows[index]!;
    const { path, kind } = row.node.entry;
    let target: number;
    switch (event.key) {
      case "Home": target = 0; break;
      case "End": target = rows.length - 1; break;
      case "ArrowUp": target = index - 1; break;
      case "ArrowDown": target = index + 1; break;
      case "ArrowRight":
        if (kind !== "dir") return;
        if (!row.open) return onToggle(path);
        if (rows[index + 1]?.depth !== row.depth + 1) return;
        target = index + 1;
        break;
      case "ArrowLeft":
        if (row.open) return onToggle(path);
        target = index - 1;
        while (target >= 0 && rows[target]!.depth >= row.depth) target--;
        break;
      default: return;
    }
    event.preventDefault();
    const item = event.currentTarget.parentElement?.children.item(target);
    if (item instanceof HTMLElement) item.focus();
  };

  return (
    <div role="tree" aria-label="Files" className="flex flex-col gap-px px-1.5">
      {rows.map((row, index) => {
        const { node, depth, open } = row;
        const { entry } = node;
        const isDir = entry.kind === "dir";
        const { icon, tint } = fileStyle(entry.path, entry.kind, open);
        const active = isDir ? folder === entry.path && !selected : selected === entry.path;
        const details = isDir ? null : `${humanSize(entry.size)} · ${shortDate(entry.mtimeMs)}`;
        return (
          <button
            key={entry.path}
            type="button"
            role="treeitem"
            aria-label={node.name}
            aria-level={depth + 1}
            aria-expanded={isDir ? open : undefined}
            aria-selected={active}
            tabIndex={cursor === row ? 0 : -1}
            data-path={entry.path}
            title={[entry.path, entry.title, details].filter(Boolean).join("\n")}
            onClick={() => {
              clearTimeout(dwell.current);
              if (isDir) onToggle(entry.path);
              else onOpen(entry.path);
            }}
            onPointerEnter={() => !isDir && hover(entry.path)}
            onPointerLeave={() => hover(null)}
            onKeyDown={(event) => navigate(event, index)}
            onFocus={() => {
              setFocused(entry.path);
              if (!isDir) onPrefetch(entry.path);
            }}
            style={{ paddingLeft: 6 + Math.min(depth, 8) * 14 }}
            className={cn(
              "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md pr-2 text-left text-[13px] transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              active ? "bg-accent text-accent-foreground" : "text-foreground/90 hover:bg-accent/60",
            )}
          >
            <span className="flex w-3.5 shrink-0 justify-center text-muted-foreground">
              {isDir && <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3" aria-hidden />}
            </span>
            <Icon name={icon} className={cn("size-3.5 shrink-0", tint)} aria-hidden />
            <FileName name={node.name} />
          </button>
        );
      })}
    </div>
  );
}
