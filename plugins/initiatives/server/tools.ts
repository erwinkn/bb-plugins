import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import * as a from "../shared/actions";
import { workerPrToolSchema, prToolSchema, canonicalPrUrl } from "../shared/pr";
import { parseReport, canonicalWorkerKind } from "../shared/types";
import { Lifecycle, num } from "./lifecycle";
import { GithubPrs, PullRequests } from "./prs";
import { formatReviewerGuidance } from "./reviewer";
import type { Drives } from "./drive";

export interface Actor {
  projectId: string;
  worker: string | null;
  threadId: string | null;
}
const workerSchemas = {
  message: a.message.omit({ tasks: true, work: true }),
  read: a.read,
  report: a.report,
  pr: workerPrToolSchema,
  pr_watch: a.watch.omit({ worker: true }),
  pr_unwatch: a.schemas.pr_unwatch,
};
const descriptions = {
  spawn: "Start a worker with a brief.",
  message: "Steer a worker or message your lead. A lead can give new work.",
  report:
    "File your assignment outcome and handoff. Call it on its own, never batched with initiative_pr or another tool, with a concise summary and report.",
  read: "Read the Initiative or page through records by ref or view.",
  task: "Create or update a task.",
  question: "Ask the user a question, record an answer or withdraw it.",
  pr: "Update PR stages, notes, questions and ownership.",
  pr_watch: "Watch a PR for changes.",
  pr_unwatch: "Stop watching a PR.",
  worker: "Inspect, stop, reopen or retire a worker.",
  manage: "Change Initiative settings or coordinator.",
  update: "Record a coordinator update.",
  batch: "Run actions in order. Each item takes tool and its arguments.",
};
type Name = keyof typeof a.schemas;
const group: Record<string, [string, string]> = {
  T: ["tasks", "tasks"],
  A: ["assignments", "assignments"],
  D: ["knowledge", "decisions"],
  K: ["knowledge", "decisions"],
  U: ["updates", "updates"],
  W: ["workers", "workers"],
};
const prefixes: Record<string, string> = {
  tasks: "T",
  assignments: "A",
  reports: "A",
  workers: "W",
  decisions: "D",
  inbox: "D",
  updates: "U",
};
function zodMessage(name: string, error: z.ZodError, raw: unknown) {
  const issues = error.issues.map((i) => {
    const path = i.path.join(".");
    if (i.code === "unrecognized_keys") return `${path ? path + ": " : ""}unknown field(s) ${i.keys.join(", ")}`;
    const value = i.path.reduce<unknown>((v, k) => (v as Record<PropertyKey, unknown> | undefined)?.[k], raw);
    const got = i.code === "too_big" && typeof value === "string" ? ` (got ${value.length} chars)` : "";
    return `${path || "input"}: ${i.message}${got}`;
  });
  return `Invalid initiative_${name} input: ${issues.join("; ")}`;
}
const byteSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const READ_BYTES = 32768;
function compact(value: unknown, limit: number): unknown {
  if (typeof value === "string") return value.length > limit ? value.slice(0, limit) + "…" : value;
  if (Array.isArray(value)) return value.slice(0, 12).map((v) => compact(v, limit));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, compact(v, limit)]));
  return value;
}
function bounded(value: unknown, offset: number) {
  if (value === undefined) return null;
  if (byteSize(value) <= READ_BYTES) return value;
  const page = Array.isArray(value) ? { items: value } : (value as Record<string, unknown>);
  if (Array.isArray(page.items)) {
    const items: unknown[] = [];
    for (const row of page.items) {
      let v = row;
      if (byteSize(v) > READ_BYTES / 2) v = { ...(compact(v, 256) as object), clipped: true };
      if (byteSize([...items, v]) > READ_BYTES - 2048) break;
      items.push(v);
    }
    return {
      items,
      total: page.total ?? page.items.length,
      offset,
      nextOffset: items.length < page.items.length ? offset + items.length : (page.nextOffset ?? null),
      clipped: true,
    };
  }
  for (const size of [512, 128, 32]) {
    const result = { ...(compact(value, size) as object), clipped: true };
    if (byteSize(result) <= READ_BYTES) return result;
  }
  return { clipped: true, message: "Read a specific view or reference." };
}
export class Actions {
  constructor(
    readonly life: Lifecycle,
    readonly records: PullRequests,
    readonly github: GithubPrs,
    readonly prsChanged: () => void = () => {},
    readonly driveIndex: (id: string) => string = () => "",
  ) {}
  read(id: string, r: z.infer<typeof a.read>) {
    return bounded(this.readPage(id, r), r.offset ?? 0);
  }
  private readPage(id: string, r: z.infer<typeof a.read>) {
    const select = (sql: string) => this.life.store.statement(sql);
    const view = r.view ?? (r.refs ? "records" : "overview");
    if (view === "overview") {
      const data = this.life.reads.overview(id, "full");
      if (r.detailed) return { ...data, drive: this.driveIndex(id) };
      const limit = r.limit ?? 12,
        offset = r.offset ?? 0;
      const slice = <T>(a: T[]) => a.slice(offset, offset + limit);
      return {
        project: data.project,
        workers: slice(data.workers.current).map((w) => ({
          ref: w.ref,
          label: w.label,
          group: data.workerGroups[w.ref]?.group,
          summary: w.report?.summary,
        })),
        tasks: slice(data.tasks.filter((t) => !["done", "cancelled"].includes(t.status))).map((t) => ({
          ref: "T" + t.num,
          title: t.title,
          status: t.status,
        })),
        questions: slice(data.questions).map((q) => ({ ref: "D" + q.num, title: q.title })),
        updates: slice(data.updates).map((u) => ({ ref: "U" + u.num, summary: u.summary })),
        drive: this.driveIndex(id),
      };
    }
    if (view === "context") return this.life.reads.overview(id, "full").project;
    if (view === "prs") {
      if (r.refs) {
        const offset = r.offset ?? 0,
          limit = r.limit ?? 20;
        return {
          items: r.refs.slice(offset, offset + limit).map((ref) => this.github.detail(id, ref)),
          total: r.refs.length,
          nextOffset: offset + limit < r.refs.length ? offset + limit : null,
        };
      }
      const queue = this.github.list(id),
        offset = r.offset ?? 0,
        limit = r.limit ?? 20;
      const all = queue.rows.filter(
        (row) =>
          (!r.category || row.category === r.category) &&
          (!r.stage || row.stage === r.stage) &&
          (!r.unassigned || !row.owner),
      );
      return {
        ...queue,
        rows: undefined,
        items: all.slice(offset, offset + limit),
        total: all.length,
        nextOffset: offset + limit < all.length ? offset + limit : null,
      };
    }
    if (view === "threads")
      return this.life.reads
        .tree()
        .projects.find((p) => p.id === id)
        ?.nodes.slice(r.offset ?? 0, (r.offset ?? 0) + (r.limit ?? 20));
    const offset = r.offset ?? 0,
      limit = r.limit ?? 20,
      missingRefs: string[] = [];
    const row = (v: string, ref: string, item: Record<string, unknown>) => {
      const result: Record<string, unknown> = { ref, view: v };
      for (const [k, value] of Object.entries(item)) {
        const key = k.replace(/_(\w)/g, (_, s: string) => s.toUpperCase());
        if (
          !r.detailed &&
          !r.fields?.includes(key) &&
          ["briefText", "brief", "body", "handoff", "checkpoint"].includes(key)
        )
          continue;
        result[key] =
          k === "report"
            ? parseReport(
                value as string | null,
                item.blocker_options as string | null,
                item.blocked_on_lead != null && item.blocked_on_lead === item.report_seq,
              )
            : k === "kind" && v === "workers"
              ? canonicalWorkerKind(value as string)
              : value;
      }
      if (v === "workers") {
        const latest = select(
          "select report,blocker_options,blocked_on_lead,report_seq from assignments where project_id=? and worker_num=? and report is not null order by num desc limit 1",
        ).get(id, item.num) as
          | { report: string; blocker_options: string | null; report_seq: number; blocked_on_lead: number | null }
          | undefined;
        if (latest)
          result.report = parseReport(
            latest.report,
            latest.blocker_options,
            latest.blocked_on_lead === latest.report_seq,
          );
      }
      if (r.fields?.length) {
        const picked: Record<string, unknown> = { ref, view: v };
        for (const field of r.fields) {
          if (field in result) picked[field] = result[field];
          else if (field === "brief" && result.briefText) picked.brief = result.briefText;
          else if (field.startsWith("report.") && result.report) {
            const raw = item.report && typeof item.report === "string" ? JSON.parse(item.report) : result.report;
            picked[field] = raw[field.slice(7)];
          }
        }
        return picked;
      }
      return result;
    };
    if (r.refs) {
      const items = r.refs.slice(offset, offset + limit).flatMap((ref) => {
        const m = /^([ATDWKU])(\d+)$/i.exec(ref);
        if (!m) {
          if (ref.includes("#") || ref.startsWith("https://"))
            return [{ ref, view: "prs", ...this.github.detail(id, ref) }];
          missingRefs.push(ref);
          return [];
        }
        const [table, v] = group[m[1].toUpperCase()];
        const result = select("select * from " + table + " where project_id=? and num=?").get(id, Number(m[2])) as
          | Record<string, unknown>
          | undefined;
        if (!result) {
          missingRefs.push(ref);
          return [];
        }
        return [row(v, ref, result)];
      });
      return {
        items,
        total: r.refs.length,
        offset,
        limit,
        nextOffset: offset + limit < r.refs.length ? offset + limit : null,
        missingRefs,
      };
    }
    const prefix = prefixes[view];
    if (!prefix) throw Error("Give refs to read records");
    const table = group[prefix][0];
    const where =
      " where project_id=?" +
      (view === "reports"
        ? " and report is not null"
        : view === "inbox"
          ? " and kind='decision' and status='active' and human_attention='needs-opinion'"
          : "");
    const total = Number(
      select("select count(*) from " + table + where)
        .pluck()
        .get(id),
    );
    const records = select("select * from " + table + where + " order by num desc limit ? offset ?").all(
      id,
      limit,
      offset,
    ) as Record<string, unknown>[];
    return {
      items: records.map((x) => row(view, prefix + x.num, x)),
      total,
      offset,
      limit,
      nextOffset: offset + limit < total ? offset + limit : null,
    };
  }
  async execute(name: string, raw: unknown, actor: Actor): Promise<unknown> {
    try {
      return await this.run(name, raw, actor);
    } catch (e) {
      throw e instanceof z.ZodError ? Error(zodMessage(name, e, raw)) : e;
    }
  }
  private async run(name: string, raw: unknown, actor: Actor): Promise<unknown> {
    if (!Object.hasOwn(a.schemas, name)) throw Error("Unknown Initiative action " + name);
    if (actor.worker) {
      if (!Object.hasOwn(workerSchemas, name)) throw Error("Coordinator action");
      workerSchemas[name as keyof typeof workerSchemas].parse(raw);
    }
    const id = actor.projectId,
      thread = actor.threadId ?? this.life.reads.project(id).coordinator_thread_id;
    switch (name as Name) {
      case "spawn":
        if (!thread) throw Error("Missing lead");
        return this.life.spawn(id, a.spawn.parse(raw), thread);
      case "message":
        if (!thread) throw Error("Missing sender");
        return this.life.message(id, a.message.parse(raw), thread);
      case "report":
        if (!actor.worker || !thread) throw Error("Worker action");
        return this.life.report(id, a.report.parse(raw), thread);
      case "task":
        return this.life.task(id, a.task.parse(raw));
      case "manage":
        return this.life.manage(id, a.manage.parse(raw));
      case "worker":
        return this.life.worker(id, a.worker.parse(raw));
      case "update":
        return this.life.update(id, a.update.parse(raw), actor.threadId);
      case "question":
        return this.life.question(id, a.question.parse(raw), actor.threadId);
      case "pr": {
        const changes = prToolSchema.parse(raw);
        for (const pr of changes.prs ?? [])
          if (pr.initiative) await this.github.validateOwner(pr.initiative, canonicalPrUrl(pr.url)!);
        const result = this.records.record(actor, changes);
        this.prsChanged();
        return result;
      }
      case "pr_watch":
      case "pr_unwatch": {
        const c = (name === "pr_watch" ? a.watch : a.schemas.pr_unwatch).parse(raw);
        const to =
          "worker" in c && typeof c.worker === "string"
            ? this.life.store
                .statement(
                  "select thread_id from workers where project_id=? and num=? and state='active' and user_stopped=0",
                )
                .pluck()
                .get(id, num(c.worker, "W"))
            : thread;
        if (typeof to !== "string") throw Error("Watcher unavailable");
        return this.github.watch(id, c.pr, to, name === "pr_unwatch", !actor.worker);
      }
      case "read":
        return this.read(id, a.read.parse(raw));
      case "batch": {
        const output = [];

        for (const { tool, ...args } of a.schemas.batch.parse(raw).actions) {
          let item;
          try {
            if (tool === "batch") throw Error("Nested batch");
            const result = await this.execute(tool, args, actor);
            item = { tool, ok: true, result };
          } catch (e) {
            item = { tool, ok: false, error: String(e).slice(0, 500) };
          }
          output.push(item);
        }
        let bytes = byteSize(output.map((item) => (item.ok ? { tool: item.tool, ok: true, omitted: true } : item)));
        const results = output.map((item) => {
          if (!item.ok) return item;
          const size = byteSize(item);
          if (bytes + size > 30000) return { tool: item.tool, ok: true, omitted: true };
          bytes += size;
          return item;
        });
        return { results };
      }
    }
  }
  actor(threadId: string): Actor {
    const member = this.life.member(threadId);
    if (!member) throw Error("Current Initiative membership required");
    return { ...member, threadId };
  }
}
export function registerTools(bb: BbPluginApi, actions: Actions, drives: Drives) {
  const names = Object.keys(a.schemas) as Name[];
  for (const name of names)
    bb.agents.registerTool({
      name: "initiative_" + name,
      description: descriptions[name],
      parameters: z.toJSONSchema(a.schemas[name], { unrepresentable: "any" }),
      execute: async (raw, { threadId }) =>
        JSON.stringify(await actions.execute(name, raw, actions.actor(threadId))),
    });
  const workerTools = Object.entries(workerSchemas).map(([name, schema]) => ({
    name: "initiative_" + name,
    parameters: z.toJSONSchema(schema, { unrepresentable: "any" }),
  }));
  bb.agents.configure((ctx) => {
    let member = actions.life.member(ctx.thread.id);
    if (!member) {
      const pid = typeof ctx.pluginMetadata?.projectId === "string" ? ctx.pluginMetadata.projectId : null;
      const role = ctx.pluginMetadata?.role;
      if (pid && (role === "worker" || role === "coordinator")) {
        try {
          const proj = actions.life.reads.project(pid);
          if (proj.archived_at === null) {
            if (role === "worker" && ctx.thread.parentThreadId && proj.coordinator_thread_id === ctx.thread.parentThreadId) {
              member = { projectId: pid, worker: "Worker" };
            } else if (role === "coordinator" && actions.life.pendingCoordinators.has(pid)) {
              member = { projectId: pid, worker: null };
            }
          }
        } catch {}
      }
    }
    if (!member) return { tools: [], skills: [] };
    const p = actions.life.reads.project(member.projectId), defaults = actions.life.defaults.current(), profiles = actions.life.defaults.profiles(p.policy);
    const workerProfile = ctx.provider?.id && ctx.provider?.model ? { providerId: ctx.provider.id, model: ctx.provider.model } : (actions.life.workerModel(ctx.thread.id) ?? profiles.implementation);
    const reviewGuidance = member.worker
      ? formatReviewerGuidance(workerProfile, profiles, {
          fxAvailable: (model) => actions.life.isHostLocal(ctx.host?.id) && actions.life.fxAvailable(model),
          isOut: actions.life.isOut,
        })
      : "";
    return {
      skills: [member.worker ? "initiative-worker" : "initiative-coordinator"],
      tools: member.worker ? workerTools : names.filter((n) => n !== "report").map((n) => "initiative_" + n),
      instructions: [
        member.worker ? `You are ${member.worker} for ${p.name}. ${defaults.workerInstructions}` : `You coordinate ${p.name}. ${defaults.coordinatorInstructions}`,
        drives.indexLine(p.id),
        reviewGuidance,
      ].filter(Boolean).join("\n\n"),
    };
  });
}
