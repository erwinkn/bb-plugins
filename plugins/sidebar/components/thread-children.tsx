import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { HostIcon } from "../lib/host-icon";
import {
  CHILD_PAGE_SIZE,
  MAX_NESTING_DEPTH,
  containsThread,
  flattenDescendants,
  familyStatus,
  type ThreadNode,
} from "../lib/thread-tree";

export function useThreadChildren({
  node,
  parentTitle,
  depth,
  activeThreadId,
  renderRow,
  compact,
  expandSignal = 0,
}: {
  compact: boolean;
  node: ThreadNode;
  parentTitle: string;
  depth: number;
  activeThreadId: string | null;
  renderRow: (node: ThreadNode, depth: number) => ReactNode;
  /**
   * Bumped by a drag dwell on this parent (bb expands the hovered thread's
   * children after the same delay). Only the rising edge expands; Show less
   * still collapses afterwards.
   */
  expandSignal?: number;
}) {
  const id = useId();
  const [limit, setLimit] = useState(CHILD_PAGE_SIZE);
  const [closed, setClosed] = useState(true);
  const lastExpandSignal = useRef(expandSignal);
  useEffect(() => {
    if (expandSignal === lastExpandSignal.current) return;
    lastExpandSignal.current = expandSignal;
    setClosed(false);
    setLimit(Number.MAX_SAFE_INTEGER);
  }, [expandSignal]);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => setDismissed(null), [activeThreadId]);
  const nodes = node.children;
  if (!nodes.length) return { status: node.status, children: null };
  const flat = depth === MAX_NESTING_DEPTH;
  const relationship = flat ? "descendants" : "children";
  const items = flat ? flattenDescendants(nodes) : nodes;
  const noun =
    items.length === 1 ? (flat ? "descendant" : "child") : relationship;
  // Opening a thread outside the sidebar must not leave its row hidden.
  // Include its path without also mounting every preceding sibling.
  const activeIndex = items.findIndex((node) =>
    containsThread(node, activeThreadId),
  );
  // An automatic reveal lasts only while this path is active. Keep explicit
  // opens across navigation and allow the user to close the selected path.
  const folded = closed && (activeIndex < 0 || dismissed === activeThreadId);
  const shown = folded
    ? []
    : items.filter((_, index) => index < limit || index === activeIndex);
  const remaining = items.length - shown.length;
  const expanded = limit > CHILD_PAGE_SIZE && items.length > CHILD_PAGE_SIZE;
  const buttonClass =
    "flex min-h-8 items-center gap-2 rounded px-2 text-xs text-[var(--subtle-foreground)] outline-none hover:bg-accent hover:text-foreground active:bg-accent focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11";
  const collapse = () => setLimit(CHILD_PAGE_SIZE);
  // Include workers on later pages, but leave visible subtrees to their own rows.
  const hidden = folded ? items : items.filter((_, index) => index >= limit && index !== activeIndex);
  // Pins reserve the status slot beside the age so the toggle stays put
  // when expanding a worker moves the spinner from parent to child.
  const pinned = node.thread.isPinned;
  const inset = compact ? (pinned ? "right-16" : "right-10") : "right-[4.25rem]";
  const visibility = pinned && folded
    ? "pointer-fine:opacity-0 pointer-fine:group-hover/pin:opacity-100 pointer-fine:focus-visible:opacity-100"
    : "";
  const children = (
    <>
      <button
        type="button"
        aria-controls={id}
        aria-expanded={!folded}
        aria-label={`${folded ? "Show" : "Hide"} ${items.length} ${noun} of ${parentTitle}`}
        className={`absolute ${inset} ${visibility} top-1 flex h-6 ${pinned ? "w-6" : "w-8"} items-center justify-center gap-0.5 rounded text-[11px] tabular-nums text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring`}
        onClick={() => {
          setClosed(!folded);
          setDismissed(folded ? null : activeThreadId);
        }}
      >
        <HostIcon
          name="ChevronDown"
          className={`${pinned ? "size-3.5" : "size-3"} shrink-0 ${folded ? "-rotate-90" : ""}`}
        />
        {!pinned && items.length}
      </button>
      <ul
        hidden={folded}
        id={id}
        data-thread-children-depth={depth}
        aria-label={`${flat ? "Descendants" : "Children"} of ${parentTitle}`}
        className="m-0 list-none p-0"
      >
        {shown.map((node) => renderRow(node, depth))}
        {!folded && (remaining > 0 || expanded) && (
          <li
            className="flex flex-wrap items-center gap-x-1"
            style={{ paddingLeft: `${1.25 + (depth - 1) * 1.5}rem` }}
          >
            <button
              type="button"
              aria-controls={id}
              aria-expanded={expanded}
              aria-label={
                remaining > 0
                  ? `Show more ${relationship} of ${parentTitle}, ${remaining} hidden`
                  : `Show fewer ${relationship} of ${parentTitle}`
              }
              className={buttonClass}
              onClick={
                remaining > 0
                  ? () => setLimit((value) => value + CHILD_PAGE_SIZE)
                  : collapse
              }
            >
              {remaining > 0 ? "Show more" : "Show less"}
              {remaining > 0 && <span aria-hidden="true">· {remaining}</span>}
            </button>
            {remaining > 0 && expanded && (
              <button
                type="button"
                aria-label={`Show fewer ${relationship} of ${parentTitle}`}
                aria-controls={id}
                className={buttonClass}
                onClick={(event) => {
                  // This secondary control disappears after collapsing.
                  (
                    event.currentTarget
                      .previousElementSibling as HTMLButtonElement
                  )?.focus();
                  collapse();
                }}
              >
                Show less
              </button>
            )}
          </li>
        )}
      </ul>
    </>
  );
  return { status: familyStatus(node, hidden), children };
}
