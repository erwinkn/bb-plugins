import { useVisibleSidebarThreads } from "./lib/use-visible-sidebar-threads";
import { DndContext, DragOverlay, useDroppable } from "@dnd-kit/core";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from "react";
import {
  definePluginApp,
  useSdk,
  useBbNavigate,
  experimental_useProviders,
  experimental_useSidebarNavigation,
  useRealtimeConnectionState,
  useRpc,
  type PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import type { projectContract } from "./lib/project-contract";
import type { nestingContract } from "./lib/nesting-contract";
import { projectLabel } from "./lib/project-schema";
import {
  activityAt,
  STATUSES,
  STATUS_LABEL,
  statusOf,
  threadTitle,
  unreadIds,
} from "./lib/status";
import {
  toggleValue,
  updateState,
  useClientState, useDraftKeys,
} from "./lib/client-state";
import { useArchives } from "./lib/use-archives";
import {
  useMarkRead,
  useSnooze,
  useSnoozeChange,
  useSnoozePresets,
} from "./lib/use-snooze";
import { withQueries } from "./lib/queries";
import { isSleeping, isWoke, type SnoozeEntry } from "./lib/snooze-schema";
import { SnoozeSettings } from "./components/snooze-settings";
import { SidebarDisplaySettings } from "./components/sidebar-display-settings";
import { useUiPreferences } from "./lib/use-ui-preferences";
import { ListingMenu } from "./components/menus";
import { SectionHeader, sectionActionClass } from "./components/section-header";
import { ProjectHeaderMenu } from "./components/project-header-menu";
import {
  ProjectRemoveForm,
  ProjectRenameForm,
} from "./components/project-forms";
import {
  ThreadRow,
  fadeClass,
  type ProviderIconRecord,
} from "./components/thread-row";
import { InitiativeRow } from "./components/initiative-row";
import { ProjectHueStyle } from "./lib/project-hue";
import { ThreadChildren } from "./components/thread-children";
import { ThreadRoots } from "./components/thread-roots";
import { ThreadDragOverlay } from "./components/thread-drag-overlay";
import { DraftObserver } from "./components/draft-observer";
import { HostIcon } from "./lib/host-icon";
import { StatusIcon } from "./components/status-icon";
import { GroupCount } from "./components/group-count";
import { ArchiveIcon } from "./components/archive-icon";
import { MOBILE_SIDEBAR_SCROLL_CSS } from "./lib/mobile-sidebar-scroll";
import { useFinePointer } from "./lib/use-fine-pointer";
import { hiddenInitiativeThreads } from "./lib/initiative-threads";
import {
  UNCONFIRMED,
  useInitiatives,
} from "./lib/use-initiative-threads";
import {
  buildThreadTree,
  containsThread,
  familyMemberIds,
  familyStatus,
  pinnedThreadIds,
  type ThreadNode,
} from "./lib/thread-tree";
import {
  applyDetachDecision,
  buildThreadDndLookup,
  getThreadGroupDroppableId,
  isThreadWithinSubtree,
} from "./lib/thread-dnd";
import type { ThreadDropDecision } from "./lib/thread-dnd";
import { useThreadDnd } from "./lib/use-thread-dnd";
import {
  ThreadDndContext,
  useThreadDndState,
} from "./lib/thread-dnd-context";

function Group({
  id,
  title,
  icon,
  count,
  attention = false,
  trailing,
  children,
  archive = false,
  defaultClosed = false,
  dropTarget = true,
  wrapHeader = (header) => header,
  belowHeader,
  reveal,
}: {
  id: string;
  title: string;
  /** Tinted glyph before the title. */
  icon?: ReactNode;
  /** Rows in the group; shown as a chip before the chevron. */
  count?: number;
  /** Colors the count chip while it is non-zero. */
  attention?: boolean;
  /**
   * A control after the count and before the chevron. On a mouse or trackpad
   * it appears while the header line is hovered or focused; touch viewports
   * always show it.
   */
  trailing?: ReactNode;
  archive?: boolean;
  /** Closed until opened, like Archived; the open state persists per client. */
  defaultClosed?: boolean;
  /** False keeps drags from landing on the group. */
  dropTarget?: boolean;
  children: ReactNode;
  /** Wraps the header button, e.g. in a context menu. */
  wrapHeader?: (header: ReactNode) => ReactNode;
  /** Shown between the header and the rows, even while collapsed. */
  belowHeader?: ReactNode;
  reveal?: string | null;
}) {
  const { collapsed, expandedArchives } = useClientState();
  const finePointer = useFinePointer();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const showTrailing =
    trailing !== undefined && (!finePointer || hovered || focused);
  const dnd = useThreadDndState();
  const { setNodeRef } = useDroppable({
    id: getThreadGroupDroppableId(id),
    disabled: !dnd || archive || !dropTarget,
  });
  const repository = id.startsWith("project:");
  const projects = id === "pinned";
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => setDismissed(null), [reveal]);
  const savedClosed =
    archive || defaultClosed
      ? !expandedArchives.includes(id)
      : collapsed.includes(id);
  // Reveal the active child's group locally, without rewriting the user's
  // synced collapse preferences when following a deep link.
  const closed = savedClosed && (!reveal || dismissed === reveal);
  const header = (
    <button
      type="button"
      aria-expanded={!closed}
      onClick={() => {
        if (reveal) setDismissed(closed ? null : reveal);
        if (!closed && savedClosed) return;
        updateState((current) => ({
          ...current,
          ...(archive || defaultClosed
            ? { expandedArchives: toggleValue(current.expandedArchives, id) }
            : { collapsed: toggleValue(current.collapsed, id) }),
        }));
      }}
      className={`flex h-8 w-full items-center gap-2 rounded-lg px-2 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring ${repository ? "text-sm" : "text-xs text-[var(--subtle-foreground)]"}`}
    >
      {icon && (
        <span
          aria-hidden="true"
          data-group-icon=""
          className="flex size-4 shrink-0 items-center justify-center text-[var(--subtle-foreground)]"
        >
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate text-left">
        {title}
      </span>
      {count !== undefined && (
        <GroupCount count={count} attention={attention} />
      )}
      {trailing !== undefined && (
        // Reserves the trailing control's slot: a button cannot nest another
        // button, so the control itself sits over this gap.
        <span aria-hidden="true" className="size-4 shrink-0" />
      )}
      {(closed || (!projects && !repository)) && (
        <HostIcon
          name="ChevronDown"
          fallback="ArrowDown"
          className={`size-4 shrink-0 text-[var(--subtle-foreground)] ${closed ? "-rotate-90" : ""}`}
        />
      )}
    </button>
  );
  return (
    <section
      ref={setNodeRef}
      aria-label={title}
      className={`${repository || projects ? "" : "mt-3 first:mt-1"} ${dnd?.dragOverGroupKey === id ? "rounded-md bg-accent/40 ring-1 ring-inset ring-ring/40" : ""}`}
    >
      <div
        data-group-header={id}
        className="relative"
        // Only a header with a trailing control tracks hover and focus.
        {...(trailing !== undefined && {
          onPointerEnter: () => setHovered(true),
          onPointerLeave: () => setHovered(false),
          onFocus: () => setFocused(true),
          onBlur: (event: FocusEvent<HTMLDivElement>) => {
            if (
              !event.currentTarget.contains(event.relatedTarget as Node | null)
            )
              setFocused(false);
          },
        })}
      >
        {projects ? (
          <div data-section-header={title} className="flex items-center gap-3 pr-2">
            <h2 className="m-0 min-w-0 flex-1 font-normal">{header}</h2>
            <InitiativesShortcut />
          </div>
        ) : wrapHeader(header)}
        {showTrailing && (
          <span
            data-group-trailing=""
            className={`absolute ${closed ? "right-8" : "right-2"} top-1/2 flex -translate-y-1/2 items-center`}
          >
            {trailing}
          </span>
        )}
      </div>
      {belowHeader}
      {!closed && children}
    </section>
  );
}

// A plugin can only call toPluginPanel for its own panels. BB's navigation
// model also exposes other plugins' destinations, including overflow items.
function InitiativesShortcut() {
  const { items, actions } = experimental_useSidebarNavigation();
  const panel = items.find((item) => item.id === "initiatives/initiatives");
  if (!panel || panel.isDisabled || panel.isLoading) return null;
  return (
    <button
      type="button"
      title="Open Initiatives"
      aria-label="Open Initiatives"
      className={sectionActionClass}
      onClick={() => actions.activate(panel.id, { target: "current" })}
    >
      <HostIcon name="Layers" className="size-3.5" />
    </button>
  );
}

function ThreadsList(props: PluginThreadListProps) {
  const { status, threads: hostThreads, projects } =
    useVisibleSidebarThreads();
  const state = useClientState();
  const drafts = useDraftKeys(state.drafts);
  const { listing } = state;
  const [error, setError] = useState<string | null>(null);
  const report = (cause: unknown) =>
    setError(cause instanceof Error ? cause.message : String(cause));
  // Reparented threads keep their displayed parent until the host list
  // catches up; a failed update rolls the entry back.
  const [parentOverrides, setParentOverrides] = useState<
    ReadonlyMap<string, string | null>
  >(() => new Map());
  useEffect(() => {
    setParentOverrides((current) => {
      if (!current.size) return current;
      const live = new Map(hostThreads.map((thread) => [thread.id, thread]));
      let changed = false;
      const next = new Map(current);
      for (const [id, parent] of next) {
        const thread = live.get(id);
        if (!thread || thread.parentThreadId === parent) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [hostThreads]);
  const threads = useMemo(
    () =>
      parentOverrides.size
        ? hostThreads.map((thread) =>
            parentOverrides.has(thread.id)
              ? {
                  ...thread,
                  parentThreadId: parentOverrides.get(thread.id) ?? null,
                }
              : thread,
          )
        : hostThreads,
    [hostThreads, parentOverrides],
  );
  // Activity reorders the host list. Only a change of membership needs
  // another snapshot, so compare a stable set of ids.
  const threadKey = useMemo(
    () => threads.map((thread) => thread.id).sort().join("|"),
    [threads],
  );
  const { ids: initiativeIds, initiatives } = useInitiatives(threadKey);
  const threadById = useMemo(
    () => new Map(threads.map((thread) => [thread.id, thread])),
    [threads],
  );
  const snoozes = useSnooze();
  const snoozePresets = useSnoozePresets();
  const changeSnooze = useSnoozeChange(report);
  const [projectEdit, setProjectEdit] = useState<{
    kind: "rename" | "remove";
    id: string;
  } | null>(null);
  const projectRpc = useRpc<typeof projectContract>();
  const archives = useArchives(state.showArchives);
  // Archived rows (when loaded) supply parent links the active list lacks;
  // live rows come last so they win.
  const members = useMemo(
    () =>
      hiddenInitiativeThreads(
        archives.threads.length ? [...archives.threads, ...threads] : threads,
        initiativeIds ?? new Set(),
      ),
    [threads, archives.threads, initiativeIds],
  );
  const initiativeHidden = useMemo(
    () => state.showInitiativeThreads ? new Set<string>() : members,
    [state.showInitiativeThreads, members],
  );
  const archived = useMemo(
    () =>
      state.showArchives
        ? archives.threads
            .filter((thread) => !initiativeHidden.has(thread.id))
            .map((thread) => ({
              thread,
              status: "done" as const,
            }))
        : [],
    [state.showArchives, archives.threads, initiativeHidden],
  );
  const { providers } = experimental_useProviders();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const connection = useRealtimeConnectionState();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  // Opening a woke thread ends its attention signal. Once per document, so a
  // failed call does not repeat on every render.
  const acknowledged = useRef<string | null>(null);
  useEffect(() => {
    const id = props.activeThreadId;
    if (!id) return;
    const key = `${id}@${snoozes.doc.revision}`;
    if (acknowledged.current === key) return;
    if (
      !snoozes.doc.entries.some(
        (entry) => entry.threadId === id && isWoke(entry),
      )
    )
      return;
    acknowledged.current = key;
    changeSnooze({ action: "acknowledge", threadId: id });
  });
  // Projects and repository collapse state follow synced sidebar preferences.
  useUiPreferences(report);
  const nestingRpc = useRpc<typeof nestingContract>();
  const reparent = useCallback(
    (threadId: string, parentThreadId: string | null) => {
      setParentOverrides(
        (current) => new Map(current).set(threadId, parentThreadId),
      );
      void nestingRpc
        .call("setParent", { threadId, parentThreadId })
        .catch((cause) => {
          setParentOverrides((current) => {
            if (current.get(threadId) !== parentThreadId) return current;
            const next = new Map(current);
            next.delete(threadId);
            return next;
          });
          report(cause);
        });
    },
    [nestingRpc],
  );
  // Dwell expansion while dragging: bumping a thread's counter reveals its
  // children; dropping on a collapsed group opens it once.
  const [expandedChildren, setExpandedChildren] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
  const expandThread = useCallback(
    (threadId: string) =>
      setExpandedChildren((current) => {
        const next = new Map(current);
        next.set(threadId, (next.get(threadId) ?? 0) + 1);
        return next;
      }),
    [],
  );
  const expandGroup = useCallback(
    (groupKey: string) =>
      updateState((current) => ({
        ...current,
        collapsed: current.collapsed.filter((key) => key !== groupKey),
      })),
    [],
  );
  const dndLookup = useMemo(
    () =>
      buildThreadDndLookup([
        ...threads,
        ...archives.threads.map((thread) => ({
          ...thread,
          isPinned: false,
          isArchived: true,
        })),
      ]),
    [threads, archives.threads],
  );
  const handleDrop = useCallback(
    (decision: ThreadDropDecision) => {
      switch (decision.kind) {
        case "nest":
          // The server unpins a pinned source before reparenting it.
          reparent(decision.activeId, decision.parentThreadId);
          return;
        case "detach":
          applyDetachDecision(
            decision,
            reparent,
            (threadId, pinned) => pinned ? sdk.threads.pin({ threadId }) : sdk.threads.unpin({ threadId }),
            report,
            () => {
              let superseded = false;
              setParentOverrides((current) => {
                superseded = current.has(decision.activeId);
                return current;
              });
              return superseded;
            },
          );
          return;
        case "pin":
          void sdk.threads.pin({ threadId: decision.activeId }).catch(report);
          return;
        case "unpin":
          void sdk.threads.unpin({ threadId: decision.activeId }).catch(report);
          return;
        case "rejected":
          return;
      }
    },
    [reparent, sdk],
  );
  const dnd = useThreadDnd({
    enabled: status === "ready",
    lookup: dndLookup,
    onDrop: handleDrop,
    onExpandGroup: expandGroup,
    onExpandThread: expandThread,
  });
  const nestCandidatesFor = useCallback(
    (threadId: string) => {
      const source = dndLookup.threadById.get(threadId);
      if (!source) return [];
      return threads
        .filter(
          (candidate) =>
            !candidate.isArchived &&
            (candidate.isPinned || !initiativeHidden.has(candidate.id)) &&
            candidate.id !== threadId &&
            candidate.id !== source.parentThreadId &&
            !isThreadWithinSubtree(dndLookup, threadId, candidate.id),
        )
        .sort((a, b) => activityAt(b) - activityAt(a))
        .map((candidate) => ({
          id: candidate.id,
          title: threadTitle(candidate),
        }));
    },
    [threads, dndLookup, initiativeHidden],
  );
  const projectNames = new Map(
    projects.map((project) => [project.id, projectLabel(project)]),
  );
  const providerNames = new Map(
    providers.map((provider) => [provider.id, provider.displayName]),
  );
  const providerRecords = new Map<string, ProviderIconRecord>(
    providers.map((provider) => [provider.id, provider]),
  );
  const titles = new Map(
    [...archives.threads, ...threads].map((thread) => [
      thread.id,
      threadTitle(thread),
    ]),
  );
  const knownDrafts = useMemo(() => new Set(drafts), [drafts]);
  // A sleeping snooze hides the thread and its descendants; a woke one keeps
  // the thread in Needs Attention until it is opened. The 60 s tick only
  // matters while entries exist, so an empty document does not rebuild the
  // trees below on every tick.
  const snoozeTick = snoozes.doc.entries.length ? now : 0;
  const { sleeping, wokeAt } = useMemo(() => {
    const sleeping = new Map<string, SnoozeEntry>();
    const wokeAt = new Map<string, number>();
    for (const entry of snoozes.doc.entries) {
      if (isSleeping(entry, snoozeTick)) sleeping.set(entry.threadId, entry);
      else if (isWoke(entry)) wokeAt.set(entry.threadId, entry.wokeAt!);
    }
    return { sleeping, wokeAt };
  }, [snoozes.doc, snoozeTick]);
  const snoozedIds = useMemo(
    () => familyMemberIds(threads, new Set(sleeping.keys())),
    [threads, sleeping],
  );
  const inView = useCallback(
    (thread: (typeof threads)[number]) =>
      !thread.isArchived && (thread.isPinned || !initiativeHidden.has(thread.id)),
    [initiativeHidden],
  );
  // A woke snooze counts as activity at its wake time, so the thread
  // resurfaces in a list sorted by activity.
  const withStatus = useCallback(
    (thread: (typeof threads)[number]) => {
      const woke = wokeAt.get(thread.id);
      return {
        thread:
          woke === undefined
            ? thread
            : {
                ...thread,
                latestAttentionAt: Math.max(thread.latestAttentionAt, woke),
                updatedAt: Math.max(thread.updatedAt, woke),
              },
        status: statusOf(
          thread,
          knownDrafts.has(`thread:${thread.id}`),
          woke !== undefined,
        ),
      };
    },
    [knownDrafts, wokeAt],
  );
  // Archived and filtered threads leave before pins and families; titles
  // stay unfiltered for parent labels.
  const available = useMemo(
    () =>
      threads
        .filter((thread) => inView(thread) && !snoozedIds.has(thread.id))
        .map(withStatus),
    [threads, inView, snoozedIds, withStatus],
  );
  // Snoozed families sort by wake time, soonest first.
  const snoozed = useMemo(
    () =>
      buildThreadTree(
        threads
          .filter((thread) => inView(thread) && snoozedIds.has(thread.id))
          .map(withStatus),
        listing.sortBy,
        listing.sortDirection,
      ).sort(
        (a, b) =>
          (sleeping.get(a.thread.id)?.until ?? 0) -
          (sleeping.get(b.thread.id)?.until ?? 0),
      ),
    [
      threads,
      inView,
      snoozedIds,
      withStatus,
      sleeping,
      listing.sortBy,
      listing.sortDirection,
    ],
  );
  // Even with the opt-in enabled, workers belong in Repositories. A pinned
  // coordinator must never pull the whole Initiative into Projects.
  const pinnedIds = useMemo(
    () =>
      pinnedThreadIds(
        available.filter(
          ({ thread }) =>
            thread.isPinned || (initiativeIds !== null && !members.has(thread.id)),
        ),
      ),
    [available, members, initiativeIds],
  );
  const pinned = useMemo(
    () =>
      buildThreadTree(
        // A pin below another pin needs its own row even while the ancestor
        // is closed. Keep the real parent on the thread for menus and DnD.
        available.filter(({ thread }) => pinnedIds.has(thread.id)),
        listing.sortBy,
        listing.sortDirection,
        { pinsAsRoots: true },
      ),
    [available, pinnedIds, listing.sortBy, listing.sortDirection],
  );
  const visible = useMemo(
    () =>
      available.filter(
        ({ thread, status }) =>
          !pinnedIds.has(thread.id) && !state.hidden.includes(status),
      ),
    [available, pinnedIds, state.hidden],
  );
  // Thread and project snapshots can arrive separately. Keep unmatched
  // threads and new drafts navigable until project metadata is available.
  const displayProjects = useMemo(() => {
    const display = new Map(
      projects.map((project) => [
        project.id,
        {
          id: project.id,
          name: projectLabel(project),
          isPersonal: project.isPersonal,
          known: true,
        },
      ]),
    );
    for (const { thread } of visible) {
      if (!display.has(thread.projectId)) {
        display.set(thread.projectId, {
          id: thread.projectId,
          name: "Unknown project",
          isPersonal: false,
          known: false,
        });
      }
    }
    for (const key of knownDrafts) {
      if (!key.startsWith("new:")) continue;
      const projectId = key.slice(4);
      if (projectId && !display.has(projectId)) {
        display.set(projectId, {
          id: projectId,
          name: "Unknown project",
          isPersonal: false,
          known: false,
        });
      }
    }
    return display;
  }, [projects, visible, knownDrafts]);
  const newDrafts = useMemo(
    () =>
      [...displayProjects.values()].filter(
        (project) =>
          knownDrafts.has(`new:${project.id}`) &&
          !state.hidden.includes("draft"),
      ),
    [displayProjects, knownDrafts, state.hidden],
  );
  const families = useMemo(
    () => listing.groupBy === "project" ? [] :
      buildThreadTree(visible, listing.sortBy, listing.sortDirection).map(
        (node) => ({
          node,
          status: familyStatus(node),
        }),
      ),
    [visible, listing.groupBy, listing.sortBy, listing.sortDirection],
  );
  // Project grouping builds one tree per project, only in that view.
  const projectTrees = useMemo(() => {
    const trees = new Map<string, ThreadNode[]>();
    if (listing.groupBy !== "project") return trees;
    const byProject = new Map<string, typeof visible>();
    for (const row of visible) {
      const rows = byProject.get(row.thread.projectId);
      if (rows) rows.push(row);
      else byProject.set(row.thread.projectId, [row]);
    }
    for (const [id, rows] of byProject)
      trees.set(id, buildThreadTree(rows, listing.sortBy, listing.sortDirection));
    return trees;
  }, [listing.groupBy, visible, listing.sortBy, listing.sortDirection]);
  const archivedTree = useMemo(
    () => buildThreadTree(archived, listing.sortBy, listing.sortDirection),
    [archived, listing.sortBy, listing.sortDirection],
  );
  const openNew = (id?: string) => {
    navigate.toCompose({ projectId: id, focusPrompt: true });
    props.onNavigate();
  };
  const removeProject = async (projectId: string) => {
    await projectRpc.call("deleteProject", { projectId });
  };
  // Rows under a project header omit the project name, which would repeat it.
  const makeRow = (singleLine: boolean) => {
    const row = (
      { thread, status, children }: ThreadNode,
      depth = 0,
    ): ReactNode => (
      <ThreadRow
        key={thread.id}
        now={now}
        sortBy={listing.sortBy}
        thread={thread}
        status={status}
        depth={depth}
        project={projectNames.get(thread.projectId) ?? "Unknown project"}
        singleLine={singleLine}
        provider={providerNames.get(thread.providerId) ?? thread.providerId}
        providerRecord={
          providerRecords.get(thread.providerId) ?? { id: thread.providerId }
        }
        parent={
          thread.parentThreadId ? titles.get(thread.parentThreadId) : undefined
        }
        active={props.activeThreadId === thread.id}
        nesting={{
          candidates: nestCandidatesFor(thread.id),
          onSetParent: (parentThreadId) =>
            reparent(thread.id, parentThreadId),
        }}
        snooze={{
          until: sleeping.get(thread.id)?.until ?? null,
          woke: wokeAt.has(thread.id),
          presets: snoozePresets.doc.presets,
        }}
        onNavigate={props.onNavigate}
        onError={report}
      >
        {children.length > 0 && (
          <ThreadChildren
            compact={singleLine}
            nodes={children}
            parentTitle={threadTitle(thread)}
            depth={depth + 1}
            activeThreadId={props.activeThreadId}
            renderRow={row}
            expandSignal={expandedChildren.get(thread.id) ?? 0}
          />
        )}
      </ThreadRow>
    );
    return row;
  };
  const row = makeRow(false);
  const compactRow = makeRow(true);
  const active = props.activeThreadId ? threadById.get(props.activeThreadId) : null;
  const activeChild = active?.parentThreadId ? active.id : null;
  const revealChild = (nodes: ThreadNode[]) =>
    activeChild && nodes.some((node) => containsThread(node, activeChild)) ? activeChild : null;
  const draftRow = (project: { id: string; name: string }) => (
    <li key={`new:${project.id}`}>
      <button
        type="button"
        onClick={() => openNew(project.id)}
        className="flex w-full flex-col rounded-lg px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex min-w-0 items-center gap-2 self-stretch">
          <span
            role="img"
            aria-label="Draft"
            className="flex size-4 shrink-0 items-center justify-center"
          >
            <StatusIcon status="draft" />
          </span>
          <span className="min-w-0 flex-1 truncate leading-5">New thread draft</span>
        </span>
        {listing.groupBy !== "project" && (
          <span className={`mt-0.5 block self-stretch text-xs leading-4 text-[var(--subtle-foreground)] ${fadeClass}`}>
            {project.name}
          </span>
        )}
      </button>
    </li>
  );
  const threadCounts = new Map<string, number>();
  for (const thread of threads)
    threadCounts.set(
      thread.projectId,
      (threadCounts.get(thread.projectId) ?? 0) + 1,
    );
  // No grouping: one list, newest drafts first.
  const recentRoots = (
    <ThreadRoots
      label="Recent"
      pageSize={25}
      nodes={families.map(({ node }) => node)}
      drafts={newDrafts}
      draftsFirst
      activeThreadId={props.activeThreadId}
      renderRow={(node) => row(node)}
      renderDraft={draftRow}
    />
  );
  // Every listed row, pins and children included: what Mark all as read
  // clears.
  const unread = useMemo(
    () =>
      unreadIds(
        available.filter(
          ({ thread, status }) =>
            pinnedIds.has(thread.id) || !state.hidden.includes(status),
        ),
        wokeAt,
      ),
    [available, pinnedIds, state.hidden, wokeAt],
  );
  const markRead = useMarkRead(report);
  // Until Initiative membership is confirmed, `available` may still hold
  // Initiative threads (the list shows Loading, or everything after a failed
  // first read).
  const listReady =
    status === "ready" &&
    (state.showInitiativeThreads ||
      (initiativeIds !== null && initiativeIds !== UNCONFIRMED));
  const actions = (
    <>
      {listReady && unread.length > 0 && (
        <button
          type="button"
          aria-label="Mark all as read"
          title={`Mark all as read (${unread.length})`}
          disabled={markRead.isPending}
          onClick={() => markRead.mutate(unread)}
          className={`${sectionActionClass} disabled:opacity-50`}
        >
          <HostIcon name="Check" className="size-3.5" />
        </button>
      )}
      <ListingMenu />
      <button
        type="button"
        aria-label="New thread"
        title="New thread"
        onClick={() => openNew(props.activeProjectId || undefined)}
        className={sectionActionClass}
      >
        <HostIcon name="Plus" fallback="FolderPlus" className="size-3.5" />
      </button>
    </>
  );
  const list = (
    <DndContext {...dnd.dndContextProps}>
      <ThreadDndContext.Provider value={status === "ready" ? dnd.state : null}>
        <div
          data-activity-thread-groups=""
          onClickCapture={dnd.onClickCapture}
          onKeyDown={dnd.onEscape}
          className="pb-3"
        >
          {(pinned.length > 0 || initiatives.length > 0) && (
            <Group id="pinned" title="Projects" reveal={revealChild(pinned)}>
              {pinned.length > 0 && (
                <ul aria-label="Pinned threads" className="m-0 list-none p-0">
                  {pinned.map((entry) => compactRow(entry))}
                </ul>
              )}
              {initiatives.length > 0 && (
                <ul aria-label="Initiatives" className="m-0 list-none p-0">
                  {initiatives.map((initiative) => (
                    <InitiativeRow
                      key={initiative.id}
                      initiative={initiative}
                      threads={threadById}
                      activeThreadId={props.activeThreadId}
                      now={now}
                      onNavigate={props.onNavigate}
                    />
                  ))}
                </ul>
              )}
            </Group>
          )}
          <div className="mt-4 first:mt-0">
            <SectionHeader
              title={listing.groupBy === "project" ? "Repositories" : "Threads"}
              trailing={actions}
            />
          </div>
          {status === "loading" || (!state.showInitiativeThreads && initiativeIds === null) ? (
            <p role="status" className="p-2 text-sm text-muted-foreground">
              Loading threads…
            </p>
          ) : status === "error" ? (
            // BB 0.45 no longer passes `Original` to thread lists, so the
            // error branch stands alone on every version.
            <div role="alert" className="p-2 text-sm">
              Cannot load threads.
            </div>
          ) : (
            <>
              {state.hidden.length === STATUSES.length && (
                <p className="p-2 text-xs text-muted-foreground">
                  All statuses are hidden. Use the thread list options to show
                  them.
                </p>
              )}
              {listing.groupBy === "none" ? (
                recentRoots
              ) : listing.groupBy === "status"
                ? STATUSES.filter((s) => !state.hidden.includes(s)).map((s) => {
                    const rows = families
                      .filter((family) => family.status === s)
                      .map(({ node }) => node);
                    const count =
                      rows.length + (s === "draft" ? newDrafts.length : 0);
                    if (!count) return null;
                    return (
                      <Group
                        key={s}
                        id={`status:${s}`}
                        title={STATUS_LABEL[s]}
                        reveal={revealChild(rows)}
                        count={count}
                        attention={s === "attention"}
                        icon={<StatusIcon status={s} size="small" />}
                      >
                        <ThreadRoots
                          label={STATUS_LABEL[s]}
                          pageSize={s === "done" ? 10 : 5}
                          nodes={rows}
                          drafts={s === "draft" ? newDrafts : []}
                          activeThreadId={props.activeThreadId}
                          renderRow={(node) => row(node)}
                          renderDraft={draftRow}
                        />
                      </Group>
                    );
                  })
                : // No project closes the list, right above Archived.
                  [...displayProjects.values()]
                    .sort((a, b) =>
                      a.isPersonal === b.isPersonal
                        ? a.name.localeCompare(b.name)
                        : a.isPersonal
                          ? 1
                          : -1,
                    )
                    .map((project) => {
                      const rows = projectTrees.get(project.id) ?? [];
                      const drafts = newDrafts.filter(
                        (draft) => draft.id === project.id,
                      );
                      return rows.length || drafts.length ? (
                        <Group
                          key={project.id}
                          id={`project:${project.id}`}
                          title={project.name}
                          reveal={revealChild(rows)}
                          icon={<HostIcon name="Folder" fallback="Folder02" className="size-4" />}
                          trailing={
                            project.known ? (
                              <button
                                type="button"
                                data-project-new-thread={project.id}
                                aria-label={`New thread in ${project.name}`}
                                title="New thread"
                                // Keep the press away from the header's long press.
                                onPointerDown={(event) =>
                                  event.stopPropagation()
                                }
                                onClick={(event) => {
                                  event.stopPropagation();
                                  openNew(project.id);
                                }}
                                // ::before widens the tap target to 28x28
                                // while the painted box stays 16x16; it
                                // stops 2px short of the chevron's slot.
                                className="relative flex size-4 items-center justify-center rounded text-[var(--subtle-foreground)] outline-none before:absolute before:-inset-1.5 before:content-[''] hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <HostIcon
                                  name="Plus"
                                  fallback="FolderPlus"
                                  className="size-3.5"
                                />
                              </button>
                            ) : undefined
                          }
                          wrapHeader={(header) =>
                            !project.known ? (
                              header
                            ) : (
                              <ProjectHeaderMenu
                                projectId={project.id}
                                projectName={project.name}
                                isPersonal={project.isPersonal}
                                onAction={(action) => {
                                  if (action === "new-thread")
                                    openNew(project.id);
                                  else
                                    setProjectEdit({
                                      kind: action,
                                      id: project.id,
                                    });
                                }}
                              >
                                {header}
                              </ProjectHeaderMenu>
                            )
                          }
                          belowHeader={
                            projectEdit?.id !==
                            project.id ? null : projectEdit.kind === "rename" ? (
                              <ProjectRenameForm
                                project={project}
                                onSubmit={async (name) => {
                                  await projectRpc.call("renameProject", {
                                    projectId: project.id,
                                    name,
                                  });
                                }}
                                onClose={() => setProjectEdit(null)}
                              />
                            ) : (
                              <ProjectRemoveForm
                                project={project}
                                threadCount={threadCounts.get(project.id) ?? 0}
                                onSubmit={() => removeProject(project.id)}
                                onClose={() => setProjectEdit(null)}
                              />
                            )
                          }
                        >
                          <ThreadRoots
                            label={project.name}
                            pageSize={10}
                            nodes={rows}
                            drafts={drafts}
                            activeThreadId={props.activeThreadId}
                            renderRow={(node) => compactRow(node)}
                            renderDraft={draftRow}
                          />
                        </Group>
                      ) : null;
                    })}
              {state.showSnoozed && snoozed.length > 0 && (
                <Group
                  id="snoozed"
                  title="Snoozed"
                  defaultClosed
                  dropTarget={false}
                  count={snoozed.length}
                  icon={
                    <HostIcon
                      name="Clock"
                      fallback="Circle"
                      className="size-3.5 text-[var(--subtle-foreground)]"
                    />
                  }
                >
                  <ul aria-label="Snoozed threads" className="m-0 list-none p-0">
                    {snoozed.map((entry) => row(entry))}
                  </ul>
                </Group>
              )}
              {archived.length > 0 && (
                <Group
                  id="archive"
                  title="Archived"
                  archive
                  count={archived.length}
                  icon={<ArchiveIcon />}
                >
                  <ThreadRoots
                    label="Archived"
                    pageSize={10}
                    nodes={archivedTree}
                    drafts={[]}
                    activeThreadId={props.activeThreadId}
                    renderRow={(node) => row(node)}
                    renderDraft={draftRow}
                  />
                </Group>
              )}
              {state.hidden.length < STATUSES.length &&
                !archived.length &&
                (!state.showSnoozed || !snoozed.length) &&
                !visible.length &&
                !pinned.length &&
                !newDrafts.length && (
                  <p className="p-2 text-xs text-muted-foreground">
                    No matching threads.
                  </p>
                )}
            </>
          )}
        </div>
      </ThreadDndContext.Provider>
      <DragOverlay dropAnimation={null}>
        {dnd.activeThreadId && dnd.state.dragMoved ? (
          <ThreadDragOverlay
            title={titles.get(dnd.activeThreadId) ?? "Thread"}
          />
        ) : null}
      </DragOverlay>
    </DndContext>
  );
  return (
    <div
      data-activity-sidebar=""
      data-mobile-scroll={props.isCompactViewport ? "" : undefined}
      className={`flex flex-col text-foreground ${props.isCompactViewport ? "shrink-0" : "h-full min-h-0"}`}
    >
      {props.isCompactViewport && (
        <style data-activity-mobile-scroll="">
          {MOBILE_SIDEBAR_SCROLL_CSS}
        </style>
      )}
      <ProjectHueStyle />
      <div className="shrink-0 px-2">
        {connection !== "connected" && (
          <p role="status" className="mt-2 px-2 text-xs text-muted-foreground">
            Reconnecting… Statuses can be out of date.
          </p>
        )}
        {state.showArchives && archives.error && (
          <div role="alert" className="mt-2 text-xs text-destructive">
            Cannot load archived threads.
            <button className="ml-2 underline" onClick={archives.refresh}>
              Retry
            </button>
          </div>
        )}
        {error && (
          <div role="alert" className="mt-2 text-xs text-destructive">
            {error}
            <button className="ml-2 underline" onClick={() => setError(null)}>
              Dismiss
            </button>
          </div>
        )}
      </div>
      <div
        data-sidebar-view=""
        className={
          props.isCompactViewport ? "" : "min-h-0 flex-1 overflow-y-auto"
        }
      >
        <div className="px-2">
          <div className="mt-2">{list}</div>
        </div>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "snooze",
    title: "Snooze presets",
    description:
      "Offered in thread row snooze menus and by bb sidebar snooze --until <name>.",
    component: withQueries(SnoozeSettings),
  });
  app.slots.settingsSection({
    id: "display",
    title: "Display",
    description:
      "Grouping, ordering, and visibility for the thread list.",
    component: SidebarDisplaySettings,
  });
  app.slots.experimental_threadList({
    id: "sidebar",
    title: "Threads",
    description:
      "Pinned threads and Initiatives, then threads grouped by repository, status or recency.",
    component: withQueries(ThreadsList),
  });
  app.composer.customize({
    id: "draft-tracking",
    scopes: ["new-thread"],
    banners: [{ id: "observe", chrome: "bare", component: DraftObserver }],
  });
});
