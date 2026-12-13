import {
  UrlLink,
  useBbNavigate,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { HostIcon } from "../lib/host-icon";
import { ProjectGlyph } from "./project-glyph";
import type { Initiative } from "../lib/project-tree-schema";
import { activityAt, statusOf } from "../lib/status";
import { relativeAge } from "../lib/time";
import { STATUS_COLOR_CLASS } from "./status-icon";

export function InitiativeRow({
  initiative,
  threads,
  activeThreadId,
  now,
  onNavigate,
}: {
  initiative: Initiative;
  threads: ReadonlyMap<string, PluginSidebarThread>;
  activeThreadId: string | null;
  now: number;
  onNavigate: () => void;
}) {
  const nav = useBbNavigate();
  const { id, name, coordinatorThreadId, appearance, nodes } = initiative;
  let attention = (initiative.needsYou ?? initiative.opinions) > 0;
  let working = initiative.inFlight > 0;
  let latest = 0;
  // The coordinator is a tree node too. Ignore retired generations and
  // missing threads rather than inventing a date for a new Initiative.
  for (const { threadId } of nodes) {
    const thread = threadId && threads.get(threadId);
    if (!thread) continue;
    const status = statusOf(thread);
    attention ||= status === "attention";
    working ||= status === "working";
    latest = Math.max(latest, activityAt(thread));
  }
  const coordinator = coordinatorThreadId
    ? threads.get(coordinatorThreadId)
    : undefined;
  const active =
    coordinatorThreadId !== null &&
    coordinatorThreadId === activeThreadId &&
    !coordinator?.isPinned;
  // toPluginPanel is scoped to the calling plugin, and sidebar activation
  // accepts no subpath. Link to the Initiatives panel's per-project route.
  const panel = `/plugins/initiatives/initiatives/${encodeURIComponent(id)}`;
  return (
    <li
      className={`group relative flex items-center rounded-lg ${active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"}`}
    >
      <UrlLink
        data-initiative={id}
        href={coordinator?.href ?? panel}
        aria-current={active ? "page" : undefined}
        onClick={(event) => {
          if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
            return;
          if (coordinatorThreadId) {
            event.preventDefault();
            nav.toThread(coordinatorThreadId);
          }
          onNavigate();
        }}
        className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-sm no-underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ProjectGlyph name={name} color={appearance?.color} />
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {(attention || working) && (
          <span
            role="img"
            aria-label={attention ? "Needs Attention" : "Working"}
            className={`size-1.5 shrink-0 rounded-full bg-current ${STATUS_COLOR_CLASS[attention ? "attention" : "working"]}`}
          />
        )}
        <span
          className={`w-8 shrink-0 text-right text-xs tabular-nums text-[var(--subtle-foreground)] ${coordinatorThreadId ? "pointer-fine:group-hover:invisible pointer-fine:group-focus-within:invisible" : ""}`}
        >
          {latest > 0 && (
            <time dateTime={new Date(latest).toISOString()}>
              {relativeAge(latest, now)}
            </time>
          )}
        </span>
      </UrlLink>
      {coordinatorThreadId && (
        <UrlLink
          href={panel}
          onClick={() => onNavigate()}
          title="Open Initiative panel"
          aria-label={`Open Initiative panel for ${name}`}
          className="absolute pointer-coarse:static right-1 flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--subtle-foreground)] opacity-0 pointer-coarse:opacity-100 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100 group-focus-within:opacity-100"
        >
          <HostIcon name="ArrowUpRight" className="size-4" />
        </UrlLink>
      )}
    </li>
  );
}
