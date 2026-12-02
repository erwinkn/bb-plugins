import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  definePluginApp,
  experimental_NewThreadComposer as Composer,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { DEFAULT_PROFILES, parseProfiles } from "../shared/types";
import { withQueries, useSync, queries, useApi, client, useCommand } from "./queries";
import { OverviewTab } from "./overview-tab";
import { PrsTab } from "./prs-tab";
import { DriveTab } from "./drive-tab";
import { SettingsTab, GlobalSettings } from "./settings-tab";
import { Dialog, type DialogKind } from "./dialogs";
import {
  Btn, cx, EmptyState, hueStep, Icon, ink, InitiativeBadge, InlineError, INPUT_CLASS, MonoTag, Pill, providerTone, Segmented, Skeleton, tint,
  type Tone,
} from "./kit";
import "./panel.css";

const TABS = [
  { id: "Overview", icon: "GridView", tone: "attention" },
  { id: "PRs", icon: "GitPullRequest", tone: "info" },
  { id: "Drive", icon: "FolderOpen", tone: "neutral" },
  { id: "Settings", icon: "Settings", tone: "neutral" },
] as const satisfies ReadonlyArray<{ id: string; icon: string; tone: Tone }>;
type TabId = (typeof TABS)[number]["id"];
const tabRef = { id: "initiative-overview", context: { kind: "thread" }, availability: "action" } as const;

function PanelSkeleton() {
  return (
    <main className="initiatives min-h-full p-4">
      <div className="ini-panel-inner grid gap-4">
        <div className="flex items-center gap-3">
          <Skeleton className="size-8 rounded-lg" />
          <div className="grid flex-1 gap-1.5">
            <Skeleton className="h-4 w-44" />
            <Skeleton className="h-3 w-28" />
          </div>
        </div>
        <div className="grid grid-cols-4 gap-2 border-b border-border pb-2">
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-7" />)}
        </div>
        <Skeleton className="h-28 rounded-xl" />
        <Skeleton className="h-40 rounded-xl" />
      </div>
    </main>
  );
}

