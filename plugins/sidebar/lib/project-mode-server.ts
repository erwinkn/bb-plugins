import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { INITIATIVE_THREADS_CHANGED } from "./project-mode-names";
import { createThreadForest, initiativeThreadIds } from "./initiative-threads";
import { READ_TIMEOUT_MS, withReadTimeout } from "./read-timeout";
import { treeSchema, type InitiativeSnapshot } from "./project-tree-schema";
import { projectModeContract } from "./project-mode-contract";

/** The Initiatives plugin, which serves the tree. */
export const INITIATIVES_PLUGIN_ID = "initiatives";
const initiativesRunning = async (bb: BbPluginApi) =>
  (await bb.sdk.plugins.list()).plugins.some(
    (p) => p.id === INITIATIVES_PLUGIN_ID && p.enabled && p.status === "running",
  );
// BB refuses a call to a missing or stopped plugin, so only a failed read pays
// for the full plugin list, to tell those apart from a running Initiatives
// that failed. Null means Initiatives is not running.
const readTree = async (bb: BbPluginApi) => {
  try {
    return await bb.sdk.plugins.callRpc({
      pluginId: INITIATIVES_PLUGIN_ID,
      method: "tree",
      input: null,
      outputSchema: treeSchema,
    });
  } catch (cause: unknown) {
    if (!(await initiativesRunning(bb))) return null;
    throw cause;
  }
};

type Snapshot = InitiativeSnapshot & { available: boolean };
const snapshotKey = (s: Snapshot) =>
  JSON.stringify([s.available, [...s.threadIds].sort(), s.projects]);

// A walk reads the tree and the thread list, so walks start at least this far
// apart however often the snapshot is read.
export const MIN_WALK_INTERVAL_MS = 30_000;

export function registerProjectMode(bb: BbPluginApi) {
  const forest = createThreadForest(bb);
  // The hidden thread ids (Initiative threads and all their descendants) as of
  // the last finished walk, shared by every client. `initiativeThreads`
  // answers from it, so no caller waits on Initiatives. A walk that fails or
  // stalls leaves the snapshot as it was; without one yet the answer is
  // "failed", never an empty confirmed snapshot.
  let snapshot: Snapshot | null = null;
  let firstReadFailed = false;
  // At most one walk runs; a ledger change announced meanwhile (or within the
  // interval) marks the snapshot dirty and earns one more walk, once allowed.
  let walking: AbortController | null = null;
  let walkStartedAt = -Infinity;
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const readSnapshot = async (
    controller: AbortController,
  ): Promise<Snapshot> => {
    const tree = await withReadTimeout(readTree(bb));
    if (!tree) return { available: false, threadIds: [], projects: [] };
    const walk = forest.withDescendants(initiativeThreadIds(tree), controller.signal);
    try {
      const threadIds = await withReadTimeout(
        walk,
        READ_TIMEOUT_MS,
        "Reading the Initiative thread descendants took too long.",
      );
      // Include row changes in the signal even when membership is unchanged.
      const projects = tree.projects.filter((project) => !project.paused)
        .map(({ formerThreadIds, ...project }) => project);
      return { available: true, threadIds, projects };
    } finally {
      // A timed-out walk stops its read before the next one may start.
      controller.abort();
      await walk.catch(() => {});
    }
  };
  const refreshSnapshot = (ledgerChanged = false) => {
    if (ledgerChanged) dirty = true;
    if (walking || timer) return;
    const wait = walkStartedAt + MIN_WALK_INTERVAL_MS - Date.now();
    if (wait > 0) {
      if (dirty)
        timer = setTimeout(() => {
          timer = undefined;
          refreshSnapshot();
        }, wait);
      return;
    }
    dirty = false;
    walkStartedAt = Date.now();
    const controller = (walking = new AbortController());
    readSnapshot(controller)
      .then(
        (next) => {
          const changed = !snapshot || snapshotKey(snapshot) !== snapshotKey(next);
          snapshot = next;
          firstReadFailed = false;
          if (changed) bb.realtime.publish(INITIATIVE_THREADS_CHANGED, {});
        },
        (cause: unknown) => {
          bb.log.warn(
            `Reading the Initiative thread ids failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
          // Clients waiting on the first read hear that it failed.
          if (!snapshot && !firstReadFailed) {
            firstReadFailed = true;
            bb.realtime.publish(INITIATIVE_THREADS_CHANGED, {});
          }
        },
      )
      // A walk that outlives a plugin reload finds its API handle stale.
      .catch(() => {})
      .finally(() => {
        walking = null;
        if (dirty) refreshSnapshot();
      });
  };
  bb.onDispose(() => {
    dirty = false;
    clearTimeout(timer);
    walking?.abort();
  });
  bb.rpc.register(projectModeContract, {
    initiativeThreads: () => {
      refreshSnapshot();
      return snapshot
        ? { ...snapshot, status: "ready" as const }
        : {
            available: false,
            threadIds: [],
            projects: [],
            status: firstReadFailed ? ("failed" as const) : ("loading" as const),
          };
    },
    initiativesChanged: () => {
      refreshSnapshot(true);
      return { ok: true as const };
    },
  });
  return {
    /** A move made through the Sidebar, which BB announces to no plugin. */
    threadMoved: (threadId: string, parentThreadId: string | null) => {
      forest.moved(threadId, parentThreadId);
      refreshSnapshot(true);
    },
  };
}
