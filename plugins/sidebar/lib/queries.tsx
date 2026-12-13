import { useEffect, useRef, type ComponentType } from "react";
import {
  QueryClientProvider,
  queryOptions,
  replaceEqualDeep,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import {
  useRealtime,
  useRealtimeConnectionState,
  type PluginRpcClient,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { snapshotSchema, type InitiativeSnapshot } from "./project-tree-schema";
import type { projectModeContract } from "./project-mode-contract";
import type { snoozeContract } from "./snooze-contract";
import type { archiveContract, ArchivedThread } from "./archive-contract";
import { SNOOZE_CHANNEL, snoozeDocSchema, type SnoozeDoc } from "./snooze-schema";
import {
  SNOOZE_PRESETS_CHANNEL,
  snoozePresetsDocSchema,
  type SnoozePresetsDoc,
} from "./snooze-presets";
import { INITIATIVE_THREADS_CHANGED } from "./project-mode-names";
import { READ_TIMEOUT_MS, withReadTimeout } from "./read-timeout";
import { isLive, refresh, sidebarQueryClient } from "./query";

/**
 * Every query the sidebar makes: its key, how it reads, and how a change
 * reaches it. Realtime signals refresh the keys they name (QuerySync below);
 * a slow safety poll retries a missing first snapshot. Every read
 * has a deadline: `refresh` waits for a read in flight, so one that never
 * settles would hold every refresh after it.
 */
export const SAFETY_POLL_MS = 60_000;

/** Every read's deadline. */
const deadline = <T,>(read: Promise<T>) =>
  withReadTimeout(read, READ_TIMEOUT_MS, "The sidebar server did not answer in time.");

export const queryKeys = {
  tree: ["initiative-threads"] as const,
  snoozes: ["snoozes"] as const,
  snoozePresets: ["snooze-presets"] as const,
  archives: ["archives"] as const,
};

/** The queries saved for a cold open, by root key, with what their data must pass. */
const PERSISTED = {
  [queryKeys.tree[0]]: snapshotSchema,
  [queryKeys.snoozes[0]]: snoozeDocSchema,
  [queryKeys.snoozePresets[0]]: snoozePresetsDocSchema,
};

export const queryClient = () => sidebarQueryClient(PERSISTED);

type ModeApi = PluginRpcClient<typeof projectModeContract>;

/**
 * Active Initiatives and their membership. Null is unknown: the server is still
 * on its first read (its signal follows). Only a confirmed answer replaces a
 * known set; a non-answer keeps it, and without one, a failed first read is
 * an error, which ends the wait without caching anything.
 */
export const treeQuery = (api: ModeApi) =>
  queryOptions({
    queryKey: queryKeys.tree,
    queryFn: async ({ client }): Promise<InitiativeSnapshot | null> => {
      const result = await deadline(api.call("initiativeThreads", null));
      if (result.status === "failed")
        throw new Error("The server's first read of the Initiative threads failed.");
      if (result.status === "loading")
        return client.getQueryData<InitiativeSnapshot | null>(queryKeys.tree) ?? null;
      return snapshotSchema.parse({
        threadIds: result.available ? result.threadIds : [],
        projects: result.available ? result.projects ?? [] : [],
      });
    },
    // Healthy snapshots refresh on the server's change signal and reconnect.
    // Retry a failed or missing first snapshot even if its signal was lost.
    refetchInterval: ({ state }) =>
      state.data && !state.error ? false : SAFETY_POLL_MS,
  });

type Revisioned = { revision: number };

/**
 * Keeps the newer of two revisioned documents: an answer that was in flight
 * while a signal or a write landed a newer one must not roll it back. A
 * document restored from storage never outranks the server's.
 */
function newerDoc<Doc extends Revisioned>(
  client: QueryClient,
  queryKey: QueryKey,
  next: Doc,
): Doc {
  const state = client.getQueryState<Doc>(queryKey);
  return state?.data && isLive(state.dataUpdatedAt) && state.data.revision > next.revision
    ? state.data
    : next;
}
/** Writes a document (a signal's, a write's answer) unless the cache holds a newer one. */
export function applyDoc<Doc extends Revisioned>(
  client: QueryClient,
  queryKey: QueryKey,
  doc: Doc,
) {
  client.setQueryData(queryKey, newerDoc(client, queryKey, doc));
}
/**
 * The same rule where a read's answer enters the cache: a write that landed
 * after the read returned, but before its answer was stored, stays.
 */
const keepNewer = (queryKey: QueryKey) => (old: unknown, next: unknown) =>
  replaceEqualDeep(old, newerDoc(queryClient(), queryKey, next as Revisioned));

type SnoozeApi = PluginRpcClient<typeof snoozeContract>;
export const snoozesQuery = (api: SnoozeApi) =>
  queryOptions({
    queryKey: queryKeys.snoozes,
    queryFn: async (): Promise<SnoozeDoc> =>
      snoozeDocSchema.parse(await deadline(api.call("getSnoozes", null))),
    structuralSharing: keepNewer(queryKeys.snoozes),
  });
export const snoozePresetsQuery = (api: SnoozeApi) =>
  queryOptions({
    queryKey: queryKeys.snoozePresets,
    queryFn: async (): Promise<SnoozePresetsDoc> =>
      snoozePresetsDocSchema.parse(await deadline(api.call("getSnoozePresets", null))),
    structuralSharing: keepNewer(queryKeys.snoozePresets),
  });

function sidebarThread(thread: ArchivedThread): PluginSidebarThread {
  return {
    ...thread,
    lifecycleOwnerThreadId: null,
    parentNotifications: "auto",
    sourceThreadId: null,
    status: "idle",
    runtimeStatus: "idle",
    queuedWork: "none",
    pinnedAt: null,
    pinSortKey: null,
    isHidden: false,
    displayTitle: thread.title ?? thread.titleFallback ?? thread.id,
    href: `/projects/${encodeURIComponent(thread.projectId)}/threads/${encodeURIComponent(thread.id)}`,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    hasPendingInteraction: false,
    activity: {
      workflows: 0,
      backgroundAgents: 0,
      backgroundCommands: 0,
      planMode: 0,
    },
    indicator: "none",
    indicatorLabel: null,
    isUnread: false,
    isPinned: false,
    isArchived: true,
    host: null,
    lastReadAt: null,
    latestAttentionAt: thread.updatedAt,
    environment: thread.environmentId
      ? {
          id: thread.environmentId,
          name: thread.environmentName,
          path: thread.environmentPath,
          isWorktree: thread.environmentIsWorktree,
          branchName: thread.environmentBranchName,
          providerId: thread.environmentProviderId,
          workspaceDisplayKind: thread.environmentWorkspaceDisplayKind,
        }
      : null,
  };
}

/** Every archived thread, read page by page; only while the Archived list shows. */
export const archivesQuery = (api: PluginRpcClient<typeof archiveContract>) =>
  queryOptions({
    queryKey: queryKeys.archives,
    queryFn: async ({ signal }): Promise<PluginSidebarThread[]> => {
      const result: PluginSidebarThread[] = [];
      for (let offset = 0; ; offset += 200) {
        const page = await deadline(api.call("listArchived", { offset }));
        // The list closed meanwhile (useArchives cancels the read): no more pages.
        signal.throwIfAborted();
        result.push(...page.map(sidebarThread));
        if (page.length < 200) break;
      }
      return [...new Map(result.map((thread) => [thread.id, thread])).values()];
    },
  });

/**
 * Routes the plugin's realtime signals to the queries they concern. A signal
 * carrying the new document applies it; the rest refresh their keys. Signals
 * are not replayed, so a reconnection refreshes everything.
 */
function QuerySync() {
  const client = useQueryClient();
  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (connection === "connected" && previous.current !== "connected") refresh(client, []);
    previous.current = connection;
  }, [client, connection]);
  useRealtime(INITIATIVE_THREADS_CHANGED, () => refresh(client, queryKeys.tree));
  useRealtime("archives-changed", () => refresh(client, queryKeys.archives));
  useRealtime(SNOOZE_CHANNEL, (payload) => {
    const parsed = snoozeDocSchema.safeParse(payload);
    if (parsed.success) applyDoc(client, queryKeys.snoozes, parsed.data);
  });
  useRealtime(SNOOZE_PRESETS_CHANNEL, (payload) => {
    const parsed = snoozePresetsDocSchema.safeParse(payload);
    if (parsed.success) applyDoc(client, queryKeys.snoozePresets, parsed.data);
  });
  return null;
}

/** A slot component with the sidebar's QueryClient and realtime routing around it. */
export function withQueries<Props extends object>(
  Component: ComponentType<Props>,
): ComponentType<Props> {
  function WithQueries(props: Props) {
    return (
      <QueryClientProvider client={queryClient()}>
        <QuerySync />
        <Component {...props} />
      </QueryClientProvider>
    );
  }
  return WithQueries;
}
