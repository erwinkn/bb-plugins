import { canonicalPrUrl, workerPrToolSchema, prToolSchema } from "../shared/pr";
import { advanceTasks } from "./lifecycle";
import { Store } from "./db";

interface Actor {
  projectId: string;
  worker: string | null;
  threadId: string | null;
}

export class PullRequests {
  constructor(readonly store: Store) {}

  record(actor: Actor, raw: unknown) {
    const input = prToolSchema.parse(raw);
    if (actor.worker) workerPrToolSchema.parse(input);
    const id = actor.projectId,
      at = Date.now(),
      author = actor.worker ?? "coordinator";
    const q = (sql: string) => this.store.statement(sql);
    return this.store.atomic(false, () => {
      for (const { from, to } of input.rename ?? []) {
        if (
          !q("update pr_records set category=?,updated_at=? where project_id=? and category=? collate nocase").run(
            to,
            at,
            id,
            from,
          ).changes
        )
          throw Error("Unknown PR category " + from);
      }
      const prs = (input.prs ?? []).map((pr) => {
        const url = canonicalPrUrl(pr.url)!;
        const holder = q("select worker from pr_records where project_id=? and url=?").pluck().get(id, url);
        if (actor.worker && holder && actor.worker !== holder) throw Error("This PR belongs to " + holder);
        q(
          "insert into pr_records(project_id,url,updated_at) values(?,?,?) on conflict(project_id,url) do update set updated_at=excluded.updated_at",
        ).run(id, url, at);
        const update = (column: string, value: string | number | null) =>
          q(`update pr_records set ${column}=? where project_id=? and url=?`).run(value, id, url);
        if (pr.stage !== undefined) {
          update("stage", pr.stage === "clear" ? null : pr.stage);
          update("stage_set_at", pr.stage === "clear" ? null : at);
        }
        if (pr.note !== undefined) update("note", pr.note || null);
        if (pr.category !== undefined) update("category", pr.category);
        if (pr.waitingOn !== undefined) update("waiting_on", pr.waitingOn);
        if (pr.changes !== undefined) update("changes", JSON.stringify(pr.changes ?? []));
        if (pr.decision !== undefined)
          update(
            "decision",
            pr.decision ? JSON.stringify({ ...pr.decision, at, link: pr.decision.link ?? null }) : null,
          );
        if (pr.assignment !== undefined) {
          const n =
            pr.assignment &&
            q("select worker_num from assignments where project_id=? and num=?")
              .pluck()
              .get(id, Number(pr.assignment.slice(1)));
          if (pr.assignment && !n) throw Error("Unknown assignment " + pr.assignment);
          update("assignment", pr.assignment);
          if (n) update("worker", "W" + n);
        }
        if (
          pr.worker &&
          !q("select 1 from workers where project_id=? and num=?").get(id, Number(pr.worker.slice(1)))
        )
          throw Error("Unknown worker " + pr.worker);
        if (pr.worker !== undefined || actor.worker) update("worker", pr.worker ?? actor.worker);
        if (pr.initiative !== undefined) {
          const targets = pr.initiative
            ? q("select id from projects where archived_at is null and (id=? or name=? collate nocase)")
                .pluck()
                .all(pr.initiative, pr.initiative)
            : [];
          if (pr.initiative && targets.length !== 1) throw Error("Choose an open Initiative by id or unique name");
          q(
            "insert into pr_owners(url,project_id,source,set_at) values(?,?,'manual',?) on conflict(url) do update set project_id=excluded.project_id,source=excluded.source,set_at=excluded.set_at",
          ).run(url, targets[0] ?? null, at);
        }
        for (const note of pr.notes ?? [])
          q(`insert into pr_notes(project_id,url,n,at,author,kind,text,link)
          select ?,?,coalesce(max(n),0)+1,?,?,?,?,? from pr_notes where project_id=? and url=?`).run(
            id,
            url,
            at,
            author,
            note.kind ?? "note",
            note.text,
            note.link ?? actor.threadId,
            id,
            url,
          );
        for (const answer of pr.answered ?? []) {
          if (
            !q(
              "update pr_notes set answered_at=?,answered_by=?,answer=? where project_id=? and url=? and n=? and kind='question' and answered_at is null",
            ).run(at, author, answer.text ?? null, id, url, answer.n).changes
          )
            throw Error("Unknown open PR question " + answer.n);
        }
        return { url };
      });
      return { prs };
    });
  }
}

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { githubGraphQl, type GraphQl } from "./github";
import { baselineState, diffWatch, parseWatch, watchQuery, PR_ID_QUERY, type WatchState } from "./watch-state";
import type { Reads } from "./read";

