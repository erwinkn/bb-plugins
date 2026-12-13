import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

// Names for the ids in the ledger: thread titles and repos from BB, and cross-repo Projects from
// the Drive plugin's read-only `listProjects` RPC. Cached in memory: a page asks for every thread
// of its range, and a thread's title, repo and cross-repo Project rarely change. Past their TTL,
// cached names answer at once and are read again in the background.

const THREAD_TTL_MS = 10 * 60_000;
const DRIVE_PROJECTS_TTL_MS = 60_000;
const DRIVE_PROJECTS_RETRY_MS = 30_000;
const CONCURRENCY = 8;
const DRIVE_PLUGIN_ID = "drive";
const MAX_CACHED_THREADS = 20_000;

export interface ThreadInfo {
  title: string;
  projectId: string | null;
  deleted: boolean;
}

export interface DriveProject {
  id: string;
  name: string;
  repoIds: string[];
}

export interface DriveProjects {
  projects: DriveProject[];
  threadProjects: Record<string, string>;
}

export const EMPTY_DRIVE_PROJECTS: DriveProjects = {
  projects: [],
  threadProjects: {},
};

export interface Directory {
  // Every requested id has an entry: "Deleted thread" when BB says it is gone, its id when BB could
  // not answer (not cached).
  threads(ids: string[]): Promise<Map<string, ThreadInfo>>;
  // BB repo/project id → name.
  projects(): Promise<Map<string, string>>;
  // Cross-repo Projects and per-thread overrides from Drive. Empty without the plugin.
  driveProjects(): Promise<DriveProjects>;
}

const driveProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  color: z.string().optional(),
  icon: z.string().optional(),
  description: z.string().optional(),
  repoIds: z.array(z.string()),
});

const driveProjectsSchema = z.object({
  version: z.literal(1),
  projects: z.array(driveProjectSchema),
  threadProjects: z.record(z.string(), z.string()),
  threadAppearance: z
    .record(
      z.string(),
      z.object({ color: z.string().optional(), icon: z.string().optional() }),
    )
    .optional(),
});

export function bbDirectory(bb: Pick<BbPluginApi, "sdk">, now = Date.now): Directory {
  const threads = new Map<string, { info: ThreadInfo; at: number }>();
  // The stale threads being read again in the background.
  const refreshing = new Set<string>();
  let driveProjects: { at: number; retryAfterMs: number; value: DriveProjects } | null = null;
  let readingDriveProjects: Promise<DriveProjects> | null = null;

  // null when BB could not answer: the thread keeps the name it had (none, for this page, if it
  // had none) and is asked again next time. Only a 404 proves it deleted.
  async function readThread(threadId: string): Promise<ThreadInfo | null> {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      return {
        title: thread.title ?? thread.titleFallback ?? threadId,
        projectId: thread.projectId,
        deleted: thread.deletedAt !== null,
      };
    } catch (error) {
      if ((error as { status?: number }).status === 404)
        return { title: "Deleted thread", projectId: null, deleted: true };
      return null;
    }
  }

  async function fetchDriveProjects(): Promise<{ value: DriveProjects; ok: boolean }> {
    try {
      const response = await bb.sdk.plugins.callRpc({
        pluginId: DRIVE_PLUGIN_ID,
        method: "listProjects",
        input: {},
        outputSchema: driveProjectsSchema,
        signal: AbortSignal.timeout(5_000),
      });
      return {
        value: {
          projects: response.projects.map(({ id, name, repoIds }) => ({ id, name, repoIds })),
          threadProjects: response.threadProjects,
        },
        ok: true,
      };
    } catch {
      return { value: EMPTY_DRIVE_PROJECTS, ok: false };
    }
  }

  // Reads ids CONCURRENCY at a time. A failed read leaves the cache as it was: unnamed, or named as
  // before.
  async function readThreads(ids: string[]): Promise<void> {
    for (let index = 0; index < ids.length; index += CONCURRENCY) {
      const batch = ids.slice(index, index + CONCURRENCY);
      const infos = await Promise.all(batch.map(readThread));
      const at = now();
      batch.forEach((id, position) => {
        const info = infos[position];
        if (!info) return;
        threads.delete(id);
        threads.set(id, { info, at });
      });
    }
    while (threads.size > MAX_CACHED_THREADS) {
      const oldest = threads.keys().next();
      if (oldest.done) break;
      threads.delete(oldest.value);
    }
  }

  function readDriveProjects(): Promise<DriveProjects> {
    readingDriveProjects ??= fetchDriveProjects()
      .then(({ value, ok }) => {
        // On failure, keep any known data and back off before retrying so rapid polls don't hammer Drive.
        driveProjects = {
          at: now(),
          retryAfterMs: ok ? DRIVE_PROJECTS_TTL_MS : DRIVE_PROJECTS_RETRY_MS,
          value: ok ? value : (driveProjects?.value ?? value),
        };
        return driveProjects.value;
      })
      .finally(() => {
        readingDriveProjects = null;
      });
    return readingDriveProjects;
  }

  return {
    async threads(ids) {
      const at = now();
      const unique = [...new Set(ids)];
      const stale = unique.filter((id) => {
        const cached = threads.get(id);
        return cached !== undefined && at - cached.at > THREAD_TTL_MS && !refreshing.has(id);
      });
      // What is known now, should the reads below evict it.
      const known = new Map(unique.map((id) => [id, threads.get(id)?.info]));
      if (stale.length > 0) {
        for (const id of stale) refreshing.add(id);
        void readThreads(stale).finally(() => {
          for (const id of stale) refreshing.delete(id);
        });
      }
      // Never waits on another page's reads: a page reads the names it lacks itself.
      await readThreads(unique.filter((id) => known.get(id) === undefined));
      return new Map(ids.map((id) => [id, threads.get(id)?.info ?? known.get(id) ?? { title: id, projectId: null, deleted: false }]));
    },
    async projects() {
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      return new Map(projects.map((project) => [project.id, project.name]));
    },
    async driveProjects() {
      if (driveProjects === null) return readDriveProjects();
      if (now() - driveProjects.at > driveProjects.retryAfterMs) void readDriveProjects();
      return driveProjects.value;
    },
  };
}
