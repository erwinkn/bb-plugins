import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { UrlLink } from "@get-bb/plugin-sdk/app";
import { queries, queryKeys, useApi, useCommand } from "./queries";
import type { GithubPrs } from "../server/prs";
import { Btn, cx, EmptyState, Icon, InlineError, INPUT_CLASS, MonoTag, Pill, Segmented, Skeleton, type Tone } from "./kit";

type Row = ReturnType<GithubPrs["list"]>["rows"][number];
interface Note { n: number; kind: string; text: string; answer: string | null; answered_at: number | null; }

const STAGE_LABELS: Record<string, { label: string; order: number; tone: Tone }> = {
  "ready-for-erwin": { label: "Ready for you", order: 0, tone: "attention" },
  "ready-for-review": { label: "Ready for review", order: 1, tone: "info" },
  "in-review": { label: "In review", order: 2, tone: "info" },
  working: { label: "Working", order: 3, tone: "neutral" },
  experiment: { label: "Experiment", order: 4, tone: "neutral" },
};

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
  const result: { row: Row; depth: number; root: Row }[] = [], seen = new Set<string>();
  function visit(row: Row, depth: number, root: Row) {
    if (seen.has(row.url)) return;
    seen.add(row.url);
    result.push({ row, depth, root });
    for (const child of children.get(row.url) ?? []) visit(child, depth + 1, root);
  }
  for (const r of [...roots, ...rows]) visit(r, 0, r);
  return result;
}

function CiBadge({ ci }: { ci: string | null }) {
  if (!ci) return null;
  const s = ci.toUpperCase();
  if (s === "SUCCESS") return <span title="CI passing" className="inline-flex shrink-0 items-center text-[var(--success)]"><Icon name="CircleCheck" className="size-3.5" label="CI passing" /></span>;
  if (s === "FAILURE" || s === "ERROR") return <span title={`CI ${ci.toLowerCase()}`} className="inline-flex shrink-0 items-center text-[var(--destructive-text,var(--destructive))]"><Icon name="CircleX" className="size-3.5" label={`CI ${ci.toLowerCase()}`} /></span>;
  return <span title={`CI ${ci.toLowerCase()}`} className="inline-flex shrink-0 items-center text-[var(--warning-text,var(--warning))]"><Icon name="Clock" className="size-3.5" label={`CI ${ci.toLowerCase()}`} /></span>;
}

function reviewPill(review: string | null): { label: string; tone: Tone } | null {
  if (!review) return null;
  if (review === "APPROVED") return { label: "Approved", tone: "success" };
  if (review === "CHANGES_REQUESTED") return { label: "Changes requested", tone: "danger" };
  if (review === "REVIEW_REQUIRED") return { label: "Review required", tone: "warning" };
  return { label: review.toLowerCase().replace(/_/g, " "), tone: "neutral" };
}

