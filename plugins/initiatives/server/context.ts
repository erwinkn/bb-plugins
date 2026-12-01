import { createHash } from "node:crypto";
import { Reads } from "./read";
import { parseReport } from "../shared/types";

const phase: Record<string, string> = {
  dispatching: "pending",
  queued: "pending",
  running: "active",
  idle_no_report: "active",
  stopped: "cancelled",
};
interface Assignment {
  num: number;
  worker_num: number;
  task_nums: string;
  review_of: string | null;
  role: string;
  access: string;
  route: string;
  state: string;
  cancel_requested: number;
  report: string | null;
  report_seq: number;
  blocker_options: string | null;
  blocked_on_lead: number | null;
  reported_at: number | null;
  updated_at: number;
  brief_text: string;
  generation: number;
}
// The context API hashes the rollback reader's decoded report, including schema defaults and key order.
function versionedReport(a: Assignment) {
  if (!a.report) return null;
  const r = JSON.parse(a.report),
    h = r.handoff;
  if (!h) return r;
  const blocker =
    r.blocker && a.blocked_on_lead !== a.report_seq
      ? {
          question: r.blocker.question,
          context: r.blocker.context,
          options: r.blocker.options,
          recommendation: r.blocker.recommendation,
          ...JSON.parse(a.blocker_options ?? "{}"),
        }
      : undefined;
  return {
    outcome: r.outcome,
    summary: r.summary,
    evidence: r.evidence ?? [],
    blocker,
    handoff: {
      summary: h.summary,
      workspaceRevision: h.workspaceRevision,
      files: h.files ?? [],
      openQuestions: h.openQuestions ?? [],
      nextSteps: h.nextSteps ?? [],
      dirtyFiles: h.dirtyFiles ?? [],
      recoveryArtifacts: h.recoveryArtifacts ?? [],
      pendingCommands: h.pendingCommands ?? [],
      verificationRevision: h.verificationRevision,
    },
    pendingBackgroundWork: r.pendingBackgroundWork ?? [],
    finalMessage: r.finalMessage,
    captured: r.captured,
  };
}
function assignment(a: Assignment) {
  const report = versionedReport(a);
  return {
    ref: "A" + a.num,
    tasks: [...JSON.parse(a.task_nums), ...JSON.parse(a.review_of ?? "[]")].map((n) => "T" + n),
    role: a.role,
    access: a.access,
    route: a.route,
    phase: phase[a.state] ?? a.state,
    state: a.state,
    cancelRequested: !!a.cancel_requested,
    outcome: report?.outcome ?? null,
    reportVersion: report ? digest(JSON.stringify([a.report_seq, a.reported_at, report])) : null,
    reportedAt: a.reported_at,
    updatedAt: a.updated_at,
    briefChars: a.brief_text.length,
    handoff: !!report,
  };
}
const digest = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
class RequestError extends Error {
  constructor(
    readonly status: 400 | 404,
    readonly code: string,
    text: string,
  ) {
    super(text);
  }
}
function param(q: URLSearchParams, key: string, pattern: RegExp) {
  const s = q.get(key);
  if (!s || !pattern.test(s)) throw new RequestError(400, "bad-request", "Invalid " + key);
  return s;
}
function integer(q: URLSearchParams, key: string, fallback: number, min: number, max: number) {
  if (!q.has(key)) return fallback;
  const n = Number(param(q, key, /^\d+$/));
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new RequestError(400, "bad-request", "Invalid " + key);
  return n;
}
export class Context {
  constructor(readonly reads: Reads) {}
  private q = (sql: string) => this.reads.store.statement(sql);
  membership(thread: string) {
    const row = this.q(
      `select id as project_id,0 as worker_num,coordinator_generation as generation from projects where coordinator_thread_id=?
      union all select project_id,num,generation from workers where thread_id=?
      union all select project_id,worker_num,generation from generations where thread_id=?
      union all select project_id,null,null from project_threads where thread_id=? and state!='failed'
      union all select project_id,null,null from project_nested_threads where thread_id=? limit 1`,
    ).get(thread, thread, thread, thread, thread) as
      | { project_id: string; worker_num: number | null; generation: number | null }
      | undefined;
    if (!row) return null;
    const p = this.reads.project(row.project_id),
      n = row.worker_num;
    const w = n
      ? (this.q(
          "select role,state,user_stopped,generation,thread_id,forked_from,native_parent from workers where project_id=? and num=?",
        ).get(p.id, n) as {
          role: string;
          state: string;
          user_stopped: number;
          generation: number;
          thread_id: string;
          forked_from: number | null;
          native_parent: number;
        })
      : null;
    const former = n === 0 ? p.coordinator_thread_id !== thread : w ? w.thread_id !== thread : false;
    const retired = w?.state === "retired",
      stopped = !!w?.user_stopped && !former;
    const latest = n
      ? (this.q(
          "select * from assignments where project_id=? and thread_id=? and (report is not null or (brief_delivered=1 and queued_message_id is null)) order by num desc limit 1",
        ).get(p.id, thread) as Assignment)
      : undefined;
    const next = n
      ? (this.q(
          "select * from assignments where project_id=? and thread_id=? and num>? and cancel_requested=0 and state in ('running','dispatching','queued','idle_no_report') and (brief_delivered=0 or queued_message_id is not null) order by num desc limit 1",
        ).get(p.id, thread, latest?.num ?? 0) as Assignment)
      : undefined;
    const pending = latest?.report
      ? (this.q(
          `select num,worker_num,state,created_at from assignments where project_id=? and role='review' and state in ('running','queued','dispatching','idle_no_report') and json_extract(handoff_sources,'$[0].assignment')=? and json_extract(handoff_sources,'$[0].reportVersion')=? order by num desc limit 1`,
        ).get(p.id, "A" + latest.num, assignment(latest).reportVersion) as Assignment & { created_at: number })
      : null;
    const child = w && [...this.reads.runningChildren].find(([, v]) => v.parent === thread);
    return {
      initiativeId: p.id,
      initiativeName: p.name,
      archived: p.archived_at !== null,
      paused: !!p.paused,
      coordinator: { threadId: p.coordinator_thread_id, generation: p.coordinator_generation },
      kind: n === null ? "adhoc" : n === 0 ? "coordinator" : "worker",
      role: w?.role ?? (n === 0 ? "coordinator" : "adhoc"),
      worker: n ? "W" + n : null,
      generation: row.generation,
      currentGeneration: w?.generation ?? (n === 0 ? p.coordinator_generation : null),
      state: former ? "former" : retired ? "retired" : stopped ? "stopped" : "active",
      former,
      retired,
      stopped,
      parent: w
        ? { forkedFrom: w.forked_from ? "W" + w.forked_from : null, nativeParent: !!w.native_parent }
        : null,
      assignment: latest ? assignment(latest) : null,
      next: next ? assignment(next) : null,
      review: pending
        ? {
            ref: "A" + pending.num,
            worker: "W" + pending.worker_num,
            phase: phase[pending.state],
            since: pending.created_at,
          }
        : child
          ? { ref: child[0], worker: "W" + n, phase: "running", since: child[1].since, title: child[1].title }
          : null,
    };
  }
  handle(path: string, query: URLSearchParams) {
    const envelope = { version: 1, observedAt: Date.now() };
    try {
      return { status: 200 as const, body: { ...envelope, ...this.read(path, query) } };
    } catch (e) {
      if (e instanceof RequestError)
        return { status: e.status, body: { ...envelope, error: { code: e.code, message: e.message } } };
      throw e;
    }
  }
  private read(path: string, q: URLSearchParams) {
    if (path === "thread") {
      const threadId = param(q, "threadId", /^[\w-]{1,200}$/);
      return { threadId, membership: this.membership(threadId) };
    }
    if (path === "initiatives")
      return {
        initiatives: (
          this.q("select id from projects where archived_at is null order by updated_at desc")
            .pluck()
            .all() as string[]
        ).map((id) => {
          const p = this.reads.project(id);
          return {
            initiativeId: id,
            name: p.name,
            paused: !!p.paused,
            coordinator: { threadId: p.coordinator_thread_id, generation: p.coordinator_generation },
          };
        }),
      };
    const id = param(q, "initiativeId", /^[\w-]{1,80}$/);
    if (!this.q("select 1 from projects where id=?").get(id))
      throw new RequestError(404, "not-found", "Unknown Initiative");
    if (path === "members") {
      const p = this.reads.project(id),
        limit = integer(q, "limit", 200, 1, 500);
      const after = q.has("after") ? param(q, "after", /^[\w-]{1,200}$/) : "";
      const ids = this.q(
        `select thread_id from (
        select coordinator_thread_id as thread_id from projects where id=@id union select thread_id from workers where project_id=@id
        union select thread_id from generations where project_id=@id union select thread_id from project_threads where project_id=@id and state!='failed'
        union select thread_id from project_nested_threads where project_id=@id) where thread_id>@after order by thread_id limit @limit`,
      )
        .pluck()
        .all({ id, after, limit: limit + 1 }) as string[];
      const next = ids.length > limit ? ids[limit - 1] : null;
      const members = this.q(
        `with page(thread_id) as (select value from json_each(?)),
        candidates as (
          select p.thread_id, x.id project,0 worker_num,x.coordinator_generation generation,1 rank from page p join projects x on x.coordinator_thread_id=p.thread_id
          union all select p.thread_id,w.project_id,w.num,w.generation,2 from page p join workers w on w.thread_id=p.thread_id
          union all select p.thread_id,g.project_id,g.worker_num,g.generation,3 from page p join generations g on g.thread_id=p.thread_id
          union all select p.thread_id,t.project_id,null,null,4 from page p join project_threads t on t.thread_id=p.thread_id and t.state!='failed'
          union all select p.thread_id,t.project_id,null,null,5 from page p join project_nested_threads t on t.thread_id=p.thread_id),
        ranked as (select *,row_number() over(partition by thread_id order by rank,generation desc) rn from candidates)
        select r.thread_id as threadId,r.generation,
          case when r.worker_num is null then 'adhoc' when r.worker_num=0 then 'coordinator' else 'worker' end kind,
          case when r.worker_num>0 then 'W'||r.worker_num end worker,
          coalesce(w.role,case when r.worker_num=0 then 'coordinator' else 'adhoc' end) role,
          case when r.worker_num=0 then x.coordinator_thread_id is not r.thread_id else w.thread_id is not null and w.thread_id!=r.thread_id end former,
          coalesce(w.state='retired',0) retired,coalesce(w.user_stopped and w.thread_id=r.thread_id,0) stopped
          from ranked r join projects x on x.id=r.project left join workers w on w.project_id=r.project and w.num=r.worker_num
          where r.rn=1 and r.project=? order by r.thread_id`,
      )
        .all(JSON.stringify(ids.slice(0, limit)), id)
        .map((raw) => {
          const row = raw as Record<string, unknown>;
          return {
            ...row,
            former: !!row.former,
            retired: !!row.retired,
            stopped: !!row.stopped,
            state: row.former ? "former" : row.retired ? "retired" : row.stopped ? "stopped" : "active",
          };
        });
      return {
        initiativeId: id,
        name: p.name,
        archived: p.archived_at !== null,
        paused: !!p.paused,
        coordinator: { threadId: p.coordinator_thread_id, generation: p.coordinator_generation },
        next,
        truncated: !!next,
        members,
      };
    }
    const ref = param(q, "ref", /^[AT][1-9]\d{0,8}$/),
      part = param(q, "part", /^(brief|handoff)$/);
    const n = Number(ref.slice(1)),
      offset = integer(q, "offset", 0, 0, Number.MAX_SAFE_INTEGER),
      limit = integer(q, "limit", 8000, 1, 16000);
    let text: string,
      updatedAt: number,
      reportVersion: string | null = null,
      meta: object;
    if (ref.startsWith("A")) {
      const a = this.q("select * from assignments where project_id=? and num=?").get(id, n) as
        | Assignment
        | undefined;
      if (!a) throw new RequestError(404, "not-found", "Unknown assignment");
      if (part === "handoff" && !a.report) throw new RequestError(404, "no-report", "No report");
      meta = assignment(a);
      updatedAt = a.updated_at;
      reportVersion = part === "handoff" ? assignment(a).reportVersion : null;
      text = part === "handoff" ? parseReport(a.report)!.report : a.brief_text;
    } else {
      if (part !== "brief") throw new RequestError(400, "bad-request", "Tasks carry briefs");
      const t = this.q(
        "select title,summary,brief,status,updated_at,accepted_assignment from tasks where project_id=? and num=?",
      ).get(id, n) as
        | {
            title: string;
            summary: string;
            brief: string | null;
            status: string;
            updated_at: number;
            accepted_assignment: number | null;
          }
        | undefined;
      if (!t) throw new RequestError(404, "not-found", "Unknown task");
      text = ref + ' "' + t.title + '"\n' + (t.brief ?? t.summary);
      updatedAt = t.updated_at;
      meta = {
        status: t.status,
        title: t.title,
        acceptedAssignment: t.accepted_assignment ? "A" + t.accepted_assignment : null,
      };
    }
    if (offset > text.length) throw new RequestError(400, "bad-request", "Offset exceeds record length");
    return {
      initiativeId: id,
      ref,
      part,
      updatedAt,
      reportVersion,
      meta,
      textVersion: digest(text),
      totalChars: text.length,
      offset,
      nextOffset: offset + limit < text.length ? offset + limit : null,
      text: text.slice(offset, offset + limit),
    };
  }
}
