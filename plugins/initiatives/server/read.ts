import { canonicalWorkerKind, parsePolicy, parseReport, type WorkerGroup } from "../shared/types";
import type { ProjectTree, FullOverview, Summary } from "../shared/contract";
import { Store } from "./db";

interface Project {
  id: string;
  name: string;
  objective: string;
  paused: number;
  coordinator_thread_id: string | null;
  coordinator_generation: number;
  member_project_ids: string;
  appearance: string | null;
  policy: string;
  archived_at: number | null;
}
interface Worker {
  num: number;
  label: string;
  kind: string;
  role: "work" | "review";
  thread_id: string | null;
  forked_from: number | null;
  state: string;
  bb_project_id: string;
  provider_id: string | null;
  model: string | null;
  reasoning_level: string | null;
  user_stopped: number;
}
interface Latest {
  state: string;
  report: string | null;
  report_seq: number;
  blocked_on_lead: number | null;
  blocker_options: string | null;
  stop_reason: string | null;
}
type Node = ProjectTree["projects"][number]["nodes"][number];
const active = "('running','dispatching','queued','idle_no_report')";
const questions = "kind='decision' and status='active' and human_attention='needs-opinion'";

export class Reads {
  readonly runningChildren = new Map<string, { parent: string; since: number; title: string }>();
  private cached?: { rev: number; tree: ProjectTree };
  constructor(
    readonly store: Store,
    readonly runtime = new Map<string, string>(),
  ) {}

  project(id: string) {
    const row = this.store.statement("select * from projects where id=?").get(id) as Project | undefined;
    if (!row) throw Error("Unknown Initiative");
    return row;
  }

  private workers(id: string) {
    return this.store
      .statement("select * from workers where project_id=? and state!='retired' order by num")
      .all(id) as Worker[];
  }

  private count(sql: string, id: string) {
    return this.store.statement(sql).pluck().get(id) as number;
  }

  tree(): ProjectTree {
    if (this.cached?.rev === this.store.treeRev) return this.cached.tree;
    const stmt = (sql: string) => this.store.statement(sql);
    const projects = stmt(
      "select * from projects where archived_at is null order by updated_at desc,id",
    ).all() as Project[];
    const claimed = new Set(
      stmt(
        "select coordinator_thread_id from projects union select thread_id from workers union select thread_id from generations",
      )
        .pluck()
        .all(),
    );
    const tree: ProjectTree = {
      version: 1,
      projects: projects.map((p) => {
        const memberProjectIds: string[] = JSON.parse(p.member_project_ids);
        const nodes: Node[] = [
          {
            threadId: p.coordinator_thread_id,
            label: "Coordinator",
            role: "coordinator",
            worker: null,
            parentWorker: null,
            state: p.paused ? "paused" : "coordinating",
            bbProjectId: memberProjectIds[0],
          },
        ];
        for (const w of this.workers(p.id))
          nodes.push({
            threadId: w.thread_id,
            label: w.label,
            role: w.role,
            worker: "W" + w.num,
            parentWorker: w.forked_from ? "W" + w.forked_from : null,
            state: w.state,
            bbProjectId: w.bb_project_id,
          });
        const current = new Set(nodes.map((n) => n.threadId));
        const formerThreadIds = (
          stmt(
            "select thread_id from generations where project_id=? union select thread_id from workers where project_id=? and thread_id is not null",
          )
            .pluck()
            .all(p.id, p.id) as string[]
        ).filter((id) => !current.has(id));
        const adhoc =
          stmt(`select thread_id,label,bb_project_id,state from project_threads where project_id=? and state!='failed'
        union all select thread_id,label,bb_project_id,'active' from project_nested_threads where project_id=?`).all(
            p.id,
            p.id,
          ) as { thread_id: string | null; label: string; bb_project_id: string | null; state: string }[];
        for (const t of adhoc) {
          if (t.thread_id && (claimed.has(t.thread_id) || current.has(t.thread_id))) continue;
          nodes.push({
            threadId: t.thread_id,
            label: t.label,
            bbProjectId: t.bb_project_id ?? memberProjectIds[0],
            state: t.state === "active" ? "member" : t.state,
            role: "adhoc",
            worker: null,
            parentWorker: null,
          });
          current.add(t.thread_id);
        }
        const opinions = this.count("select count(*) from knowledge where project_id=? and " + questions, p.id);
        return {
          id: p.id,
          name: p.name,
          objective: p.objective,
          paused: !!p.paused,
          coordinatorThreadId: p.coordinator_thread_id,
          memberProjectIds,
          inFlight: this.count("select count(*) from assignments where project_id=? and state in " + active, p.id),
          remaining:
            stmt(`select count(*) from tasks where project_id=? and status not in ('done','cancelled') and num not in
          (select value from assignments,json_each(task_nums) where project_id=? and state in ${active})`)
              .pluck()
              .get(p.id, p.id) as number,
          opinions,
          needsYou: opinions,
          generation: p.coordinator_generation,
          revisit: this.count(
            "select count(*) from knowledge where project_id=? and kind='decision' and status='active' and decision_owner='agent' and decision_review='pending'",
            p.id,
          ),
          appearance: p.appearance ? JSON.parse(p.appearance) : { icon: null, color: null },
          nodes,
          formerThreadIds,
          retired: this.count("select count(*) from workers where project_id=? and state='retired'", p.id),
        };
      }),
    };
    this.cached = { rev: this.store.treeRev, tree };
    return tree;
  }