function PrDetail({ id, pr }: { id: string; pr: Row }) {
  const api = useApi(), detail = useQuery(queries.detail(api, id, pr.url)), write = useCommand(id), tree = useQuery(queries.tree(api));
  const [noteText, setNoteText] = useState(""), [answers, setAnswers] = useState<Record<number, string>>({});
  const record = (patch: object, onDone?: () => void) =>
    write.mutate({ tool: "pr", prs: [{ url: pr.url, ...patch }] }, { onSuccess: onDone });
  const notes = (detail.data?.notes as Note[] | undefined) ?? [];

  return (
    <div className="grid gap-3 border-t border-border/60 bg-muted/20 px-3.5 py-3">
      {pr.note && <p className="text-xs leading-relaxed text-foreground">{pr.note}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <span>Adventure</span>
          <select value={pr.owner ?? ""} onChange={(e) => record({ initiative: e.target.value || null })}
            className="h-7 rounded-md border border-border bg-card px-2 text-xs text-foreground outline-none focus:border-ring">
            <option value="">Unassigned</option>
            {tree.data?.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <Btn variant={pr.watching ? "secondary" : "ghost"} size="xs" disabled={write.isPending}
          onClick={() => write.mutate({ tool: pr.watching ? "pr_unwatch" : "pr_watch", pr: pr.url })}>
          <Icon name={pr.watching ? "BellDot" : "Eye"} className="size-3.5" />
          <span>{pr.watching ? "Watching" : "Watch"}</span>
        </Btn>
        <UrlLink href={pr.url} target="_blank" rel="noreferrer"
          className="ml-auto inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground">
          <span>Open on GitHub</span><Icon name="ExternalLink" className="size-3" />
        </UrlLink>
      </div>

      {notes.length > 0 && (
        <div className="grid gap-2">
          {notes.map((n) => {
            const isOpenQ = n.kind === "question" && !n.answered_at, draft = answers[n.n] ?? "";
            return (
              <div key={n.n} className={cx("grid gap-2 rounded-lg border p-2.5 text-xs", isOpenQ ? "border-[var(--warning)]/40 bg-card" : "border-border/70 bg-background/70")}>
                <div className="flex items-start gap-2">
                  <Pill tone={isOpenQ ? "attention" : "neutral"}>{n.kind}</Pill>
                  <p className="min-w-0 flex-1 leading-relaxed text-foreground">{n.text}</p>
                </div>
                {n.answer && <p className="border-l-2 border-border pl-2.5 text-muted-foreground"><span className="font-medium text-foreground">Answer:</span> {n.answer}</p>}
                {isOpenQ && (
                  <div className="flex items-center gap-2">
                    <input aria-label={`Answer question ${n.n}`} placeholder="Reply to PR question…" value={draft}
                      onChange={(e) => setAnswers((cur) => ({ ...cur, [n.n]: e.target.value }))} className={cx(INPUT_CLASS, "h-7 flex-1 text-xs")} />
                    <Btn variant="primary" size="xs" disabled={write.isPending || !draft.trim()}
                      onClick={() => record({ answered: [{ n: n.n, text: draft.trim() }] }, () => setAnswers((cur) => ({ ...cur, [n.n]: "" })))}>
                      Answer
                    </Btn>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <form className="flex items-start gap-2" onSubmit={(e) => { e.preventDefault(); if (noteText.trim()) record({ notes: [{ text: noteText.trim() }] }, () => setNoteText("")); }}>
        <input aria-label="PR note or answer" placeholder="Add a note to this PR…" value={noteText}
          onChange={(e) => setNoteText(e.target.value)} className={cx(INPUT_CLASS, "h-8 flex-1 text-xs")} />
        <Btn type="submit" variant="secondary" size="sm" disabled={write.isPending || !noteText.trim()}>Add note</Btn>
      </form>
      <InlineError error={write.error ?? detail.error} />
    </div>
  );
}

export function PrsTab({ id }: { id: string }) {
  const api = useApi(), c = useQueryClient(), list = useQuery(queries.prs(api, id)), tree = useQuery(queries.tree(api)), write = useCommand(id);
  const [group, setGroup] = useState<"stage" | "category">("stage"), [search, setSearch] = useState(""), [expanded, setExpanded] = useState("");
  const update = useMutation({
    mutationFn: () => api.call("prs", { projectId: id, refresh: true }),
    onSuccess: (data) => c.setQueryData(queryKeys.prs(id), data),
  });
  const projectNames = useMemo(() => new Map((tree.data?.projects ?? []).map((p) => [p.id, p.name])), [tree.data?.projects]);

  const grouped = useMemo(() => {
    const q = search.trim().toLowerCase();
    const stacked = stacks(list.data?.rows ?? []).filter(({ row }) =>
      !q || row.title.toLowerCase().includes(q) || row.repo.toLowerCase().includes(q) || String(row.number).includes(q) || (row.worker ?? "").toLowerCase().includes(q),
    );
    const map = new Map<string, typeof stacked>();
    for (const item of stacked) {
      const key = item.root[group] ?? "Uncategorized";
      const arr = map.get(key) ?? [];
      arr.push(item);
      map.set(key, arr);
    }
    return [...map.entries()].sort(([a], [b]) => group === "stage" ? (STAGE_LABELS[a]?.order ?? 99) - (STAGE_LABELS[b]?.order ?? 99) : a.localeCompare(b));
  }, [list.data?.rows, group, search]);

  const refreshing = list.data?.loading || update.isPending;
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented ariaLabel="Group pull requests by" value={group} onChange={setGroup} options={[{ value: "stage", label: "Stage" }, { value: "category", label: "Category" }]} />
        <div className="relative min-w-[10rem] flex-1">
          <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"><Icon name="Search" className="size-3.5" /></span>
          <input type="search" aria-label="Filter pull requests" placeholder="Filter PRs…" value={search}
            onChange={(e) => setSearch(e.target.value)} className={cx(INPUT_CLASS, "h-8 pl-8 text-xs")} />
        </div>
        <Btn variant="secondary" size="sm" disabled={refreshing} onClick={() => update.mutate()}>
          <Icon name="ArrowReloadHorizontal" fallback="RotateCcw" className={cx("size-3.5", refreshing && "animate-spin")} />
          <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
        </Btn>
      </div>

      {list.data?.errors.map((e) => <InlineError key={e} error={e} />)}
      <InlineError error={list.error ?? update.error} />

      {list.isPending && !list.data ? (
        <div className="grid gap-2"><Skeleton className="h-14 rounded-xl" /><Skeleton className="h-14 rounded-xl" /></div>
      ) : grouped.length === 0 ? (
        <EmptyState icon="GitPullRequest" title={list.data?.rows.length ? "No matching pull requests" : "No open pull requests."}
          description={list.data?.rows.length ? "Try clearing your search filter." : "Open pull requests from this Initiative's member repositories will appear here."} />
      ) : (
        <div className="grid gap-4">
          {grouped.map(([g, rows]) => {
            const meta = group === "stage" ? STAGE_LABELS[g] : undefined;
            return (
              <section key={g} className="overflow-hidden rounded-xl border border-border bg-card">
                <div className="flex items-center justify-between border-b border-border/70 bg-muted/25 px-3.5 py-2">
                  <span className="text-xs font-semibold text-foreground">{meta?.label ?? g}</span>
                  <Pill tone={meta?.tone ?? "neutral"}>{rows.length}</Pill>
                </div>
                <div className="divide-y divide-border/70">
                  {rows.map(({ row: r, depth }) => {
                    const isOpen = expanded === r.url, rev = reviewPill(r.review);
                    const repoShort = r.repo.includes("/") ? r.repo.split("/")[1] : r.repo;
                    return (
                      <article key={r.url}>
                        <div className="flex items-start gap-2 px-3 py-2.5">
                          {depth > 0 && (
                            <span aria-hidden="true" style={{ marginInlineStart: (Math.min(depth, 4) - 1) * 12 }}
                              className="mt-0.5 shrink-0 select-none font-mono text-xs text-muted-foreground/60">└</span>
                          )}
                          <button type="button" aria-expanded={isOpen} onClick={() => setExpanded(isOpen ? "" : r.url)}
                            className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1.5 overflow-hidden text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
                            <div className="flex w-full min-w-0 items-center gap-1.5">
                              <CiBadge ci={r.ci} />
                              <MonoTag>#{r.number}</MonoTag>
                              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{r.title}</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="rounded bg-muted/50 px-1.5 font-mono text-[11px] text-muted-foreground">{repoShort}</span>
                              {rev && <Pill tone={rev.tone}>{rev.label}</Pill>}
                              {r.conflict && <Pill tone="danger">Conflicts</Pill>}
                              {r.worker && <MonoTag>{r.worker}</MonoTag>}
                              {r.owner && projectNames.get(r.owner) && <Pill tone="neutral">{projectNames.get(r.owner)}</Pill>}
                            </div>
                          </button>
                          <Btn variant="ghost" size="icon" title={r.watching ? "Stop watching PR" : "Watch PR"}
                            aria-label={r.watching ? `Unwatch #${r.number}` : `Watch #${r.number}`}
                            onClick={() => write.mutate({ tool: r.watching ? "pr_unwatch" : "pr_watch", pr: r.url })}
                            className={cx(r.watching && "text-[var(--warning-text,var(--attention))]")}>
                            <Icon name={r.watching ? "BellDot" : "Eye"} className="size-3.5" />
                          </Btn>
                        </div>
                        {isOpen && <PrDetail id={id} pr={r} />}
                      </article>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
