import { useVisibleSidebarThreads } from "./lib/use-visible-sidebar-threads";
import { useQuery } from "@tanstack/react-query";
import { DndContext, DragOverlay, useDraggable, useDroppable } from "@dnd-kit/core";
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
  statusOf,
  threadTitle,
  unreadIds,
} from "./lib/status";
import {
  toggleValue,
  updateState,
  useClientState,
  useDraftKeys,
} from "./lib/client-state";
import { useArchives } from "./lib/use-archives";
import {
  useMarkRead,
  useSnooze,
  useSnoozeChange,
  useSnoozePresets,
} from "./lib/use-snooze";
import { directoryQuery, withQueries } from "./lib/queries";
import { isSleeping, isWoke, type SnoozeEntry } from "./lib/snooze-schema";
import { SnoozeSettings } from "./components/snooze-settings";
import { SidebarDisplaySettings } from "./components/sidebar-display-settings";
import { useUiPreferences } from "./lib/use-ui-preferences";
import { ProjectHeaderMenu } from "./components/project-header-menu";
import {
  ProjectRemoveForm,
  ProjectRenameForm,
} from "./components/project-forms";
import { ThreadRow } from "./components/thread-row";
import { ProjectHueStyle } from "./lib/project-hue";
import { ThreadRoots } from "./components/thread-roots";
import { DropLine, ThreadDragOverlay } from "./components/thread-drag-overlay";
import { DraftObserver } from "./components/draft-observer";
import { HostIcon, inboxFallback } from "./lib/host-icon";
import { StatusIcon } from "./components/status-icon";
import { GroupCount } from "./components/group-count";
import { ArchiveIcon } from "./components/archive-icon";
import { MOBILE_SIDEBAR_SCROLL_CSS } from "./lib/mobile-sidebar-scroll";
import { useFinePointer } from "./lib/use-fine-pointer";
import type { directoryContract } from "./lib/projects-directory";
import { EMPTY_DIRECTORY } from "./lib/projects-directory-schema";
import { usePinOrder } from "./lib/use-pin-order";
import { groupByProject } from "./lib/project-groups";
import {
  buildThreadTree,
  containsThread,
  familyMemberIds,
  pinnedThreadIds,
  type ThreadNode,
} from "./lib/thread-tree";
import {
  applyDetachDecision,
  buildThreadDndLookup,
  getThreadGroupDroppableId,
  insertAtEdge,
  mergeVisibleOrder as mergeProjectOrder,
  isProjectGroup,
  isThreadWithinSubtree,
} from "./lib/thread-dnd";
import type { ThreadDropDecision } from "./lib/thread-dnd";
import { useThreadDnd } from "./lib/use-thread-dnd";
import {
  ThreadDndContext,
  useThreadDndState,
} from "./lib/thread-dnd-context";

function InboxRow({ onNavigate }: Pick<PluginThreadListProps, "onNavigate">) {
  const { items, activeItemId, actions } = experimental_useSidebarNavigation();
  const inbox = items.find((item) => item.id === "questions/inbox");
  if (!inbox) return null;

  const active = activeItemId === inbox.id;
  const count = inbox.badge?.count ?? 0;
  return (
    <button
      type="button"
      aria-label={count > 0 ? `Inbox, ${inbox.badge?.label}` : "Inbox"}
      aria-current={active ? "page" : undefined}
      disabled={inbox.isDisabled || inbox.isLoading}
      onClick={() => {
        actions.activate(inbox.id, { target: "current" });
        onNavigate();
      }}
      className={`mb-1.5 flex h-8 w-full items-center gap-2 rounded-lg px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"}`}
    >
      <HostIcon name="Inbox" className="size-4 shrink-0" />
      Inbox
      {count > 0 && (
        <span
          aria-hidden="true"
          className="ml-auto min-w-5 rounded-full bg-[var(--surface-destructive)] px-1.5 text-[11px] font-medium leading-5 text-[var(--destructive-text)] tabular-nums"
        >
          {count > 99 ? "99+" : count}
        </span>
      )}
    </button>
  );
}

