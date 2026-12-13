import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { join } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";

import { contract } from "./shared/contract";
import { DRIVE_CHANGED, PROJECTS_CHANGED, type DriveChanged } from "./shared/signal";
import { baseName, isImage, mimeTypeOf, type DriveScope } from "./shared/files";
import { DriveError, DriveFs, topLevel } from "./server/drive-fs";
import { driveInstructions } from "./server/instructions";
import { Projects } from "./server/projects";
import { registerProjectsCli } from "./server/projects-cli";
import type { BbRepo } from "./shared/projects";
import { Scopes } from "./server/scopes";

/** A drive's watch lives this long after the tab last read it; an open tab reads at least every minute. */
const WATCH_IDLE_MS = 5 * 60_000;
const SWEEP_MS = 60_000;

export default function plugin(bb: BbPluginApi) {
  const drives = new DriveFs();
  let projects: Projects | undefined;
  const notifySidebar = async () => {
    await bb.sdk.plugins.callRpc({
      pluginId: "sidebar", method: "projectsChanged", input: {}, outputSchema: z.unknown(),
    });
  };
  const registry = () =>
    (projects ??= new Projects(join(bb.server.experimental_dataDir, "plugins", bb.pluginId), () => {
      bb.realtime.publish(PROJECTS_CHANGED, { at: Date.now() });
      void notifySidebar().catch(() => {});
    }));
  registerProjectsCli(bb, registry);
  bb.http.route("GET", "/projects", (c) => {
    c.header("cache-control", "no-store");
    return c.json(registry().read());
  }, { auth: "local" });

  // One local BB directory read for the picker and standalone scope labels across tabs.
  let directory: { at: number; repos: Promise<BbRepo[]> } | undefined;
  const repos = async () => {
    if (directory && Date.now() - directory.at < 30_000) return directory.repos;
    const pending = bb.sdk.projects.list().then((items) => items.map(({ id, name, sources }) => ({
      id, name, path: sources?.find((s) => s.isDefault)?.path ?? sources?.[0]?.path ?? null,
    })));
    directory = { at: Date.now(), repos: pending };
    void pending.catch(() => { if (directory?.repos === pending) directory = undefined; });
    return pending;
  };

  let scopes: Scopes | undefined;
  // The data directory is read on first use, not while the factory runs.
  const getScopes = () =>
    (scopes ??= new Scopes(bb.server.experimental_dataDir, async (threadId) => {
      const thread = await bb.sdk.threads.get({ threadId });
      return { parentThreadId: thread.parentThreadId ?? null, projectId: thread.projectId || null };
    }, () => registry().read()));
  let ended = false;

  // Watches only the drives a Drive tab is showing, so thousands of idle thread folders cost nothing.
  const watches = new Map<string, { stop: Promise<() => void>; touchedAt: number }>();
  const touch = (scope: DriveScope, scopeId: string, root: string) => {
    if (ended) return;
    const key = `${scope}:${scopeId}`;
    const known = watches.get(key);
    if (known) {
      known.touchedAt = Date.now();
      return;
    }
    const signal: DriveChanged = { scope, scopeId };
    const entry = { stop: Promise.resolve(() => {}), touchedAt: Date.now() };
    entry.stop = drives
      .watch(
        root,
        () => {
          if (!ended) bb.realtime.publish(DRIVE_CHANGED, signal);
        },
        (message) => bb.log.warn(message),
        // The folder was deleted whole: forget this watch, so the next read arms a new one.
        () => {
          if (watches.get(key) === entry) watches.delete(key);
        },
      )
      .then((stop) => {
        // Disposed while the watch was starting.
        if (ended) stop();
        return stop;
      })
      .catch((error: unknown) => {
        bb.log.warn(`Drive watch failed for ${root}: ${String(error)}`);
        if (watches.get(key) === entry) watches.delete(key);
        return () => {};
      });
    watches.set(key, entry);
  };
  const sweep = setInterval(() => {
    for (const [key, watch] of watches)
      if (Date.now() - watch.touchedAt > WATCH_IDLE_MS) {
        watches.delete(key);
        void watch.stop.then((stop) => stop());
      }
  }, SWEEP_MS);
  sweep.unref?.();

  const drive = (threadId: string, scope: DriveScope, expectedProjectId?: string) =>
    getScopes().drive(threadId, scope, expectedProjectId);

  bb.rpc.register(contract, {
    listProjects: () => registry().read(),
    listBbRepos: async () => ({ repos: await repos() }),
    saveProject: (project) => registry().save(project),
    deleteProject: ({ id }) => registry().delete(id),
    setThreadProject: (input) => registry().assign(input),
    setThreadAppearance: (input) => registry().appearance(input),
    resolveScopes: async ({ threadId }) => {
      const s = getScopes();
      const resolution = await s.resolve(threadId, true);
      const { rootThreadId } = resolution;
      const project = s.projectFor(threadId, resolution);
      const projectId = project?.id ?? resolution.projectId;
      const projectName = project?.name ?? (projectId
        ? (await repos().catch(() => [])).find((r) => r.id === projectId)?.name ?? null
        : null);
      return {
        rootThreadId,
        threadPath: s.threadRoot(rootThreadId),
        projectId,
        projectName,
        isCrossRepoProject: !!project,
        projectPath: projectId ? s.projectRoot(projectId) : null,
      };
    },
    list: async ({ threadId, scope, expectedProjectId }) => {
      const { root, scopeId } = await drive(threadId, scope, expectedProjectId);
      touch(scope, scopeId, root);
      return drives.list(root);
    },
    read: async ({ threadId, scope, expectedProjectId, path }) => {
      const { root, scopeId } = await drive(threadId, scope, expectedProjectId);
      touch(scope, scopeId, root);
      return drives.read(root, path);
    },
    save: async ({ threadId, scope, expectedProjectId, path, text, base }) => {
      const { root } = await drive(threadId, scope, expectedProjectId);
      return drives.save(root, path, text, base);
    },
    change: async ({ threadId, scope, expectedProjectId, change }) => {
      const { root } = await drive(threadId, scope, expectedProjectId);
      await drives.change(root, change);
      return null;
    },
  });

  // Raw bytes for the image preview and downloads. Only images are ever served inline, and the
  // sandbox policy keeps an SVG's scripts from running even when opened on its own.
  bb.http.route(
    "GET",
    "/raw",
    async (c) => {
      const q = new URL(c.req.url).searchParams;
      const threadId = q.get("threadId") ?? "";
      const scope = q.get("scope");
      const expectedProjectId = q.get("expectedProjectId") ?? undefined;
      const path = q.get("path") ?? "";
      try {
        if (scope !== "thread" && scope !== "project") throw new DriveError("Unknown scope.");
        const { root } = await drive(threadId, scope, expectedProjectId);
        // Streams from the handle that was checked, so a later swap of the path can't redirect it.
        const { handle, stat: facts } = await drives.open(root, path);
        const inline = isImage(path) && q.get("download") !== "1";
        return new Response(Readable.toWeb(handle.createReadStream()) as ReadableStream, {
          headers: {
            "content-type": isImage(path) ? mimeTypeOf(path, "image") : "application/octet-stream",
            "content-length": String(facts.size),
            "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(baseName(path))}`,
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          },
        });
      } catch (error) {
        if (error instanceof DriveError) return c.json({ error: error.message }, 404);
        bb.log.warn(`Drive raw read failed: ${String(error)}`);
        return c.json({ error: "Couldn't read the file." }, 500);
      }
    },
    { auth: "local" },
  );

  // Keep each live thread's resolution warm, so `configure` (synchronous) knows the real root.
  const warm = ({ thread }: { thread: { id: string } }) => {
    if (!ended) void getScopes().resolve(thread.id, true).catch(() => {});
  };
  bb.events.on("thread.created", warm);
  bb.events.on("thread.active", warm);
  bb.events.on("thread.idle", warm);
  // A thread moved under another parent takes its whole subtree to another root.
  bb.events.on("experimental_thread.parentChanged", () => {
    if (!ended) getScopes().forget();
  });

  bb.agents.configure((ctx) => {
    const s = getScopes();
    const resolution = s.peek(ctx.thread, ctx.project.id || null);
    const { rootThreadId, guessed } = resolution;
    const project = s.projectFor(ctx.thread.id, resolution);
    const projectId = project?.id ?? resolution.projectId;
    // A guess now means a walk for the next configure.
    if (guessed) void s.resolve(ctx.thread.id, true).catch(() => {});
    let threadPath: string, projectPath: string | null;
    try {
      threadPath = s.threadRoot(rootThreadId);
      projectPath = projectId ? s.projectRoot(projectId) : null;
    } catch {
      return { tools: [], skills: [] };
    }
    return {
      tools: [],
      skills: [],
      instructions: driveInstructions({
        threadPath,
        threadTop: topLevel(threadPath),
        project,
        projectPath,
        projectTop: projectPath ? topLevel(projectPath) : null,
      }),
    };
  });

  bb.onDispose(async () => {
    ended = true;
    clearInterval(sweep);
    const stops = await Promise.all([...watches.values()].map((w) => w.stop));
    watches.clear();
    for (const stop of stops) stop();
  });
}