export function Panel({ id }: { id: string }) {
  const api = useApi(), overview = useQuery(queries.overview(api, id)), cache = useQueryClient();
  const write = useCommand(id), nav = useBbNavigate(), host = useSidebarThreads();
  const [tab, setTab] = useState<TabId>("Overview"), [menu, setMenu] = useState(false);
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(false); };
    const onPointer = (e: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(false); };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPointer);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("mousedown", onPointer); };
  }, [menu]);

  const prefetch = (t: TabId) => {
    if (t === "PRs") void cache.prefetchQuery(queries.prs(api, id));
    if (t === "Drive") void cache.prefetchQuery(queries.drive(api, id));
    if (t === "Settings") void cache.prefetchQuery(queries.defaults(api));
  };

  const data = overview.data;
  const cachedPrs = cache.getQueryData<Awaited<ReturnType<typeof api.call<"prs">>>>(queries.prs(api, id).queryKey);
  const cachedDrive = cache.getQueryData<Awaited<ReturnType<typeof api.call<"driveList">>>>(queries.drive(api, id).queryKey);
  if (!data) return overview.error ? <main className="initiatives min-h-full p-4"><div className="ini-panel-inner"><InlineError error={overview.error} /></div></main> : <PanelSkeleton />;

  const coordThread = data.project.coordinatorThreadId ? host.threads.find((t) => t.id === data.project.coordinatorThreadId) : undefined;
  const coordLive = coordThread?.indicator === "runtime";
  const cachedDefaults = cache.getQueryData<Awaited<ReturnType<typeof api.call<"defaults">>>>(queries.defaults(api).queryKey);
  const globalProfiles = parseProfiles(JSON.parse(cachedDefaults?.executionProfiles || "{}"));
  const coordProfile = data.project.profiles.coordinator ?? globalProfiles.coordinator ?? DEFAULT_PROFILES.coordinator, coordModel = coordProfile.model;
  const hue = hueStep(data.project.name, data.project.appearance?.color);
  const openDialog = (d: DialogKind) => { setMenu(false); setDialog(d); };
  const tabCounts: Partial<Record<TabId, number>> = {
    Overview: data.questions.length || undefined, PRs: cachedPrs?.rows.length || undefined, Drive: cachedDrive?.entries.length || undefined,
  };

  return (
    <main className="initiatives flex h-full min-h-0 flex-col overflow-hidden">
      <header className="relative z-20 shrink-0 border-b border-border bg-background/95 backdrop-blur-sm">
        <div className="ini-panel-inner px-3 pt-3 sm:px-5">
          <div className="ini-header-bar">
            <div className="ini-header-title">
              <InitiativeBadge name={data.project.name} appearance={data.project.appearance} size="md" />
              <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight text-foreground">{data.project.name}</h2>
            </div>

            <div className="ini-header-meta">
              <Pill tone={data.project.paused ? "neutral" : "success"} dot pulse={!data.project.paused && coordLive}>
                {data.project.paused ? "Paused" : "Active"}
              </Pill>
              {data.questions.length > 0 && (
                <button type="button" onClick={() => setTab("Overview")}
                  className="ini-tint ini-attention inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium transition-opacity hover:opacity-90">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                  <span>Needs you · {data.questions.length}</span>
                </button>
              )}
              <button type="button"
                title={data.project.coordinatorThreadId ? `Open coordinator (${coordModel})` : "No coordinator thread"}
                disabled={!data.project.coordinatorThreadId}
                onClick={() => nav.toThread(data.project.coordinatorThreadId!)}
                className="inline-flex h-6 max-w-[13rem] cursor-pointer items-center gap-1.5 rounded-full border border-border bg-card px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50">
                <span aria-hidden="true" className={cx("size-1.5 shrink-0 rounded-full bg-current", ink(data.project.paused ? "attention" : "success"), coordLive && "animate-pulse", !coordLive && !data.project.paused && "opacity-70")} />
                <span className={cx("truncate font-mono", ink(providerTone(coordProfile.providerId + coordModel)))}>{coordModel}</span>
                <span className="font-mono font-medium text-foreground">G{data.project.generation}</span>
              </button>
            </div>

            <div ref={menuRef} className="ini-header-menu relative">
              <Btn variant="ghost" size="icon" aria-label="Initiative actions" aria-expanded={menu} aria-haspopup="menu" onClick={() => setMenu((v) => !v)}>
                <Icon name="MoreHorizontal" fallback="SlidersHorizontal" className="size-4" />
              </Btn>
              {menu && (
                <div role="menu" className="menu absolute right-0 top-9 z-30 w-52 rounded-xl border border-border bg-card p-1 shadow-lg">
                  <button type="button" role="menuitem" onClick={() => { write.mutate({ action: data.project.paused ? "resume" : "pause" }); setMenu(false); }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-foreground hover:bg-accent">
                    <Icon name={data.project.paused ? "Play" : "Pause"} className="size-3.5 text-muted-foreground" />
                    <span>{data.project.paused ? "Resume Initiative" : "Pause Initiative"}</span>
                  </button>
                  <button type="button" role="menuitem" onClick={() => openDialog("replace")}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-foreground hover:bg-accent">
                    <Icon name="Repeat" fallback="RotateCcw" className="size-3.5 text-muted-foreground" />
                    <span>Replace Coordinator…</span>
                  </button>
                  <div className="my-1 border-t border-border" />
                  <button type="button" role="menuitem" onClick={() => openDialog("stop")}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-foreground hover:bg-accent">
                    <Icon name="Square" fallback="CircleX" className="size-3.5 text-muted-foreground" />
                    <span>Stop all work…</span>
                  </button>
                  <button type="button" role="menuitem" onClick={() => openDialog("archive")}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--destructive-text,var(--destructive))] hover:bg-accent">
                    <Icon name="Archive" className="size-3.5" />
                    <span>Archive Initiative…</span>
                  </button>
                </div>
              )}
            </div>
          </div>

          <nav role="tablist" aria-label="Initiative sections" className="mt-2 flex items-center gap-0.5 overflow-x-auto">
            {TABS.map((t) => {
              const active = tab === t.id, count = tabCounts[t.id];
              return (
                <button key={t.id} type="button" role="tab" aria-selected={active}
                  onMouseEnter={() => { hover.current = setTimeout(() => prefetch(t.id), 120); }}
                  onMouseLeave={() => clearTimeout(hover.current)}
                  onFocus={() => prefetch(t.id)}
                  onClick={() => setTab(t.id)}
                  className={cx(
                    "relative inline-flex shrink-0 cursor-pointer items-center gap-1.5 px-2.5 py-2 text-[13px] font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                  )}>
                  <span data-project-hue={active ? hue : undefined} className="inline-flex"><Icon name={t.icon} className="size-3.5" /></span>
                  <span>{t.id}</span>
                  {count !== undefined && (
                    <span className={cx("rounded-full border px-1.5 text-[10px] font-medium tabular-nums", tint(t.tone))}>{count}</span>
                  )}
                  {active && <span aria-hidden="true" data-project-hue={hue} className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-current" />}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div role="tabpanel" className="ini-panel-inner px-3 py-4 sm:px-5 sm:py-5">
          <InlineError error={write.error ?? overview.error} />
          {tab === "Overview" ? <OverviewTab data={data} /> : tab === "PRs" ? <PrsTab id={id} /> : tab === "Drive" ? <DriveTab id={id} /> : <SettingsTab data={data} dialog={openDialog} />}
        </div>
      </div>
      {dialog && <Dialog kind={dialog} data={data} onClose={() => setDialog(null)} />}
    </main>
  );
}

function ThreadAdoptCard({ thread }: { thread: string }) {
  const [open, setOpen] = useState(false), nav = useBbNavigate();
  return (
    <main className="initiatives flex min-h-full items-center justify-center p-4">
      <div className="w-full max-w-sm">
        <EmptyState icon="Target" title="Not linked to an Initiative"
          description="Promote this thread into an Initiative coordinator so you can track delegated workers, decisions, PRs, and shared Drive docs."
          action={<Btn variant="primary" size="md" onClick={() => setOpen(true)}><Icon name="Plus" className="size-3.5" /><span>Create Initiative</span></Btn>} />
      </div>
      {open && <Dialog kind="create" thread={thread} onClose={() => setOpen(false)} onCreated={(id) => nav.toPluginPanel("initiatives", { subPath: id })} />}
    </main>
  );
}

function ThreadPanel({ threadId }: { threadId: string }) {
  const panel = useQuery(queries.panel(useApi(), threadId));
  if (panel.data?.projectId) return <Panel key={panel.data.projectId} id={panel.data.projectId} />;
  if (panel.data) return <ThreadAdoptCard thread={threadId} />;
  return panel.error ? <main className="initiatives p-4"><InlineError error={panel.error} /></main> : <PanelSkeleton />;
}

function Compose({ id }: { id: string }) {
  const api = useApi(), nav = useBbNavigate(), data = useQuery(queries.overview(api, id));
  const send = useMutation({
    mutationFn: (request: NewThreadRequest) => api.call("compose", { projectId: id, request }),
    onSuccess: (r) => nav.toThread(r.threadId),
  });
  const project = data.data?.project;
  return (
    <main className="initiatives flex h-full min-h-0 flex-col overflow-hidden">
      <header className="shrink-0 border-b border-border bg-background/95 px-4 py-3 sm:px-6">
        <div className="mx-auto flex w-full max-w-3xl items-center gap-3">
          <Btn variant="ghost" size="sm" onClick={() => nav.toPluginPanel("initiatives", { subPath: id })}>
            <Icon name="ChevronLeft" className="size-3.5" /><span>Back</span>
          </Btn>
          <span aria-hidden="true" className="h-4 w-px bg-border" />
          {project ? (
            <div className="flex min-w-0 items-center gap-2">
              <InitiativeBadge name={project.name} appearance={project.appearance} size="sm" />
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-foreground">New thread</p>
                <p className="truncate text-xs text-muted-foreground">{project.name}</p>
              </div>
            </div>
          ) : <Skeleton className="h-6 w-48" />}
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 p-4 sm:p-6">
          <InlineError error={send.error ?? data.error} />
          {project ? (
            <Composer defaultProjectId={project.memberProjectIds[0]} draftKey={"initiative:" + id + ":new-thread"} focusRequest={1}
              onSubmit={async (r) => { await send.mutateAsync(r); }} />
          ) : !data.error ? <Skeleton className="h-48 rounded-xl" /> : null}
        </div>
      </div>
    </main>
  );
}

type HomeFilter = "all" | "needs" | "paused";

function ProjectList() {
  const tree = useQuery(queries.tree(useApi())), nav = useBbNavigate();
  const [search, setSearch] = useState(""), [filter, setFilter] = useState<HomeFilter>("all"), [creating, setCreating] = useState(false);
  const projects = tree.data?.projects ?? [];

  const totals = useMemo(() => {
    let active = 0, working = 0, needs = 0, paused = 0;
    for (const p of projects) {
      if (p.paused) paused++; else active++;
      working += p.inFlight;
      needs += p.needsYou ?? p.opinions;
    }
    return { active, working, needs, paused };
  }, [projects]);

  const attentionList = useMemo(() => projects.filter((p) => (p.needsYou ?? p.opinions) > 0), [projects]);
  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projects.filter((p) => {
      if (filter === "needs" && (p.needsYou ?? p.opinions) === 0) return false;
      if (filter === "paused" && !p.paused) return false;
      return !q || p.name.toLowerCase().includes(q) || p.objective.toLowerCase().includes(q);
    });
  }, [projects, filter, search]);

  return (
    <main className="initiatives h-full min-h-0 overflow-y-auto overscroll-contain">
      <div className="mx-auto grid w-full max-w-5xl gap-6 px-4 py-6 sm:px-6 sm:py-8">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">Initiatives</h1>
            <p className="mt-1 text-[13px] text-muted-foreground">
              Durable multi-repository efforts with a coordinator, delegated workers, decisions, and shared docs.
            </p>
            {!tree.isPending && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Pill tone="success" dot>{totals.active} Active</Pill>
                <Pill tone={totals.working > 0 ? "info" : "neutral"} dot pulse={totals.working > 0}>{totals.working} Working</Pill>
                <Pill tone={totals.needs > 0 ? "attention" : "neutral"} dot={totals.needs > 0}>{totals.needs} Needs you</Pill>
              </div>
            )}
          </div>
          <Btn variant="primary" size="md" onClick={() => setCreating(true)}>
            <Icon name="Plus" className="size-4" /><span>New Initiative</span>
          </Btn>
        </header>

        <InlineError error={tree.error} />

        {attentionList.length > 0 && (
          <section aria-label="Initiatives needing attention" className="ini-tint ini-attention flex flex-wrap items-center gap-2 rounded-xl border px-3.5 py-2.5">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
              <Icon name="BellDot" fallback="AlertCircle" className="size-3.5" /><span>Needs your input:</span>
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {attentionList.map((p) => (
                <button key={p.id} type="button" onClick={() => nav.toPluginPanel("initiatives", { subPath: p.id })}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-current/25 bg-card/85 px-2.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-card">
                  <span>{p.name}</span>
                  <span className="font-mono text-[11px] font-semibold text-[var(--warning-text,var(--attention))]">{p.needsYou ?? p.opinions}</span>
                </button>
              ))}
            </div>
          </section>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="relative min-w-[14rem] max-w-sm flex-1">
            <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"><Icon name="Search" className="size-3.5" /></span>
            <input type="search" aria-label="Search initiatives" placeholder="Search initiatives or objectives…" value={search}
              onChange={(e) => setSearch(e.target.value)} className={cx(INPUT_CLASS, "pl-8")} />
          </div>
          <Segmented ariaLabel="Filter initiatives" value={filter} onChange={setFilter} options={[
            { value: "all", label: "All", count: projects.length },
            { value: "needs", label: "Needs you", count: attentionList.length },
            { value: "paused", label: "Paused", count: totals.paused },
          ]} />
        </div>

        {tree.isPending && !tree.data ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-label="Loading initiatives">
            {[0, 1, 2].map((i) => (
              <div key={i} className="grid gap-3 rounded-xl border border-border bg-card p-4">
                <div className="flex items-center gap-2.5"><Skeleton className="size-8 rounded-lg" /><Skeleton className="h-4 flex-1" /></div>
                <Skeleton className="h-9" /><Skeleton className="h-5 w-2/3" />
                <div className="flex gap-2 pt-2"><Skeleton className="h-7 flex-1" /><Skeleton className="h-7 flex-1" /></div>
              </div>
            ))}
          </div>
        ) : visible.length === 0 ? (
          <EmptyState icon="Target" title={projects.length === 0 ? "No Initiatives yet" : "No matching Initiatives"}
            description={projects.length === 0
              ? "Create your first Initiative to coordinate multi-repository work with a dedicated coordinator and worker threads."
              : "Try adjusting your search query or filter."}
            action={projects.length === 0
              ? <Btn variant="primary" size="md" onClick={() => setCreating(true)}><Icon name="Plus" className="size-4" /><span>New Initiative</span></Btn>
              : <Btn variant="secondary" onClick={() => { setSearch(""); setFilter("all"); }}>Clear filters</Btn>} />
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {visible.map((p) => {
              const needs = p.needsYou ?? p.opinions;
              return (
                <article key={p.id} className={cx("group relative flex flex-col overflow-hidden rounded-xl border bg-card p-4 transition-colors hover:border-foreground/20", needs > 0 ? "border-[var(--warning)]/40" : "border-border")}>
                  <span aria-hidden="true" data-project-hue={hueStep(p.name, p.appearance?.color)} className="absolute inset-x-0 top-0 h-0.5 bg-current opacity-80" />
                  <div className="flex items-start gap-2.5">
                    <InitiativeBadge name={p.name} appearance={p.appearance} size="md" />
                    <div className="min-w-0 flex-1">
                      <button type="button" onClick={() => nav.toPluginPanel("initiatives", { subPath: p.id })}
                        className="block w-full cursor-pointer truncate text-left text-[15px] font-semibold text-foreground hover:underline">{p.name}</button>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <Pill tone={p.paused ? "neutral" : "success"} dot>{p.paused ? "Paused" : "Active"}</Pill>
                        {p.generation !== undefined && <MonoTag>G{p.generation}</MonoTag>}
                      </div>
                    </div>
                  </div>
                  {p.objective && <p className="mt-3 line-clamp-2 text-xs leading-relaxed text-muted-foreground">{p.objective}</p>}
                  <div className="mt-auto pt-4">
                    <div className="flex flex-wrap items-center gap-1.5 border-t border-border/70 pt-3 text-xs">
                      {needs > 0 && <Pill tone="attention" dot>{needs} need{needs === 1 ? "s" : ""} you</Pill>}
                      <Pill tone={p.inFlight > 0 ? "info" : "neutral"} dot={p.inFlight > 0} pulse={p.inFlight > 0}>{p.inFlight} working</Pill>
                      <Pill tone={p.remaining > 0 ? "indigo" : "neutral"}>{p.remaining} remaining</Pill>
                    </div>
                    <div className="mt-3 flex items-center gap-2">
                      <Btn variant="secondary" size="sm" className="flex-1" disabled={!p.coordinatorThreadId}
                        onClick={() => p.coordinatorThreadId && nav.toThread(p.coordinatorThreadId)}>
                        <Icon name="MessageSquare" className="size-3.5" /><span>Coordinator</span>
                      </Btn>
                      <Btn variant="ghost" size="sm" className="flex-1 border-border/60"
                        onClick={() => nav.toPluginPanel("initiatives", { subPath: p.id })}>
                        <span>Dashboard</span><Icon name="ArrowRight" className="size-3.5" />
                      </Btn>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
        {creating && <Dialog kind="create" onClose={() => setCreating(false)} onCreated={(id) => nav.toPluginPanel("initiatives", { subPath: id })} />}
      </div>
    </main>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "initiatives", path: "initiatives", title: "Initiatives", icon: "Target",
    component: withQueries(({ subPath }: { subPath: string }) => {
      const [id, part] = subPath.split("/").map(decodeURIComponent);
      return id ? (part === "compose" ? <Compose id={id} /> : <Panel key={id} id={id} />) : <ProjectList />;
    }),
    experimental_useBadge: () => {
      const tree = useQuery(queries.tree(useApi()), client());
      useSync();
      const count = tree.data?.projects.reduce((n, p) => n + (p.needsYou ?? p.opinions), 0) ?? 0;
      return count ? { count, label: count + " need your attention", tone: "critical" } : null;
    },
  });
  app.slots.experimental_tab({ ...tabRef, title: "Initiative", icon: "Target", layout: "flush", component: withQueries(ThreadPanel) });
  app.slots.experimental_threadAction({
    id: "initiative-status", title: "Initiative", icon: "Target", group: "initiative", placement: "header",
    item: ({ experimental_panel }) => ({
      label: "Initiative", icon: "Target",
      run: () => { experimental_panel.toggleTab({ tab: tabRef, title: "Initiative" }); },
    }),
  });
  app.slots.settingsSection({ id: "initiatives-defaults", title: "Initiative defaults", component: withQueries(GlobalSettings) });
});