function Group({
  id,
  title,
  icon,
  count,
  trailing,
  children,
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
  /**
   * A control after the count and before the chevron. On a mouse or trackpad
   * it appears while the header line is hovered or focused; touch viewports
   * always show it.
   */
  trailing?: ReactNode;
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
  const dnd = useThreadDndState();
  const showTrailing =
    trailing !== undefined && !dnd?.dragMoved && (!finePointer || hovered || focused);
  const projectGroup = isProjectGroup(id);
  const { setNodeRef } = useDroppable({
    id: getThreadGroupDroppableId(id),
    disabled: !dnd || !projectGroup,
  });
  const drag = useDraggable({ id, disabled: !projectGroup || !dnd });
  const insertion = dnd?.insertion?.kind === "project" && dnd.insertion.targetId === id
    ? dnd.insertion.edge : null;
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => setDismissed(null), [reveal]);
  // Projects start open. Archived and Snoozed start closed.
  const savedClosed = projectGroup
    ? collapsed.includes(id)
    : !expandedArchives.includes(id);
  // Reveal the active child's group locally, without rewriting the user's
  // synced collapse preferences when following a deep link.
  const closed = savedClosed && (!reveal || dismissed === reveal);
  const header = (
    <button
      type="button"
      ref={drag.setNodeRef}
      {...(projectGroup && dnd ? drag.listeners : {})}
      aria-roledescription={projectGroup ? "draggable project" : undefined}
      aria-expanded={!closed}
      onClick={() => {
        if (dnd?.consumeClickSuppression()) return;
        if (reveal) setDismissed(closed ? null : reveal);
        if (!closed && savedClosed) return;
        updateState((current) => ({
          ...current,
          ...(projectGroup
            ? { collapsed: toggleValue(current.collapsed, id) }
            : { expandedArchives: toggleValue(current.expandedArchives, id) }),
        }));
      }}
      className={`flex h-8 w-full items-center gap-2 rounded-lg px-2 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring ${projectGroup ? "select-none cursor-grab text-sm font-medium" : "text-xs text-[var(--subtle-foreground)]"}`}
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
        <GroupCount count={count} />
      )}
      {trailing !== undefined && (
        // Reserves the trailing control's slot: a button cannot nest another
        // button, so the control itself sits over this gap.
        <span aria-hidden="true" className="size-4 shrink-0" />
      )}
      {(closed || !projectGroup) && (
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
      className={`relative ${drag.isDragging ? "opacity-50" : ""} ${projectGroup ? "[section+&]:mt-2" : "mt-3 first:mt-1"} ${dnd?.dragOverGroupKey === id ? "rounded-md bg-accent/40 ring-1 ring-inset ring-ring/40" : ""}`}
    >
      {insertion && <DropLine edge={insertion} />}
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
        {wrapHeader(header)}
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

function ThreadsList(props: PluginThreadListProps) {
  const { status, threads: hostThreads, projects } =
    useVisibleSidebarThreads();
  const state = useClientState();
  const drafts = useDraftKeys(state.drafts);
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
  const { data: directory = EMPTY_DIRECTORY } = useQuery(
    directoryQuery(useRpc<typeof directoryContract>()),
  );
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
  const archived = useMemo(
    () => archives.threads.map((thread) => ({ thread, status: "done" as const })),
    [archives.threads],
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
  // Sync project order and collapse state across clients.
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
  const projectNames = new Map(
    projects.map((project) => [project.id, projectLabel(project)]),
  );
  const providerNames = new Map(
    providers.map((provider) => [provider.id, provider.displayName]),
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
  // Exclude archived and sleeping threads before resolving pin ownership.
  const available = useMemo(
    () =>
      threads
        .filter((thread) => !thread.isArchived && !snoozedIds.has(thread.id))
        .map(withStatus),
    [threads, snoozedIds, withStatus],
  );
  // Snoozed families sort by wake time, soonest first.
  const snoozed = useMemo(
    () =>
      buildThreadTree(
        threads
          .filter((thread) => !thread.isArchived && snoozedIds.has(thread.id))
          .map(withStatus),
      ).sort(
        (a, b) =>
          (sleeping.get(a.thread.id)?.until ?? 0) -
          (sleeping.get(b.thread.id)?.until ?? 0),
      ),
    [threads, snoozedIds, withStatus, sleeping],
  );
  const pinnedIds = useMemo(() => pinnedThreadIds(available), [available]);
  const pinned = useMemo(
    () =>
      buildThreadTree(
        // A pin below another pin needs its own row even while the ancestor
        // is closed. Keep the real parent on the thread for menus and DnD.
        available.filter(({ thread }) => pinnedIds.has(thread.id)),
        { pinsAsRoots: true, pinOrder: state.pinOrder },
      ),
    [available, pinnedIds, state.pinOrder],
  );
  const roots = useMemo(
    () => buildThreadTree(available.filter(({ thread }) => !pinnedIds.has(thread.id))),
    [available, pinnedIds],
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
    for (const { thread } of available) {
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
  }, [projects, available, knownDrafts]);
  const newDrafts = useMemo(
    () =>
      [...displayProjects.values()].filter(
        (project) => knownDrafts.has(`new:${project.id}`),
      ),
    [displayProjects, knownDrafts],
  );
  const projectGroups = useMemo(
    () => groupByProject(directory, displayProjects, pinned, roots, newDrafts, state.projectOrder),
    [directory, displayProjects, pinned, roots, newDrafts, state.projectOrder],
  );
  const pinGroups = useMemo(() => {
    const groups = new Map<string, string>();
    for (const group of projectGroups)
      for (const { thread } of group.pins) groups.set(thread.id, group.id);
    return groups;
  }, [projectGroups]);
  const dndLookup = useMemo(
    () =>
      buildThreadDndLookup([
        ...threads,
        ...archives.threads.map((thread) => ({
          ...thread,
          isPinned: false,
          isArchived: true,
        })),
      ], pinGroups),
    [threads, archives.threads, pinGroups],
  );
  const reorderPin = usePinOrder(pinned, dndLookup);
  function handleDrop(decision: ThreadDropDecision) {
    switch (decision.kind) {
      case "project": {
        const ids = projectGroups.map(group => group.id);
        const next = insertAtEdge(ids, decision, id => id);
        if (next !== ids) updateState(current => ({
          ...current, projectOrder: mergeProjectOrder(current.projectOrder, next),
        }));
        return;
      }
      case "reorder-pin":
        reorderPin(decision);
        return;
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
      case "unpin":
        void sdk.threads.unpin({ threadId: decision.activeId }).catch(report);
        return;
      case "rejected":
        return;
    }
  }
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
    [threads, dndLookup],
  );
  const archivedTree = useMemo(
    () => buildThreadTree(archived),
    [archived],
  );
  const openNew = (id?: string) => {
    navigate.toCompose({ projectId: id, focusPrompt: true });
    props.onNavigate();
  };
  const removeProject = async (projectId: string) => {
    await projectRpc.call("deleteProject", { projectId });
  };
  // Mark all as read includes pins and children, even in collapsed families.
  const unread = useMemo(
    () => unreadIds(available, wokeAt),
    [available, wokeAt],
  );
  const markRead = useMarkRead(report);
  const markAllRead = unread.length ? {
    count: unread.length,
    pending: markRead.isPending,
    run: () => markRead.mutate(unread),
  } : undefined;
  const row = (node: ThreadNode, depth = 0): ReactNode => {
    const { thread } = node;
    return (
      <ThreadRow
        key={thread.id}
        now={now}
        markAllRead={markAllRead}
        node={node}
        pinColor={directory.threadAppearance[thread.id]?.color}
        pinIcon={directory.threadAppearance[thread.id]?.icon}
        depth={depth}
        project={projectNames.get(thread.projectId) ?? "Unknown project"}
        provider={providerNames.get(thread.providerId) ?? thread.providerId}
        parent={
          thread.parentThreadId ? titles.get(thread.parentThreadId) : undefined
        }
        activeThreadId={props.activeThreadId}
        expandSignal={expandedChildren.get(thread.id)}
        renderRow={row}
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
      />
    );
  };
  const pinnedRows = (pins: ThreadNode[]) => pins.length > 0 && (
    <ul aria-label="Pinned threads" className="m-0 list-none p-0">
      {pins.map((entry) => row(entry))}
    </ul>
  );
  const active = props.activeThreadId ? threadById.get(props.activeThreadId) : null;
  const activeChild = active?.parentThreadId ? active.id : null;
  const revealChild = (nodes: ThreadNode[]) =>
    activeChild && nodes.some((node) => containsThread(node, activeChild)) ? activeChild : null;
  const draftRow = (project: { id: string }) => (
    <li key={`new:${project.id}`}>
      <button
        type="button"
        onClick={() => openNew(project.id)}
        className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span role="img" aria-label="Draft" className="flex size-4 shrink-0 items-center justify-center">
          <StatusIcon status="draft" />
        </span>
        <span className="min-w-0 flex-1 truncate leading-5">New thread draft</span>
      </button>
    </li>
  );
  const threadCounts = new Map<string, number>();
  for (const thread of threads)
    threadCounts.set(
      thread.projectId,
      (threadCounts.get(thread.projectId) ?? 0) + 1,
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
          {status === "loading" ? (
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
              {projectGroups.map((group) => {
                const { repo: project, rows, pins, drafts, primaryRepoId } = group;
                return (
                  <Group
                    key={group.id}
                    id={group.id}
                    title={group.name}
                    reveal={revealChild(pins) ?? revealChild(rows)}
                    trailing={
                      group.isCrossRepoProject || project?.known ? (
                        <button
                          type="button"
                          data-project-new-thread={primaryRepoId ?? group.id}
                          aria-label={`New thread in ${group.name}`}
                          title="New thread"
                          // Keep the press away from the header's long press.
                          onPointerDown={(event) =>
                            event.stopPropagation()
                          }
                          onClick={(event) => {
                            event.stopPropagation();
                            openNew(primaryRepoId);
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
                      !project?.known ? (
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
                      !project || projectEdit?.id !== project.id ? null : projectEdit.kind === "rename" ? (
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
                    {pinnedRows(pins)}
                    {(rows.length > 0 || drafts.length > 0) && (
                      <ThreadRoots
                        label={group.name}
                        nodes={rows}
                        drafts={drafts}
                        activeThreadId={props.activeThreadId}
                        renderRow={(node) => row(node)}
                        renderDraft={draftRow}
                      />
                    )}
                  </Group>
                );
              })}
              {archived.length > 0 && (
                <Group
                  id="archive"
                  title="Archived"
                  count={archived.length}
                  icon={<ArchiveIcon />}
                >
                  <ThreadRoots
                    label="Archived"
                    nodes={archivedTree}
                    drafts={[]}
                    activeThreadId={props.activeThreadId}
                    renderRow={(node) => row(node)}
                    renderDraft={draftRow}
                  />
                </Group>
              )}
              {state.showSnoozed && snoozed.length > 0 && (
                <Group
                  id="snoozed"
                  title="Snoozed"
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
              {!archived.length &&
                (!state.showSnoozed || !snoozed.length) &&
                !projectGroups.length && (
                  <p className="p-2 text-xs text-muted-foreground">
                    No threads.{" "}
                    <button className="underline" onClick={() => openNew(props.activeProjectId || undefined)}>
                      New thread
                    </button>
                  </p>
                )}
            </>
          )}
        </div>
      </ThreadDndContext.Provider>
      <DragOverlay dropAnimation={null}>
        {dnd.activeId && dnd.state.dragMoved ? (
          <ThreadDragOverlay
            edge={dnd.state.insertion?.edge}
            title={projectGroups.find(group => group.id === dnd.activeId)?.name
              ?? titles.get(dnd.activeId) ?? "Thread"}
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
          <div className="mt-2">
            <InboxRow onNavigate={props.onNavigate} />
            {list}
          </div>
        </div>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.experimental_icons.register(inboxFallback);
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
      "Choose which sections appear below projects on this device.",
    component: SidebarDisplaySettings,
  });
  app.slots.experimental_threadList({
    id: "sidebar",
    title: "Threads",
    description:
      "Pinned and one-off threads grouped by project.",
    component: withQueries(ThreadsList),
  });
  app.composer.customize({
    id: "draft-tracking",
    scopes: ["new-thread"],
    banners: [{ id: "observe", chrome: "bare", component: DraftObserver }],
  });
});
