import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { createProjectOrderStore } from "./project-order-store";
import {
  ADVENTURE_WORKERS_CHANGED,
  INITIATIVES_CHANGED,
  INITIATIVE_THREADS_CHANGED,
} from "./project-mode-names";
import { createThreadForest, initiativeThreadIds } from "./initiative-threads";
import { READ_TIMEOUT_MS, withReadTimeout } from "./read-timeout";
import { createWorkerFacts } from "./adventure-workers-server";
import { treeSchema } from "./project-tree-schema";
import {
  createReplySchema,
  MAX_ANCESTRY,
  projectModeContract,
} from "./project-mode-contract";

/** The Initiatives plugin, which serves the tree. */
export const INITIATIVES_PLUGIN_ID = "initiatives";
const initiativesRunning = async (bb: BbPluginApi) =>
  (await bb.sdk.plugins.list()).plugins.some(
    (p) => p.id === INITIATIVES_PLUGIN_ID && p.enabled && p.status === "running",
  );
const requireRunning = async (bb: BbPluginApi) => {
  if (!(await initiativesRunning(bb))) throw new Error("The Adventures plugin is not running.");
};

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

type ThreadIdsSnapshot = { available: boolean; threadIds: string[] };
const snapshotKey = (s: ThreadIdsSnapshot) =>
  JSON.stringify([s.available, [...s.threadIds].sort()]);

// A walk reads the tree and the thread list, so walks start at least this far
// apart however often the snapshot is read.
export const MIN_WALK_INTERVAL_MS = 30_000;

export const MODE_TTL_MS = 3_000;