  overview(id: string, detail: "summary"): Summary;
  overview(id: string, detail?: "full"): FullOverview;
  overview(id: string, detail: "summary" | "full"): Summary | FullOverview;
  overview(id: string, detail: "summary" | "full" = "full"): Summary | FullOverview {
    const p = this.project(id);
    const workerGroups: Record<string, { group: WorkerGroup; quiet: WorkerGroup; errored: WorkerGroup }> = {};
    const workers = this.workers(id).map((w) => {
      const ref = "W" + w.num;
      const latest = this.store
        .statement(
          "select state,report,blocked_on_lead,report_seq,blocker_options,stop_reason from assignments where project_id=? and worker_num=? order by num desc limit 1",
        )
        .get(id, w.num) as Latest | undefined;
      const report = latest
        ? parseReport(latest.report, latest.blocker_options, latest.blocked_on_lead === latest.report_seq)
        : null;
      const status = w.thread_id && this.runtime.get(w.thread_id);
      const quiet: WorkerGroup =
        w.user_stopped || (latest?.stop_reason && !report)
          ? "stopped"
          : report?.outcome === "done"
            ? "done"
            : report?.outcome === "failed"
              ? "stopped"
              : latest
                ? "waiting"
                : "idle";
      const group =
        status === "active"
          ? "working"
          : status === "waiting-for-input"
            ? "needs"
            : status === "failed"
              ? "stopped"
              : quiet;
      workerGroups[ref] = { group, quiet, errored: "stopped" };
      return {
        ref,
        profile: w.model ? [w.provider_id, w.model, w.reasoning_level].join(" / ") : null,
        label: w.label,
        threadId: w.thread_id,
        kind: canonicalWorkerKind(w.kind),
        report,
      };
    });
    if (detail === "summary")
      return { workers: { current: workers.map(({ ref, profile }) => ({ ref, profile })) }, workerGroups };
    return {
      project: {
        id,
        name: p.name,
        objective: p.objective,
        paused: !!p.paused,
        housekeeper: JSON.parse(p.policy).housekeeper !== false,
        profiles: parsePolicy(p.policy),
        memberProjectIds: JSON.parse(p.member_project_ids),
        coordinatorThreadId: p.coordinator_thread_id,
        generation: p.coordinator_generation,
        appearance: JSON.parse(p.appearance ?? '{"icon":null,"color":null}'),
      },
      workers: { current: workers },
      workerGroups,
      questions: this.store
        .statement(
          "select num,title,body from knowledge where project_id=? and " + questions + " order by num desc",
        )
        .all(id) as FullOverview["questions"],
      answeredQuestions: this.store
        .statement(
          "select num,title,body from knowledge where project_id=? and kind='decision' and status='answered' order by updated_at desc limit 10",
        )
        .all(id) as FullOverview["questions"],
      tasks: (() => {
        const owners = new Map<number, string>();
        for (const a of this.store
          .statement("select worker_num,task_nums from assignments where project_id=? order by num desc")
          .all(id) as { worker_num: number; task_nums: string }[]) {
          for (const t of JSON.parse(a.task_nums) as number[]) if (!owners.has(t)) owners.set(t, "W" + a.worker_num);
        }
        return (
          this.store
            .statement("select num,title,summary,status,progress from tasks where project_id=? order by num desc")
            .all(id) as FullOverview["tasks"]
        ).map((t) => ({ ...t, worker: owners.get(t.num) ?? null }));
      })(),
      updates: this.store
        .statement("select num,summary,body,thread_id from updates where project_id=? order by num desc limit 20")
        .all(id) as FullOverview["updates"],
    };
  }
}
