import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { Context } from "./context";
import * as a from "../shared/actions";
import { Actions } from "./tools";

export function cli(bb: BbPluginApi, actions: Actions) {
  bb.cli.register({
    name: "initiative",
    summary: "Manage Initiatives, workers and pull requests",
    commands: [
      "list",
      "overview",
      "read",
      "create",
      "spawn",
      "message",
      "report",
      "task",
      "question",
      "pr",
      "retire-idle",
      "command",
      "describe",
    ].map((name) => ({ name, summary: name, usage: "bb initiative " + name })),
    run: async (argv, ctx) => {
      try {
        const [name, value, arg, options] = argv.filter((v) => v !== "--json"),
          caller = ctx.threadId ? actions.life.member(ctx.threadId) : null;
        let result: unknown;
        const command = name === "command" ? JSON.parse(value) : null;
        const create = name === "create" || (name === "command" && (command.tool ?? command.action) === "create");
        if (name === "list")
          result = actions.life.reads.tree().projects.map(({ nodes, formerThreadIds, ...p }) => p);
        else if (name === "describe") {
          const key = value?.replace(/^initiative_/, "");
          const schema = key === "create" ? a.create : a.schemas[key as keyof typeof a.schemas];
          if (key && !schema) throw Error("Unknown action " + key);
          result = key ? z.toJSONSchema(schema, { unrepresentable: "any" }) : Object.keys(a.schemas);
        } else if (create) {
          const m = ctx.threadId ? new Context(actions.life.reads).membership(ctx.threadId) : null;
          if (m && (m.kind !== "coordinator" || m.former || m.archived))
            throw Error("Use a current coordinator or terminal");
          const { tool, ...args } = command ?? JSON.parse(value);
          result = await actions.life.create(a.create.parse({ ...args, action: "create" }));
        } else if (name === "retire-idle") {
          if (ctx.threadId && (!caller || caller.worker)) throw Error("Coordinator action");
          const args = argv.slice(1).filter((a) => a !== "--json");
          const flag = z
            .strictObject({
              idle: z
                .string()
                .regex(/^\d+(?:\.\d+)?$/)
                .transform(Number)
                .pipe(z.number().positive())
                .optional(),
              limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(500)).optional(),
              "dry-run": z.literal(true).optional(),
            })
            .parse(
              Object.fromEntries(
                args
                  .filter((s) => s.startsWith("--"))
                  .map((s) => {
                    const [key, v] = s.slice(2).split("=");
                    return [key, v ?? true];
                  }),
              ),
            );
          const ids = args.filter((s) => !s.startsWith("--"));
          if (ids.length > 1 || (ctx.threadId && ids[0] && ids[0] !== caller?.projectId))
            throw Error("Choose one Initiative");
          result = await retireIdle(actions, ids[0] ?? caller?.projectId, flag["dry-run"], flag.idle, flag.limit);
        } else {
          const readOptions = name === "read" && arg?.trimStart().startsWith("{");
          const id = (name === "overview" ? value : readOptions ? undefined : arg) ?? caller?.projectId;
          if (!id || (ctx.threadId && caller?.projectId !== id))
            throw Error("Choose an Initiative in this thread or pass its id in a terminal");
          const actor = { projectId: id, worker: caller?.worker ?? null, threadId: ctx.threadId ?? null };
          if (name === "overview") result = actions.life.reads.overview(id);
          else if (name === "read")
            result = actions.read(
              id,
              a.read.parse({ view: value, ...JSON.parse((readOptions ? arg : options) ?? "{}") }),
            );
          else if (name === "command") {
            const { tool, action, ...args } = command;
            if (tool) result = await actions.execute(tool, { ...args, ...(action ? { action } : {}) }, actor);
            else if (Object.hasOwn(a.schemas, action)) result = await actions.execute(action, args, actor);
            else result = await actions.execute("manage", { ...args, action }, actor);
          } else result = await actions.execute(name, JSON.parse(value), actor);
        }
        const stdout = JSON.stringify(result, null, 2);
        if (Buffer.byteLength(stdout) > 900000)
          throw Error("Result exceeds CLI output limit. Choose a narrower view.");
        return { exitCode: 0, stdout };
      } catch (e) {
        return { exitCode: 1, stderr: String(e) };
      }
    },
  });
}
export async function retireIdle(actions: Actions, id?: string, dry = false, hours = 24, limit = 25) {
  const candidates = actions.life.store
    .statement(
      `select w.num,w.project_id,w.thread_id from workers w join projects p on p.id=w.project_id where (w.project_id=? or ? is null) and p.archived_at is null and w.state='active' and w.updated_at<?
    and not exists(select 1 from assignments a where a.project_id=w.project_id and a.worker_num=w.num and a.state in ('running','queued','dispatching','idle_no_report'))
    and not exists(select 1 from pr_watches where watcher_thread_id=w.thread_id and muted=0 and json_extract(state,'$.ended') is null) order by w.updated_at limit ?`,
    )
    .all(id ?? null, id ?? null, Date.now() - hours * 3600000, limit) as {
    project_id: string;
    num: number;
    thread_id: string;
  }[];
  const result = [];
  for (const w of candidates) {
    const thread = await actions.life.sdk.threads.get({ threadId: w.thread_id });
    if (thread.status !== "idle") continue;
    if (!dry)
      await actions.life.worker(w.project_id, {
        worker: "W" + w.num,
        action: "retire",
        reason: "Idle for " + hours + " hours",
      });
    result.push({ projectId: w.project_id, worker: "W" + w.num });
  }
  return result;
}
