import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { queries, queryKeys, useApi, useCommand } from "./queries";
import { refresh } from "./query";
import type { GithubPrs } from "../server/prs";
type Row = ReturnType<GithubPrs["list"]>["rows"][number];
interface Note {
  n: number;
  kind: string;
  text: string;
  answer: string | null;
  answered_at: number | null;
}
export function stacks(rows: Row[]) {
  const byBranch = new Map(rows.map((r) => [r.repo + "/" + r.head, r]));
  const children = new Map<string, Row[]>();
  const roots = rows.filter((r) => {
    const parent = byBranch.get(r.repo + "/" + r.base);
    if (!parent || parent === r) return true;
    const set = children.get(parent.url) ?? [];
    set.push(r);
    children.set(parent.url, set);
    return false;
  });
  const result: { row: Row; depth: number; root: Row }[] = [],
    seen = new Set<string>();
  function visit(row: Row, depth: number, root: Row) {
    if (seen.has(row.url)) return;
    seen.add(row.url);
    result.push({ row, depth, root });
    for (const child of children.get(row.url) ?? []) visit(child, depth + 1, root);
  }
  for (const r of [...roots, ...rows]) visit(r, 0, r);
  return result;
}
function Detail({ id, pr }: { id: string; pr: Row }) {
  const api = useApi(),
    detail = useQuery(queries.detail(api, id, pr.url)),
    write = useCommand(id),
    tree = useQuery(queries.tree(api)),
    [text, setText] = useState("");
  const record = (patch: object) =>
    write.mutate(
      { tool: "pr", prs: [{ url: pr.url, ...patch }] },
      {
        onSuccess: () => {
          if ("notes" in patch || "answered" in patch) setText("");
        },
      },
    );
  return (
    <div>
      {pr.note && <p>{pr.note}</p>}
      <label>
        Adventure{" "}
        <select value={pr.owner ?? ""} onChange={(e) => record({ initiative: e.target.value || null })}>
          <option value="">Unassigned</option>
          {tree.data?.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <button onClick={() => write.mutate({ tool: pr.watching ? "pr_unwatch" : "pr_watch", pr: pr.url })}>
        {pr.watching ? "Unwatch" : "Watch"}
      </button>
      <a href={pr.url} target="_blank" rel="noreferrer">
        Open pull request
      </a>
      {(detail.data?.notes as Note[] | undefined)?.map((n) => (
        <p key={n.n}>
          {n.kind} · {n.text} {n.answer}
          {n.kind === "question" && !n.answered_at && (
            <button disabled={!text.trim()} onClick={() => record({ answered: [{ n: n.n, text }] })}>
              Answer
            </button>
          )}
        </p>
      ))}
      <textarea aria-label="PR note or answer" value={text} onChange={(e) => setText(e.target.value)} />
      <button disabled={!text.trim()} onClick={() => record({ notes: [{ text }] })}>
        Add note
      </button>
      {(write.error ?? detail.error)?.message}
    </div>
  );
}
export function PrsTab({ id }: { id: string }) {
  const api = useApi(),
    c = useQueryClient(),
    list = useQuery(queries.prs(api, id)),
    [group, setGroup] = useState<"stage" | "category">("stage"),
    [expanded, setExpanded] = useState("");
  const update = useMutation({
    mutationFn: () => api.call("prs", { projectId: id, refresh: true }),
    onSuccess: (data) => c.setQueryData(queryKeys.prs(id), data),
  });
  const groups = Object.groupBy(stacks(list.data?.rows ?? []), (r) => r.root[group] ?? "Uncategorized");
  return (
    <>
      <header>
        <label>
          Group by{" "}
          <select value={group} onChange={(e) => setGroup(e.target.value as typeof group)}>
            <option value="stage">Stage</option>
            <option value="category">Category</option>
          </select>
        </label>
        <button onClick={() => update.mutate()}>Refresh</button>
      </header>
      {list.data?.loading && <p>Refreshing pull requests…</p>}
      {list.data?.errors.map((e) => (
        <p key={e}>{e}</p>
      ))}
      {Object.entries(groups).map(([g, rows]) => (
        <section key={g}>
          <h3>{g}</h3>
          {rows!.map(({ row: r, depth }) => (
            <article key={r.url} style={{ marginInlineStart: Math.min(depth, 5) * 10 }}>
              <button className="row" onClick={() => setExpanded(expanded === r.url ? "" : r.url)}>
                {depth > 0 ? "↳ " : ""}#{r.number} · {r.title}
              </button>
              <small>
                {[r.ci, r.review, r.conflict ? "Conflicts" : null, r.worker].filter(Boolean).join(" · ")}
              </small>
              {expanded === r.url && <Detail id={id} pr={r} />}
            </article>
          ))}
        </section>
      ))}
      {!list.data?.loading && !list.isPending && !list.data?.rows.length && <p>No open pull requests.</p>}
      {list.error?.message}
    </>
  );
}