export function registerProjectMode(bb: BbPluginApi) {
  const order = createProjectOrderStore(bb);
  const forest = createThreadForest(bb);
  // The hidden thread ids (Initiative threads and all their descendants) as of
  // the last finished walk, shared by every client. `initiativeThreads`
  // answers from it, so no caller waits on Initiatives. A walk that fails or
  // stalls leaves the snapshot as it was; without one yet the answer is
  // "failed", never an empty confirmed snapshot.
  let snapshot: ThreadIdsSnapshot | null = null;
  let firstReadFailed = false;
  // At most one walk runs; a ledger change announced meanwhile (or within the
  // interval) marks the snapshot dirty and earns one more walk, once allowed.
  let walking: AbortController | null = null;
  let walkStartedAt = -Infinity;
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const readSnapshot = async (
    controller: AbortController,
  ): Promise<ThreadIdsSnapshot> => {
    const tree = await withReadTimeout(readTree(bb));
    if (!tree) return { available: false, threadIds: [] };
    const walk = forest.withDescendants(initiativeThreadIds(tree), controller.signal);
    try {
      const threadIds = await withReadTimeout(
        walk,
        READ_TIMEOUT_MS,
        "Reading the Initiative thread descendants took too long.",
      );
      return { available: true, threadIds };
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
  const workerFacts = createWorkerFacts(
    bb,
    (projectId) =>
      bb.sdk.plugins.callRpc({
        pluginId: INITIATIVES_PLUGIN_ID,
        method: "overview",
        input: { projectId, detail: "summary" },
        outputSchema: z.unknown(),
      }),
    // Clients showing that Adventure read its facts again; the tree stays.
    (projectId) => bb.realtime.publish(ADVENTURE_WORKERS_CHANGED, { projectId }),
  );
  bb.onDispose(() => {
    workerFacts.dispose();
    dirty = false;
    clearTimeout(timer);
    walking?.abort();
  });
  // The last tree served and its revision. The random epoch keeps a revision
  // from an earlier server instance from ever matching a new tree.
  const epoch = Math.random().toString(36).slice(2, 10);
  let served = { json: "", revision: "" };
  let count = 0;
  const revisionOf = (json: string) => {
    if (json !== served.json) served = { json, revision: `${epoch}:${++count}` };
    return served.revision;
  };
  // The Adventures the last tree read listed; null before the first one.
  let listed: ReadonlySet<string> | null = null;
  const loadMode = async () => {
    // A caller can wait for an obsolete read and then a fresh one. Both
    // snapshots must fit inside the client deadline.
    const budget = READ_TIMEOUT_MS / 2;
    const deadline = Date.now() + budget;
    const tree = await withReadTimeout(readTree(bb), budget);
    if (!tree) return null;
    const ids = tree.projects.map(project => project.id);
    listed = new Set(ids);
    workerFacts.retain(listed);
    const revision = revisionOf(JSON.stringify(tree));
    try {
      const doc = await withReadTimeout(
        order.sync(ids), Math.max(0, deadline - Date.now()), "Reading the project order took too long.",
      );
      return { tree, revision, order: doc, orderError: null };
    } catch (cause) {
      const orderError = cause instanceof Error ? cause.message : String(cause);
      bb.log.warn(`Could not sync the project order: ${orderError}`);
      return { tree, revision, order: null, orderError };
    }
  };
  type Mode = Awaited<ReturnType<typeof loadMode>>;
  let cached: { mode: Mode; expires: number } | null = null;
  let pending: { generation: number; read: Promise<Mode> } | null = null;
  let generation = 0;
  const invalidateMode = () => {
    generation++;
    cached = null;
  };
  const readMode = async (required = generation): Promise<Mode> => {
    if (cached && Date.now() < cached.expires) return cached.mode;
    if (pending) {
      if (pending.generation >= required) return pending.read;
      // This caller saw a change after the outstanding read started.
      await pending.read.catch(() => undefined);
      return readMode(required);
    }
    const started = generation;
    const read = loadMode();
    pending = { generation: started, read };
    try {
      const mode = await read;
      if (generation === started) cached = { mode, expires: Date.now() + MODE_TTL_MS };
      return mode;
    } finally {
      pending = null;
    }
  };
  bb.rpc.register(projectModeContract, {
    projectMode: async (input) => {
      const mode = await readMode();
      if (!mode) return { available: false, tree: null, order: null, orderError: null };
      const { revision, ...result } = mode;
      if (!input) return { available: true, ...result };
      const unchanged = input.known === revision;
      return { available: true, ...result, tree: unchanged ? null : mode.tree, revision, unchanged };
    },
    // An Adventure the last tree no longer lists is never read.
    adventureWorkers: ({ projectId }) => ({
      workers:
        listed && !listed.has(projectId)
          ? null
          : (workerFacts.read([projectId])[projectId] ?? null),
    }),
    initiativeThreads: () => {
      refreshSnapshot();
      return snapshot
        ? { ...snapshot, status: "ready" as const }
        : {
            available: false,
            threadIds: [],
            status: firstReadFailed ? ("failed" as const) : ("loading" as const),
          };
    },
    threadAncestry: async ({ threadId }) => {
      const links: { id: string; parentThreadId: string | null }[] = [];
      const seen = new Set<string>();
      for (let id: string | null = threadId; id && !seen.has(id) && links.length < MAX_ANCESTRY; ) {
        seen.add(id);
        let thread;
        try {
          thread = await bb.sdk.threads.get({ threadId: id });
        } catch (cause) {
          // A deleted ancestor ends the chain; the links below it still help.
          if (!links.length) throw cause;
          break;
        }
        links.push({ id, parentThreadId: thread.parentThreadId });
        id = thread.parentThreadId;
      }
      return { links };
    },
    saveProjectOrder: async ({ expectedRevision, order: ids }) => {
      const saved = await order.save(expectedRevision, ids);
      invalidateMode();
      return saved;
    },
    renameTreeProject: async ({ projectId, name }) => {
      await requireRunning(bb);
      const result = await bb.sdk.plugins.callRpc({
        pluginId: INITIATIVES_PLUGIN_ID,
        method: "command",
        input: { projectId, command: { action: "edit", name } },
        outputSchema: z.unknown(),
      });
      invalidateMode();
      return result;
    },
    setTreeProjectAppearance: async ({ projectId, icon, color }) => {
      await requireRunning(bb);
      const result = await bb.sdk.plugins.callRpc({
        pluginId: INITIATIVES_PLUGIN_ID,
        method: "command",
        input: {
          projectId,
          command: {
            action: "appearance",
            ...(icon !== undefined ? { icon } : {}),
            ...(color !== undefined ? { color } : {}),
          },
        },
        outputSchema: z.unknown(),
      });
      invalidateMode();
      return result;
    },
    archiveTreeProject: async ({ projectId }) => {
      await requireRunning(bb);
      const result = await bb.sdk.plugins.callRpc({
        pluginId: INITIATIVES_PLUGIN_ID,
        method: "command",
        input: { projectId, command: { action: "archive" } },
        outputSchema: z.unknown(),
      });
      invalidateMode();
      bb.realtime.publish(INITIATIVES_CHANGED, { projectId });
      refreshSnapshot(true);
      return result;
    },
    createInitiative: async ({ name, objective, memberProjectIds, key }) => {
      await requireRunning(bb);
      const reply = await bb.sdk.plugins.callRpc({
        pluginId: INITIATIVES_PLUGIN_ID,
        method: "command",
        input: {
          command: {
            action: "create",
            name,
            objective,
            memberProjectIds,
            coordinator: {
              kind: "new",
              bbProjectId: memberProjectIds[0],
              environment: { type: "project-default" },
            },
          },
          key,
        },
        outputSchema: createReplySchema,
      });
      // A settled refusal is an answer, not an error: the client renews the
      // key only for those.
      if ("write" in reply && reply.write !== "done")
        return { write: reply.write, message: reply.message };
      const created = "write" in reply ? reply.answer : reply;
      // The Adventures plugin announces the new Adventure itself; this
      // also covers a reply that lands before its signal.
      invalidateMode();
      bb.realtime.publish(INITIATIVES_CHANGED, {});
      refreshSnapshot(true);
      return {
        write: "done" as const,
        projectId: created.project.id,
        coordinatorThreadId: created.project.coordinatorThreadId ?? null,
        note: created.note ?? null,
      };
    },
    initiativesChanged: (payload) => {
      invalidateMode();
      bb.realtime.publish(INITIATIVES_CHANGED, payload);
      refreshSnapshot(true);
      workerFacts.changed(payload.projectId);
      return { ok: true as const };
    },
    reportReadTimeout: (r) => {
      bb.log.warn(
        `An Initiatives tree read timed out in a client: elapsedMs=${r.elapsedMs} hidden=${r.hidden} online=${r.online} sinceVisibleMs=${r.sinceVisibleMs} hiddenDuringRead=${r.hiddenDuringRead}`,
      );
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
