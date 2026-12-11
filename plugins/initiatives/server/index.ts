import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { contract } from "../shared/contract";
import { create } from "../shared/actions";
import { Store } from "./db";
import { Reads } from "./read";
import { settings } from "./settings";
import { Lifecycle } from "./lifecycle";
import { Drives } from "./drive";
import { GithubPrs, PullRequests } from "./prs";
import { Context } from "./context";
import { Actions, registerTools } from "./tools";
import { cli, retireIdle } from "./cli";
import { runtime } from "./runtime";

import { Housekeeper } from "./housekeeper";

export default async function plugin(bb: BbPluginApi) {
  let timer: ReturnType<typeof setTimeout> | undefined,
    ended = false;
  const changed = (structural = false) => {
    if (!ended) bb.realtime.publish("initiatives-changed", { structural });
  };
  const store = new Store(bb.storage.database(), (structural) => {
    changed(structural);
    if (structural && !timer)
      timer = setTimeout(() => {
        timer = undefined;
        void rt.publishRoles().catch((e) => bb.log.warn(String(e)));
        void bb.sdk.plugins
          .callRpc({
            pluginId: "sidebar",
            method: "initiativesChanged",
            input: {},
            outputSchema: z.object({ ok: z.literal(true) }),
          })
          .catch(() => {});
      }, 250);
  });
  const reads = new Reads(store),
    preferences = settings(bb),
    keeper = new Housekeeper(bb, store),
    life = new Lifecycle(bb.sdk, store, reads, preferences, (e) => bb.log.warn(String(e)), keeper.schedule);
  await Promise.all([preferences.ready, life.refreshFxAvailability(), life.refreshHosts()]);
  const github = new GithubPrs(reads, bb.sdk, () => bb.realtime.publish("prs-changed", {}), undefined, keeper.schedule);
  const drives = new Drives(join(dirname(store.db.name), "drives")),
    context = new Context(reads);
  const actions = new Actions(
    life,
    new PullRequests(store),
    github,
    () => bb.realtime.publish("prs-changed", {}),
    (id) => drives.indexLine(id),
  );
  const rt = runtime(bb, life, github, changed);
  const drafts = new Map<string, string>();
  const draftText = new Map<string, string>();
  let inventory: { id: string; name: string }[] = [],
    inventoryAt = 0,
    loading = false;
  bb.rpc.register(contract, {
    tree: () => reads.tree(),
    overview: ({ projectId, detail }) => reads.overview(projectId, detail ?? "full"),
    panel: ({ threadId }) => ({ projectId: context.membership(threadId)?.initiativeId ?? null }),
    command: async ({ projectId, command, key }) => {
      if (command.action === "create") return life.create(create.parse(command), key);
      if (!projectId) throw Error("Choose an Initiative");
      if (command.action === "retire-idle") return retireIdle(actions, projectId);
      const { tool, ...args } = command;
      const result = await actions.execute(typeof tool === "string" ? tool : "manage", args, {
        projectId,
        worker: null,
        threadId: null,
      });

      if (tool === "question" && args.answered) {
        const threadId = reads.project(projectId).coordinator_thread_id;
        if (threadId)
          await bb.sdk.threads
            .send({
              threadId,
              mode: "queue-if-active",
              input: [
                {
                  type: "text",
                  text:
                    "Inbox " + (args.answered ?? args.withdraw) + ": " + (args.text ?? args.choice ?? args.reason),
                  mentions: [],
                },
              ],
            })
            .catch((error) => bb.log.warn(String(error)));
      }
      return result;
    },
    prs: ({ projectId, refresh }) => github.list(projectId, refresh),
    prDetail: ({ projectId, pr }) => github.detail(projectId, pr),
    childPage: ({ projectId, threadId, offset }) => rt.childPage(projectId, threadId, offset),
    driveList: ({ projectId }) => {
      reads.project(projectId);
      return drives.list(projectId);
    },
    driveFile: ({ projectId, path }) => {
      reads.project(projectId);
      return drives.read(projectId, path);
    },
    driveSave: ({ projectId, path, text, base }) => {
      reads.project(projectId);
      return drives.save(projectId, path, text, base);
    },
    driveChange: async ({ projectId, change }) => {
      reads.project(projectId);
      await drives.change(projectId, change);
      return null;
    },
    defaults: async () => {
      await preferences.ready;
      return preferences.current();
    },
    saveDefaults: (patch) => preferences.handle.experimental_set(patch),
    inventory: () => {
      if (Date.now() - inventoryAt > 60000 && !loading) {
        loading = true;
        void bb.sdk.projects
          .list()
          .then((rows) => {
            inventory = rows.map(({ id, name }) => ({ id, name }));
          })
          .catch((e) => bb.log.warn(String(e)))
          .finally(() => {
            loading = false;
            inventoryAt = Date.now();
            changed();
          });
      }
      return inventory;
    },
    compose: async ({ projectId, request }) => {
      const p = reads.project(projectId);
      if (p.paused || p.archived_at !== null || !JSON.parse(p.member_project_ids).includes(request.projectId))
        throw Error("Choose an active member project");
      const {
        projectId: project,
        providerId,
        model,
        reasoningLevel,
        serviceTier,
        permissionMode,
        environment,
        input,
        sendAt,
        sessionOptions,
        executionInputSources,
      } = request;
      const t = await bb.sdk.threads.spawn({
        projectId: project,
        providerId,
        model,
        reasoningLevel,
        serviceTier,
        permissionMode,
        environment,
        input,
        sendAt,
        sessionOptions,
        executionInputSources,
        parentNotifications: "off",
      });
      const now = Date.now();
      store.atomic(true, () =>
        store
          .statement(
            "insert into project_threads(project_id,op_id,thread_id,label,bb_project_id,state,discussion,created_at,confirmed_at) values(?,?,?,?,?,'active',1,?,?)",
          )
          .run(projectId, randomUUID(), t.id, t.title ?? t.titleFallback ?? "Thread", project, now, now),
      );
      return { threadId: t.id };
    },
    draft: async ({ projectId }) => {
      const p = reads.project(projectId);
      const summary = reads.overview(projectId, "full");
      const thread = await bb.sdk.threads.spawn({
        projectId: summary.project.memberProjectIds[0],
        environment: { type: "project-default" },
        ...preferences.profiles(p.policy).coordinator,
        parentNotifications: "off",
        permissionMode: "accept-edits",
        title: "Draft handover · " + p.name,
        prompt:
          "Write a concise coordinator handover from these records. Return the draft as text.\n" +
          JSON.stringify(summary).slice(0, 32000),
      });
      drafts.set(projectId, thread.id);
      return { threadId: thread.id };
    },
    draftResult: async ({ projectId, threadId }) => {
      if (drafts.get(projectId) !== threadId) throw Error("Draft has been replaced");
      if (draftText.has(threadId)) return draftText.get(threadId)!;
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.status === "error") throw Error("Handover writer failed");
      if (thread.status !== "idle") return null;
      const text = (await bb.sdk.threads.output({ threadId })).output;
      if (text) {
        draftText.set(threadId, text);
        await bb.sdk.threads.archive({ threadId });
      }
      return text || null;
    },
  });
  for (const name of ["thread", "initiatives", "members", "record"])
    bb.http.route(
      "GET",
      "/context/v1/" + name,
      (c) => {
        const { status, body } = context.handle(name, new URL(c.req.url).searchParams);
        return c.json(body, status);
      },
      { auth: "token" },
    );
  bb.http.route("GET", "/drive/raw", async (c) => {
    try {
      const q = new URL(c.req.url).searchParams,
        id = q.get("projectId") ?? "",
        path = q.get("path") ?? "";
      reads.project(id);
      const abs = await drives.resolve(id, path);
      if (!(await stat(abs)).isFile()) throw Error("Choose a file");
      return new Response(Readable.toWeb(createReadStream(abs)) as ReadableStream, {
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(basename(path)),
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      });
    } catch (e) {
      return c.json({ error: String(e) }, 404);
    }
  });
  registerTools(bb, actions, drives);
  cli(bb, actions);
  bb.background.service("initiatives", {
    async start(signal) {
      const stop = await drives.watch(
        (projectId) => bb.realtime.publish("drive-changed", { projectId }),
        (msg) => bb.log.warn(msg),
      );
      if (!signal.aborted) {
        void rt.sweep();
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      stop();
    },
  });
  bb.onDispose(() => {
    ended = true;
    keeper.dispose();
    rt.dispose();
    clearTimeout(timer);
  });
}