type RemotePr = {
  id: string;
  url: string;
  number: number;
  title: string;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  reviewDecision: string | null;
  mergeable: string;
  isDraft: boolean;
  commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
};
type QueueEntry = { at: number; rows: RemotePr[]; loading: boolean; error?: string };
interface Watch {
  url: string;
  project_id: string;
  node_id: string | null;
  gen: number;
  state: string | null;
  watcher_thread_id: string | null;
}
const listQuery = `query($q:String!,$cursor:String){search(query:$q,type:ISSUE,first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{... on PullRequest{
  id url number title headRefName baseRefName headRefOid reviewDecision mergeable isDraft commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}}`;
const token = async () => (await promisify(execFile)("gh", ["auth", "token"], { timeout: 5000 })).stdout.trim();

export class GithubPrs {
  private cache = new Map<string, QueueEntry>();
  private running = false;
  private disposed = false;
  constructor(
    readonly reads: Reads,
    readonly sdk: BbPluginApi["sdk"],
    readonly changed: () => void,
    readonly graph: GraphQl = githubGraphQl(token),
    readonly schedule?: (id: string) => void,
  ) {}
  private q = (sql: string) => this.reads.store.statement(sql);
  dispose() {
    this.disposed = true;
  }
  list(id: string, refresh = false) {
    const p = this.reads.project(id),
      memberIds: string[] = JSON.parse(p.member_project_ids);
    const entries = memberIds.map((member) => {
      let e = this.cache.get(member);
      if (!e) {
        e = { rows: [], at: 0, loading: false };
        this.cache.set(member, e);
      }
      if (!e.loading && (refresh || Date.now() - e.at > (p.paused ? 600000 : 120000))) {
        e.loading = true;
        const entry = e;
        void this.fetchRepo(member)
          .then((rows) => {
            entry.rows = rows;
            entry.error = undefined;
          })
          .catch((err) => {
            entry.error = String(err);
          })
          .finally(() => {
            entry.loading = false;
            entry.at = Date.now();
            if (!this.disposed) this.changed();
          });
      }
      return e;
    });
    const rows = entries
      .flatMap((e) => e.rows)
      .flatMap((pr) => {
        const url = canonicalPrUrl(pr.url)!;
        const owner = this.q("select project_id from pr_owners where url=?").pluck().get(url) as
          | string
          | null
          | undefined;
        if (owner && owner !== id) return [];
        const record = this.q(
          "select stage,category,note,worker,waiting_on from pr_records where project_id=? and url=?",
        ).get(id, url) as
          | {
              stage: string | null;
              category: string | null;
              note: string | null;
              worker: string | null;
              waiting_on: string | null;
            }
          | undefined;
        const watching = !!this.q("select 1 from pr_watches where url=? and muted=0 and project_id=?").get(url, id);
        return [
          {
            url,
            title: pr.title,
            number: pr.number,
            repo: url.split("/").slice(3, 5).join("/"),
            base: pr.baseRefName,
            head: pr.headRefName,
            ci: pr.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
            review: pr.reviewDecision,
            conflict: pr.mergeable === "CONFLICTING",
            stage:
              record?.stage ??
              (pr.isDraft ? "working" : pr.reviewDecision === "APPROVED" ? "ready-for-erwin" : "ready-for-review"),
            category: record?.category ?? null,
            note: record?.note ?? null,
            worker: record?.worker ?? null,
            owner: owner ?? null,
            watching,
          },
        ];
      });
    return {
      rows,
      loading: entries.some((e) => e.loading),
      errors: entries.flatMap((e) => (e.error ? [e.error] : [])),
    };
  }
  private repositories = new Map<string, Promise<string | undefined>>();
  private repo(projectId: string) {
    let entry = this.repositories.get(projectId);
    if (!entry) {
      entry = this.sdk.projects
        .get({ projectId })
        .then((project) =>
          /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(project.gitRemoteUrl ?? "")?.[1].toLowerCase(),
        )
        .catch((error) => {
          this.repositories.delete(projectId);
          throw error;
        });
      this.repositories.set(projectId, entry);
    }
    return entry;
  }
  async validateOwner(target: string, url: string) {
    const rows = this.q(
      "select member_project_ids from projects where archived_at is null and (id=? or name=? collate nocase)",
    )
      .pluck()
      .all(target, target);
    if (rows.length !== 1) throw Error("Choose one open Initiative");
    const repos = await Promise.all((JSON.parse(String(rows[0])) as string[]).map((id) => this.repo(id)));
    if (!repos.includes(url.split("/").slice(3, 5).join("/").toLowerCase()))
      throw Error("Destination Initiative has no member project for this repository");
  }
  private async fetchRepo(projectId: string) {
    const repo = await this.repo(projectId);
    if (!repo) return [];
    let cursor: string | null = null;
    const rows: RemotePr[] = [];
    do {
      const result = (await this.graph(
        listQuery,
        { q: "is:pr is:open author:@me repo:" + repo, cursor },
        30000,
      )) as { search: { nodes: RemotePr[]; pageInfo: { hasNextPage: boolean; endCursor: string } } };
      rows.push(...result.search.nodes);
      cursor = result.search.pageInfo.hasNextPage ? result.search.pageInfo.endCursor : null;
    } while (cursor && !this.disposed);
    return rows;
  }
  url(id: string, ref: string) {
    const exact = canonicalPrUrl(ref);
    if (exact) return exact;
    const urls = this.list(id)
      .rows.filter((r) => ref === "#" + r.number || ref === r.repo.split("/")[1] + "#" + r.number)
      .map((r) => r.url);
    if (urls.length !== 1) throw Error("Give a full PR URL or owner/repository#number");
    return urls[0];
  }
  detail(id: string, ref: string) {
    const url = this.url(id, ref);
    const record = this.q(
      "select stage,note,category,waiting_on,changes,decision,worker,assignment,stage_set_at,updated_at from pr_records where project_id=? and url=?",
    ).get(id, url) as
      | {
          stage: string | null;
          note: string | null;
          category: string | null;
          worker: string | null;
          assignment: string | null;
          waiting_on: string | null;
          changes: string | null;
          decision: string | null;
          updated_at: number;
        }
      | undefined;
    return {
      url,
      stage: record?.stage ?? null,
      note: record?.note ?? null,
      category: record?.category ?? null,
      worker: record?.worker ?? null,
      assignment: record?.assignment ?? null,
      waitingOn: record?.waiting_on ?? null,
      changes: JSON.parse(record?.changes ?? "[]"),
      decision: JSON.parse(record?.decision ?? "null"),
      notes: this.q(
        "select n,at,author,kind,text,link,answered_at,answer from pr_notes where project_id=? and url=? order by n desc limit 100",
      ).all(id, url),
      watch:
        this.q("select muted,since,state,watcher_thread_id from pr_watches where project_id=? and url=?").get(
          id,
          url,
        ) ?? null,
    };
  }
  watch(id: string, ref: string, thread: string, remove = false, lead = false) {
    const url = this.url(id, ref);
    if (remove) {
      if (
        !this.q(
          "update pr_watches set muted=1,watcher_thread_id=null,updated_at=?,gen=gen+1 where url=? and project_id=? and (watcher_thread_id=? or ?)",
        ).run(Date.now(), url, id, thread, Number(lead)).changes
      )
        throw Error("No matching watch");
    } else {
      const held = this.q("select project_id,watcher_thread_id from pr_watches where url=? and muted=0").get(
        url,
      ) as Watch | undefined;
      if (held && (held.project_id !== id || (!lead && held.watcher_thread_id !== thread)))
        throw Error("PR already watched by another worker or Initiative");
      const cached = Array.from(this.cache.values())
        .flatMap((e) => e.rows)
        .find((r) => canonicalPrUrl(r.url) === url);
      const now = Date.now();
      this.q(
        `insert into pr_watches(url,project_id,node_id,muted,since,gen,watcher_thread_id,updated_at) values(?,?,?,0,?,1,?,?)
        on conflict(url) do update set project_id=excluded.project_id,muted=0,state=null,since=excluded.since,gen=pr_watches.gen+1,
        watcher_thread_id=excluded.watcher_thread_id,updated_at=excluded.updated_at where muted=1 or project_id!=excluded.project_id or watcher_thread_id is not excluded.watcher_thread_id`,
      ).run(url, id, cached?.id ?? null, now, thread, now);
    }
    this.changed();
    if (!remove) void this.poll().catch(() => {});
    return this.detail(id, url);
  }
  async poll() {
    if (this.running || this.disposed) return;
    this.running = true;
    try {
      const rows = this.q(
        `select w.* from pr_watches w join projects p on p.id=w.project_id where w.muted=0 and p.archived_at is null and p.paused=0
        and coalesce(json_extract(w.state,'$.ended'),'')='' and coalesce(json_extract(w.state,'$.readAt'),0)<? order by w.updated_at`,
      ).all(Date.now() - 120000) as Watch[];
      for (let offset = 0; offset < rows.length && !this.disposed; offset += 25) {
        const batch = rows.slice(offset, offset + 25);
        for (const row of batch.filter((r) => !r.node_id)) {
          const [, owner, name, number] =
            /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(row.url) ?? [];
          if (!number) continue;
          try {
            const data = (await this.graph(PR_ID_QUERY, { owner, name, number: Number(number) }, 15000)) as {
              repository: { pullRequest: { id: string } | null } | null;
            };
            row.node_id = data.repository?.pullRequest?.id ?? null;
            if (row.node_id && !this.disposed)
              this.q("update pr_watches set node_id=? where url=? and gen=?").run(row.node_id, row.url, row.gen);
          } catch (error) {
            console.warn("PR lookup", row.url, error);
          }
        }
        const known = batch.filter((r) => r.node_id);
        if (!known.length || this.disposed) continue;
        try {
          const data = (await this.graph(
            watchQuery(known.length, true),
            Object.fromEntries(known.map((r, i) => ["i" + i, r.node_id])),
            30000,
          )) as Record<string, unknown> & { viewer: { login: string } };
          if (this.disposed) return;
          const merged = new Set<string>();
          let tasksChanged = false;
          this.reads.store.db.transaction(() => {
            for (const [i, row] of known.entries()) {
              const facts = parseWatch(data["p" + i]);
              if (!facts) continue;
              const prev: WatchState | null = JSON.parse(row.state ?? "null");
              const now = Date.now(),
                ctx = {
                  now,
                  login: data.viewer.login,
                  repoHasChecks: !!prev?.passed || !!prev?.failing.length,
                  fingerprint: facts.head,
                };
              const { state, changes } = prev
                ? diffWatch(prev, facts, ctx)
                : { state: baselineState(facts, now, facts.head), changes: [] };
              if (
                !this.q("update pr_watches set state=?,updated_at=? where url=? and gen=? and muted=0").run(
                  JSON.stringify(state),
                  now,
                  row.url,
                  row.gen,
                ).changes
              )
                continue;
              if (facts.state === "MERGED" && !this.q("select 1 from pr_states where url=? and state='MERGED'").get(row.url)) {
                merged.add(row.project_id);
                const assignment = this.q(`select a.num from pr_records r join assignments a on a.project_id=r.project_id
                  where r.project_id=? and r.url=? and (r.assignment='A'||a.num or
                  (r.assignment is null and r.worker='W'||a.worker_num and a.created_at<=r.updated_at))
                  order by a.num desc limit 1`).pluck().get(row.project_id, row.url);
                if (typeof assignment === "number" && advanceTasks(this.reads.store, row.project_id, assignment, "done", "Merged " + row.url))
                  tasksChanged = true;
              }
              this.q(
                "insert into pr_states(url,state,checked_at) values(?,?,?) on conflict(url) do update set state=excluded.state,checked_at=excluded.checked_at",
              ).run(row.url, facts.state, now);
              const news = [
                ...changes,
                ...(prev && !prev.ended && state.ended ? [{ kind: state.ended.toLowerCase() }] : []),
              ];
              if (news.length)
                this.q(
                  "insert into pr_wakes(project_id,url,thread_id,head,pr,changes,created_at,gen,state) values(?,?,?,?,?,?,?,?,'pending')",
                ).run(
                  row.project_id,
                  row.url,
                  row.watcher_thread_id,
                  facts.head,
                  JSON.stringify({
                    repo: row.url.split("/").slice(3, 5).join("/"),
                    number: Number(row.url.split("/").at(-1)),
                    title: facts.title ?? row.url,
                  }),
                  JSON.stringify(news),
                  now,
                  row.gen,
                );
            }
          })();
          if (tasksChanged) {
            this.reads.store.treeRev++;
            this.reads.store.changed(false);
          }
          for (const id of merged) this.schedule?.(id);
          this.changed();
        } catch (error) {
          console.warn("PR watch batch", error);
        }
      }
      const wakes = this.q(
        `select k.id,k.url,k.changes,p.coordinator_thread_id as lead,case when exists(select 1 from workers wk where wk.thread_id=w.watcher_thread_id and wk.state='active' and wk.user_stopped=0 and wk.project_id=k.project_id) then w.watcher_thread_id else p.coordinator_thread_id end as target from pr_wakes k
        join pr_watches w on w.url=k.url and w.gen=k.gen join projects p on p.id=k.project_id where k.state='pending' and w.muted=0 and p.archived_at is null and p.paused=0 order by k.id limit 100`,
      ).all() as { id: number; url: string; target: string | null; lead: string | null; changes: string }[];
      for (const wake of wakes) {
        if (this.disposed) return;
        const send = (threadId: string) =>
          this.sdk.threads.send({
            threadId,
            mode: "queue-if-active",
            input: [{ type: "text", text: wake.url + " " + wake.changes, mentions: [] }],
          });
        try {
          if (!wake.target) throw Error("No recipient");
          let routed = wake.target;
          try {
            await send(routed);
          } catch (error) {
            if (!wake.lead || wake.lead === routed) throw error;
            routed = wake.lead;
            await send(routed);
          }
          this.q("update pr_wakes set state='sent',sent_at=?,routed=? where id=?").run(Date.now(), routed, wake.id);
        } catch (error) {
          console.warn("PR wake", wake.id, error);
          this.q(
            "update pr_wakes set refusals=refusals+1,state=case when refusals+1>=5 then 'failed' else 'pending' end where id=?",
          ).run(wake.id);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
