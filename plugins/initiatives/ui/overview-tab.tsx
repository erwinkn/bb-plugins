import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { experimental_useSidebarThreads as useSidebarThreads, Markdown, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { FullOverview } from "../shared/contract";
import type { WorkerGroup } from "../shared/types";
import { queries, useApi, useCommand } from "./queries";
import { Btn, cx, Icon, ink, InlineError, InlineText, INPUT_CLASS, ModelChip, MonoTag, Pill, Ref, shortModel, type Tone } from "./kit";

interface DecisionBody {
  question?: string;
  context?: string;
  options?: { label: string; consequences: string }[];
  recommendation?: string;
  answer?: { choice?: string | null; note?: string; at?: number };
}

function parseDecision(raw: string): DecisionBody {
  try { return JSON.parse(raw) as DecisionBody; } catch { return {}; }
}

/** A thread's child threads, paged; `empty` says so instead of rendering nothing. */
export function ChildThreads({ id, thread, empty }: { id: string; thread: string; empty?: boolean }) {
  const [pages, setPages] = useState([0]), api = useApi(), navigate = useBbNavigate();
  const page = useQuery(queries.child(api, id, thread, pages[pages.length - 1]));
  const next = page.data?.next;
  if (pages.length === 1 && !page.isLoading && !page.data?.rows.length && !page.data?.loading && !page.error && !page.data?.error)
    return empty && page.data ? <p className="text-xs text-muted-foreground">No child threads.</p> : null;
  return (
    <div className="grid grid-cols-1 gap-1 border-l border-border pl-2">
      {page.data?.rows.map((t) => (
        <button key={t.id} type="button" title={t.title} onClick={() => navigate.toThread(t.id)}
          className="flex min-w-0 cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-accent">
          <span className="flex min-w-0 items-center gap-1.5">
            <Icon name="CornerDownRight" className="size-3 text-muted-foreground" />
            <span className="truncate font-medium text-foreground">{t.title}</span>
          </span>
          <Pill tone={t.status === "active" ? "violet" : "neutral"}>{t.status}</Pill>
        </button>
      ))}
      {(page.isLoading || page.data?.loading) && <span className="text-xs text-muted-foreground">Loading child threads…</span>}
      <InlineError error={page.error ?? page.data?.error} />
      {(pages.length > 1 || next != null) && <div className="flex gap-2">
        <Btn variant="ghost" size="xs" disabled={pages.length === 1} onClick={() => setPages(pages.slice(0, -1))}>Previous</Btn>
        <Btn variant="ghost" size="xs" disabled={next == null} onClick={() => next != null && setPages([...pages, next])}>Next</Btn>
      </div>}
    </div>
  );
}

function QuestionCard({ id, q }: { id: string; q: FullOverview["questions"][number] }) {
  const write = useCommand(id), [choice, setChoice] = useState(""), [text, setText] = useState("");
  const body = useMemo(() => parseDecision(q.body), [q.body]);
  const rec = body.recommendation?.trim();
  const recMatchesOption = Boolean(rec && body.options?.some((o) => rec.toLowerCase().includes(o.label.toLowerCase())));

  return (
    <article className="ini-bar ini-attention grid gap-3 rounded-xl border border-border bg-card p-3.5 pl-4 shadow-xs">
      <div className="flex items-start gap-2">
        <Ref id={"D" + q.num} className="mt-px" />
        <div className="min-w-0 flex-1">
          <h4 className="text-sm font-semibold leading-snug text-foreground"><InlineText text={body.question ?? q.title} /></h4>
          {body.context && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{body.context}</p>}
        </div>
      </div>

      {body.options && body.options.length > 0 && (
        <div role="radiogroup" aria-label={`Options for D${q.num}`} className="grid gap-1.5">
          {body.options.map((o) => {
            const selected = choice === o.label;
            const recommended = Boolean(rec && rec.toLowerCase().includes(o.label.toLowerCase()));
            return (
              <label key={o.label} className={cx("flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-xs transition-colors",
                selected ? "ini-tint ini-attention" : "border-border bg-background/60 hover:border-foreground/25 hover:bg-accent/35")}>
                <input type="radio" name={"d" + q.num} checked={selected} onChange={() => setChoice(o.label)} className="mt-0.5 shrink-0 accent-[var(--ini-fg,var(--primary))]" />
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                    <span>{o.label}</span>
                    {recommended && <Pill tone="success">Recommended</Pill>}
                  </span>
                  {o.consequences && <span className="leading-relaxed text-muted-foreground">{o.consequences}</span>}
                </span>
              </label>
            );
          })}
        </div>
      )}

      {rec && !recMatchesOption && (
        <div className="ini-tint ini-info flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs">
          <Icon name="Info" className="mt-0.5 size-3.5" />
          <span className="min-w-0 flex-1"><strong className="font-medium">Recommendation:</strong> {rec}</span>
        </div>
      )}

      <textarea aria-label="Answer note" rows={2} placeholder={choice ? "Optional note or nuance…" : "Write your answer…"}
        value={text} onChange={(e) => setText(e.target.value)} className={cx(INPUT_CLASS, "min-h-[3.25rem] resize-y")} />
      <InlineError error={write.error} />
      <div className="flex items-center justify-end gap-2">
        <Btn variant="ghost" size="sm" disabled={write.isPending}
          onClick={() => write.mutate({ tool: "question", withdraw: "D" + q.num, reason: text.trim() || "Dismissed in the Inbox" })}>
          Dismiss
        </Btn>
        <Btn variant="primary" size="sm" disabled={write.isPending || (!text.trim() && !choice)}
          onClick={() =>
            write.mutate({
              tool: "question",
              answered: "D" + q.num,
              text: text.trim() || choice,
              ...(choice ? { choice } : {}),
            })
          }>
          <Icon name="Check" className="size-3.5" /><span>{write.isPending ? "Sending…" : "Answer"}</span>
        </Btn>
      </div>
    </article>
  );
}

const WORKER_STATE_LABEL: Record<WorkerGroup, { label: string; tone: Tone }> = {
  needs: { label: "Needs input", tone: "attention" },
  working: { label: "Working", tone: "info" },
  waiting: { label: "Waiting", tone: "info" },
  done: { label: "Done", tone: "success" },
  stopped: { label: "Stopped", tone: "danger" },
  idle: { label: "Idle", tone: "neutral" },
};

function WorkerRow({ w, id, group }: { w: FullOverview["workers"]["current"][number]; id: string; group: WorkerGroup }) {
  const [open, setOpen] = useState(false), [showHandoff, setShowHandoff] = useState(false), [message, setMessage] = useState("");
  const write = useCommand(id), nav = useBbNavigate(), isActive = group === "working" || group === "needs", badge = WORKER_STATE_LABEL[group];

  return (
    <div className={cx("transition-colors", open && "bg-muted/20")}>
      <div className="flex items-center gap-2 px-3 py-2.5">
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <span aria-hidden="true" className={cx("size-2 shrink-0 rounded-full bg-current", ink(badge.tone), group === "working" && "animate-pulse", group === "idle" && "opacity-50")} />
          <Ref id={w.ref} />
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{w.label}</span>
          {w.profile && (
            <ModelChip provider={w.profile} className="ini-hide-narrow">{shortModel(w.profile)}</ModelChip>
          )}
          {!isActive && <Pill tone={badge.tone}>{badge.label}</Pill>}
          <Icon name="ChevronDown" className={cx("size-3.5 text-muted-foreground transition-transform", open && "rotate-180")} />
        </button>
        {w.threadId && (
          <Btn variant="ghost" size="icon" title={`Open ${w.ref} thread`} aria-label={`Open ${w.ref} thread`} onClick={() => nav.toThread(w.threadId!)}>
            <Icon name="ArrowUpRight" fallback="ExternalLink" className="size-3.5" />
          </Btn>
        )}
      </div>

      {open && (
        <div className="grid gap-3 border-t border-border/60 bg-background/50 px-3.5 py-3">
          {w.profile && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="font-mono">{w.profile}</span><Pill tone="neutral">{w.kind}</Pill>
            </div>
          )}
          {w.report ? (
            <div className="grid gap-2 rounded-lg border border-border bg-card p-3">
              <div className="flex items-center justify-between gap-2">
                <Pill tone={w.report.outcome === "done" ? "success" : w.report.outcome === "blocked" ? "attention" : "danger"}>{w.report.outcome}</Pill>
                {w.report.report && w.report.report !== w.report.summary && (
                  <button type="button" onClick={() => setShowHandoff((v) => !v)} className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                    {showHandoff ? "Hide handoff" : "View handoff"}
                  </button>
                )}
              </div>
              <p className="text-xs leading-relaxed text-foreground">{w.report.summary}</p>
              {showHandoff && (
                <div className="max-h-60 overflow-y-auto rounded-md border border-border/70 bg-muted/25 p-2.5 text-xs">
                  <Markdown content={w.report.report} />
                </div>
              )}
            </div>
          ) : <p className="text-xs text-muted-foreground">No report filed yet.</p>}

          {w.threadId && <ChildThreads id={id} thread={w.threadId} />}

          <form className="flex items-center gap-2" onSubmit={(e) => {
            e.preventDefault();
            if (message.trim()) write.mutate({ tool: "message", to: w.ref, text: message.trim() }, { onSuccess: () => setMessage("") });
          }}>
            <input required aria-label={"Message " + w.ref} placeholder={isActive ? `Steer ${w.ref}…` : `Continue ${w.ref} with a follow-up…`}
              value={message} onChange={(e) => setMessage(e.target.value)} className={cx(INPUT_CLASS, "h-8 flex-1 text-xs")} />
            <Btn type="submit" variant="primary" size="sm" disabled={write.isPending || !message.trim()}>{isActive ? "Steer" : "Continue"}</Btn>
          </form>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              {w.threadId && (
                <Btn variant="secondary" size="xs" onClick={() => nav.toThread(w.threadId!)}>
                  <Icon name="MessageSquare" className="size-3" /><span>Open thread</span>
                </Btn>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              {isActive && (
                <Btn variant="dangerGhost" size="xs" disabled={write.isPending}
                  onClick={() => write.mutate({ tool: "worker", action: "stop", worker: w.ref })}>
                  <Icon name="Square" className="size-3" /><span>Stop</span>
                </Btn>
              )}
              <Btn variant="ghost" size="xs" disabled={write.isPending}
                onClick={() => write.mutate({ tool: "worker", action: "retire", worker: w.ref })}>
                <Icon name="Archive" className="size-3" /><span>Retire</span>
              </Btn>
            </div>
          </div>
          <InlineError error={write.error} />
        </div>
      )}
    </div>
  );
}

const TASK_TONE: Record<string, Tone> = { done: "success", in_progress: "info", running: "info", cancelled: "neutral", planned: "indigo", blocked: "danger" };
const ACTIVE = new Set(["in_progress", "running", "blocked"]);

const openOrder = ["in_progress", "blocked", "planned"];
const views = ["Open", "Blocked", "Done", "All"] as const;
const closed = (status: string) => status === "done" || status === "cancelled";

function TaskRow({ id, t }: { id: string; t: FullOverview["tasks"][number] }) {
  const [open, setOpen] = useState(false), write = useCommand(id), isDone = closed(t.status), tone = TASK_TONE[t.status] ?? "neutral";
  return (
    <div className={cx(ACTIVE.has(t.status) && `ini-bar ini-${tone}`)}>
      <div className="flex items-center gap-2 px-3 py-2">
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <MonoTag>T{t.num}</MonoTag>
          <span className={cx("min-w-0 flex-1 truncate text-[13px]", isDone ? "text-muted-foreground line-through" : "font-medium text-foreground")}>{t.title}</span>
          {t.worker && <Ref id={t.worker} className="ini-hide-narrow" />}
          <Pill tone={tone} dot={tone === "info"}>{t.status.replace("_", " ")}</Pill>
        </button>
        <Btn variant="outline" size="xs" disabled={write.isPending} title={isDone ? "Reopen" : "Mark done"} aria-label={isDone ? "Reopen T" + t.num : "Mark T" + t.num + " done"}
          onClick={() => write.mutate({ tool: "task", action: isDone ? "reopen" : "close", task: "T" + t.num })}>
          <Icon name={isDone ? "RotateCcw" : "Check"} className="size-3" /><span className="ini-hide-narrow">{isDone ? "Reopen" : "Done"}</span>
        </Btn>
      </div>
      {t.progress && <p className="break-words px-3 pb-2 pl-[3.25rem] text-xs text-muted-foreground"><InlineText text={t.progress} /></p>}
      <InlineError error={write.error} />
      {open && (
        <form className="grid gap-2 border-t border-border/60 bg-muted/20 px-3 py-2.5" onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          write.mutate({ tool: "task", action: "update", task: "T" + t.num, title: f.get("title"), text: f.get("summary") }, { onSuccess: () => setOpen(false) });
        }}>
          <input name="title" defaultValue={t.title} required className={INPUT_CLASS} />
          <textarea name="summary" defaultValue={t.summary} rows={2} placeholder="Task notes…" className={INPUT_CLASS} />
          <div className="flex justify-end gap-2">
            <Btn variant="ghost" size="xs" onClick={() => setOpen(false)}>Cancel</Btn>
            <Btn type="submit" variant="primary" size="xs" disabled={write.isPending}>Save task</Btn>
          </div>
        </form>
      )}
    </div>
  );
}

