import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Readable } from "node:stream";

import { contract } from "./shared/contract";
import { DRIVE_CHANGED, type DriveChanged } from "./shared/signal";
import { baseName, isImage, mimeTypeOf, type DriveScope } from "./shared/files";
import { DriveError, DriveFs, topLevel } from "./server/drive-fs";
import { driveInstructions } from "./server/instructions";
import { Scopes } from "./server/scopes";

/** A drive's watch lives this long after the tab last read it; an open tab reads at least every minute. */
const WATCH_IDLE_MS = 5 * 60_000;
const SWEEP_MS = 60_000;

export default function plugin(bb: BbPluginApi) {
  const drives = new DriveFs();
  let scopes: Scopes | undefined;
  // The data directory is read on first use, not while the factory runs.
  const getScopes = () =>
    (scopes ??= new Scopes(bb.server.experimental_dataDir, async (threadId) => {
      const thread = await bb.sdk.threads.get({ threadId });
      return { parentThreadId: thread.parentThreadId ?? null, projectId: thread.projectId || null };
    }));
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

  const drive = async (threadId: string, scope: DriveScope) => getScopes().drive(threadId, scope);

  bb.rpc.register(contract, {
    resolveScopes: async ({ threadId }) => {
      const s = getScopes();
      const { rootThreadId, projectId } = await s.resolve(threadId, true);
      return {
        rootThreadId,
        threadPath: s.threadRoot(rootThreadId),
        projectId,
        projectPath: projectId ? s.projectRoot(projectId) : null,
      };
    },
    list: async ({ threadId, scope }) => {
      const { root, scopeId } = await drive(threadId, scope);
      touch(scope, scopeId, root);
      return drives.list(root);
    },
    read: async ({ threadId, scope, path }) => {
      const { root, scopeId } = await drive(threadId, scope);
      touch(scope, scopeId, root);
      return drives.read(root, path);
    },
    save: async ({ threadId, scope, path, text, base }) => {
      const { root } = await drive(threadId, scope);
      return drives.save(root, path, text, base);
    },
    change: async ({ threadId, scope, change }) => {
      const { root } = await drive(threadId, scope);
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
      const path = q.get("path") ?? "";
      try {
        if (scope !== "thread" && scope !== "project") throw new DriveError("Unknown scope.");
        const { root } = await drive(threadId, scope);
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
    const { rootThreadId, projectId, guessed } = s.peek(ctx.thread, ctx.project.id || null);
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