function Heading({ icon, tone, children }: { icon: string; tone: Tone; children: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
      <Icon name={icon} className={cx("size-3.5", ink(tone))} />{children}
    </span>
  );
}

export function OverviewTab({ data }: { data: FullOverview }) {
  const id = data.project.id, write = useCommand(id), host = useSidebarThreads();
  const [showAnswered, setShowAnswered] = useState(false), [showAllUpdates, setShowAllUpdates] = useState(false);
  const [expandedUpdate, setExpandedUpdate] = useState<number | null>(null), [updatesOpen, setUpdatesOpen] = useState(true);
  const [tasksOpen, setTasksOpen] = useState(true);
  const [addingTask, setAddingTask] = useState(false), [title, setTitle] = useState("");
  const threads = useMemo(() => new Map(host.threads.map((t) => [t.id, t])), [host.threads]);

  const buckets = useMemo(() => {
    const needs: Array<{ w: FullOverview["workers"]["current"][number]; group: WorkerGroup }> = [];
    const working: typeof needs = [], rest: typeof needs = [];
    for (const w of data.workers.current) {
      const t = w.threadId ? threads.get(w.threadId) : undefined;
      const g: WorkerGroup = t?.hasPendingInteraction ? "needs" : t?.indicator === "runtime" ? "working"
        : ((t?.indicator === "unread-error" ? data.workerGroups[w.ref]?.errored : t ? data.workerGroups[w.ref]?.quiet : data.workerGroups[w.ref]?.group) ?? "idle");
      (g === "needs" ? needs : g === "working" ? working : rest).push({ w, group: g });
    }
    return [
      { key: "needs", label: "Needs attention", tone: "attention" as Tone, items: needs },
      { key: "working", label: "Working", tone: "info" as Tone, items: working },
      { key: "rest", label: "Waiting / Idle", tone: "neutral" as Tone, items: rest },
    ].filter((b) => b.items.length > 0);
  }, [threads, data]);

  const answered = data.answeredQuestions ?? [];
  const visibleUpdates = showAllUpdates ? data.updates : data.updates.slice(0, 3);
  const [view, setView] = useState<typeof views[number]>("Open"), [search, setSearch] = useState("");
  const groups = {
    Open: data.tasks.filter(t => openOrder.includes(t.status)).sort((a,b) => openOrder.indexOf(a.status) - openOrder.indexOf(b.status) || b.num - a.num),
    Blocked: data.tasks.filter(t => t.status === "blocked"), Done: data.tasks.filter(t => closed(t.status)), All: data.tasks,
  };
  const searchable = groups[view].length > 8;
  const visible = groups[view].filter(t => !searchable || (`T${t.num} ${t.title} ${t.progress ?? ""}`).toLowerCase().includes(search.trim().toLowerCase()));

  return (
    <div className="grid gap-5">
      <section aria-label="Needs you inbox" className="grid gap-2.5">
        {data.questions.length > 0 ? (
          <>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3><Heading icon="BellDot" tone="attention">Needs you</Heading></h3>
                <Pill tone="attention" dot>{data.questions.length}</Pill>
              </div>
              {answered.length > 0 && (
                <button type="button" onClick={() => setShowAnswered((v) => !v)} className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                  {showAnswered ? "Hide answered" : `Recent decisions (${answered.length})`}
                </button>
              )}
            </div>
            <div className="grid gap-2.5">{data.questions.map((q) => <QuestionCard key={q.num} id={id} q={q} />)}</div>
          </>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/20 px-3.5 py-2.5">
            <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <Icon name="CircleCheck" className="size-4 text-[var(--success)]" />
              <span>Inbox clear — no open decisions waiting on you.</span>
            </span>
            {answered.length > 0 && (
              <button type="button" onClick={() => setShowAnswered((v) => !v)}
                className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground">
                <span>{showAnswered ? "Hide recent decisions" : `Recent decisions (${answered.length})`}</span>
                <Icon name="ChevronDown" className={cx("size-3.5 transition-transform", showAnswered && "rotate-180")} />
              </button>
            )}
          </div>
        )}
        {showAnswered && answered.length > 0 && (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {answered.map((q) => {
              const b = parseDecision(q.body);
              return (
                <div key={q.num} className="grid gap-1 px-3.5 py-2.5 text-xs">
                  <div className="flex items-center gap-2"><Ref id={"D" + q.num} /><span className="font-medium text-foreground">{b.question ?? q.title}</span></div>
                  {(b.answer?.choice || b.answer?.note) && (
                    <p className="pl-1 text-muted-foreground">
                      <span className="font-medium text-foreground/85">{b.answer.choice || "Answered"}</span>
                      {b.answer.note && b.answer.note !== b.answer.choice ? ` — ${b.answer.note}` : ""}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section aria-label="Workers" className="grid gap-2.5">
        {buckets.length === 0 ? (
          <div className="flex items-baseline gap-2.5 rounded-lg border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
            <span className="shrink-0"><Heading icon="Bot" tone="violet">Workers</Heading></span>
            <span className="min-w-0">None active. Delegated workers show up here with live status.</span>
          </div>
        ) : (<>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h3><Heading icon="Bot" tone="violet">Workers</Heading></h3>
              <Pill tone="violet">{data.workers.current.length}</Pill>
            </div>
            <Btn variant="ghost" size="xs" disabled={write.isPending} onClick={() => write.mutate({ action: "retire-idle" })}>
              <Icon name="Clean" fallback="Archive" className="size-3.5" /><span>Retire idle</span>
            </Btn>
          </div>
          <div className="grid gap-3">
            {buckets.map((bucket) => (
              <div key={bucket.key} className="overflow-hidden rounded-xl border border-border bg-card">
                <div className="flex items-center justify-between border-b border-border/70 bg-muted/25 px-3 py-1.5">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{bucket.label}</span>
                  <Pill tone={bucket.tone}>{bucket.items.length}</Pill>
                </div>
                <div className="divide-y divide-border/70">
                  {bucket.items.map(({ w, group }) => <WorkerRow key={w.ref} w={w} id={id} group={group} />)}
                </div>
              </div>
            ))}
          </div>
        </>)}
      </section>

      {data.updates.length > 0 && (
        <section aria-label="Recent updates" className="grid gap-2">
          <button type="button" aria-expanded={updatesOpen} onClick={() => setUpdatesOpen((v) => !v)} className="flex cursor-pointer items-center justify-between gap-2 text-left">
            <span className="flex items-center gap-2">
              <Heading icon="Clock" tone="cyan">Recent updates</Heading>
              <Pill tone="cyan">{data.updates.length}</Pill>
            </span>
            <Icon name="ChevronDown" className={cx("size-3.5 text-muted-foreground transition-transform", updatesOpen && "rotate-180")} />
          </button>
          {updatesOpen && (
            <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-card">
              {visibleUpdates.map((u) => {
                const expanded = expandedUpdate === u.num, hasBody = Boolean(u.body?.trim() && u.body.trim() !== u.summary.trim());
                return (
                  <div key={u.num} className="px-3.5 py-2.5">
                    <button type="button" disabled={!hasBody} onClick={() => setExpandedUpdate(expanded ? null : u.num)}
                      className={cx("flex w-full items-start gap-2 text-left text-xs", hasBody ? "cursor-pointer" : "cursor-default")}>
                      <Ref id={"U" + u.num} className="mt-px" />
                      {u.thread_id?.startsWith("housekeeper:") && <Pill tone="violet">Auto</Pill>}
                      <span className="min-w-0 flex-1 leading-relaxed text-foreground"><InlineText text={u.summary} /></span>
                      {hasBody && <Icon name="ChevronDown" className={cx("mt-0.5 size-3.5 text-muted-foreground transition-transform", expanded && "rotate-180")} />}
                    </button>
                    {expanded && hasBody && <p className="mt-2 whitespace-pre-wrap pl-10 text-xs leading-relaxed text-muted-foreground"><InlineText text={u.body!} /></p>}
                  </div>
                );
              })}
              {data.updates.length > 3 && (
                <button type="button" onClick={() => setShowAllUpdates((v) => !v)}
                  className="w-full cursor-pointer bg-muted/20 py-2 text-center text-xs font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground">
                  {showAllUpdates ? "Show fewer updates" : `Show all ${data.updates.length} updates`}
                </button>
              )}
            </div>
          )}
        </section>
      )}

      <section aria-label="Tasks" className="grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <button type="button" aria-expanded={tasksOpen} onClick={() => setTasksOpen((v) => !v)} className="flex cursor-pointer items-center gap-2 text-left">
            <Icon name="ChevronDown" className={cx("size-3.5 text-muted-foreground transition-transform", !tasksOpen && "-rotate-90")} />
            <Heading icon="ListTodo" tone="info">Tasks</Heading>
          </button>
          <Btn variant="ghost" size="xs" onClick={() => { setTasksOpen(true); setAddingTask((v) => !v); }}>
            <Icon name="Plus" className="size-3.5" /><span>New task</span>
          </Btn>
        </div>
        {tasksOpen && (
          <div className="grid gap-2">
            <div role="group" aria-label="Task filters" className="flex flex-wrap gap-1">
              {views.map(v => <button key={v} type="button" aria-pressed={view === v}
                onClick={() => { setView(v); setSearch(""); }}
                className="cursor-pointer rounded-full px-2 py-1 text-xs text-muted-foreground hover:bg-accent aria-pressed:bg-muted aria-pressed:text-foreground">
                {v} ({groups[v].length})
              </button>)}
            </div>
            {searchable && <input type="search" aria-label="Search tasks" placeholder="Search tasks…" className={INPUT_CLASS}
              value={search} onChange={e => setSearch(e.target.value)} />}
            {addingTask && (
              <form className="flex items-center gap-2 rounded-xl border border-border bg-card p-2.5" onSubmit={(e) => {
                e.preventDefault();
                if (title.trim()) write.mutate({ tool: "task", action: "create", title: title.trim() }, { onSuccess: () => { setTitle(""); setAddingTask(false); } });
              }}>
                <input required autoFocus aria-label="New task title" placeholder="Task title…" value={title}
                  onChange={(e) => setTitle(e.target.value)} className={cx(INPUT_CLASS, "h-8 flex-1 text-xs")} />
                <Btn type="submit" variant="primary" size="sm" disabled={write.isPending || !title.trim()}>Add task</Btn>
                <Btn variant="ghost" size="sm" onClick={() => setAddingTask(false)}>Cancel</Btn>
              </form>
            )}
            {visible.length > 0 ? (
              <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-card">
                {visible.map((t) => <TaskRow key={t.num} id={id} t={t} />)}
              </div>
            ) : !addingTask ? (
              <p className="rounded-xl border border-dashed border-border px-4 py-4 text-center text-xs text-muted-foreground">{data.tasks.length ? "No matching tasks." : "No tasks tracked yet."}</p>
            ) : null}
          </div>
        )}
      </section>
      <InlineError error={write.error} />
    </div>
  );
}
