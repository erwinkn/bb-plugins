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
import type { ProjectTree } from "../shared/contract";
import { withQueries, useSync, queries, useApi, client, useCommand } from "./queries";
import { OverviewTab } from "./overview-tab";
import { PrsTab } from "./prs-tab";
import { DriveTab } from "./drive-tab";
import { ThreadsTab } from "./threads-tab";
import { SettingsTab, GlobalSettings } from "./settings-tab";
import { Dialog, type DialogKind } from "./dialogs";
import {
  Btn, cx, EmptyState, hueStep, Icon, ink, InitiativeBadge, InlineError, INPUT_CLASS, Pill, providerTone, Skeleton, tint,
  type Tone,
} from "./kit";
import "./panel.css";

const TABS = [
  { id: "Overview", icon: "GridView", tone: "attention" },
  { id: "Threads", icon: "Workflow", tone: "violet" },
  { id: "PRs", icon: "GitPullRequest", tone: "info" },
  { id: "Drive", icon: "FolderOpen", tone: "neutral" },
  { id: "Settings", icon: "Settings", tone: "neutral" },
] as const satisfies ReadonlyArray<{ id: string; icon: string; tone: Tone }>;
type TabId = (typeof TABS)[number]["id"];
const tabRef = { id: "initiative-overview", context: { kind: "thread" }, availability: "action" } as const;

function PanelSkeleton() {
  return (
    <div className="initiatives min-h-full p-4">
      <div className="ini-panel-inner grid gap-4">
        <div className="flex items-center gap-3">
          <Skeleton className="size-8 rounded-lg" />
          <div className="grid flex-1 gap-1.5">
            <Skeleton className="h-4 w-44" />
            <Skeleton className="h-3 w-28" />
          </div>
        </div>
        <div className="grid grid-cols-5 gap-2 border-b border-border pb-2">
          {[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-7" />)}
        </div>
        <Skeleton className="h-28 rounded-xl" />
        <Skeleton className="h-40 rounded-xl" />
      </div>
    </div>
  );
}

export function Panel({ id }: { id: string }) {
  const api = useApi(), overview = useQuery(queries.overview(api, id)), cache = useQueryClient();
  const write = useCommand(id), nav = useBbNavigate(), host = useSidebarThreads();
  const [tab, setTab] = useState<TabId>("Overview"), [menu, setMenu] = useState(false);
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => () => clearTimeout(hover.current), []);

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setMenu(false); menuRef.current?.querySelector("button")?.focus(); } };
    const onPointer = (e: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(false); };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPointer);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("mousedown", onPointer); };
  }, [menu]);

  const prefetch = (t: TabId) => {
    if (t === "Threads") void cache.prefetchQuery(queries.tree(api));
    if (t === "PRs") void cache.prefetchQuery(queries.prs(api, id));
    if (t === "Drive") void cache.prefetchQuery(queries.drive(api, id));
    if (t === "Settings") void cache.prefetchQuery(queries.defaults(api));
  };

  const data = overview.data;
  const cachedPrs = cache.getQueryData<Awaited<ReturnType<typeof api.call<"prs">>>>(queries.prs(api, id).queryKey);
  const cachedDrive = cache.getQueryData<Awaited<ReturnType<typeof api.call<"driveList">>>>(queries.drive(api, id).queryKey);
  if (!data) return overview.error ? <div className="initiatives min-h-full p-4"><div className="ini-panel-inner"><InlineError error={overview.error} /></div></div> : <PanelSkeleton />;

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
    <div className="initiatives flex h-full min-h-0 flex-col overflow-hidden">
      <header className="relative z-20 shrink-0 border-b border-border bg-background/95 backdrop-blur-sm">
        <div className="ini-panel-inner px-3 pt-3 sm:px-5">
          <div className="ini-header-bar">
            <div className="ini-header-title">
              <InitiativeBadge name={data.project.name} appearance={data.project.appearance} size="md" />
              <h2 title={data.project.name} className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight text-foreground">{data.project.name}</h2>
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

          <nav role="tablist" aria-label="Initiative sections" className="ini-tabs mt-2 flex items-center gap-0.5 overflow-x-auto"
            onKeyDown={(e) => {
              const tabs = Array.from(e.currentTarget.querySelectorAll("button")), index = tabs.indexOf(e.target as HTMLButtonElement);
              const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: -1 }[e.key];
              if (index < 0 || next === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
              e.preventDefault();
              const position = (next + tabs.length) % tabs.length;
              tabs[position].focus();
              setTab(TABS[position].id);
            }}>
            {TABS.map((t) => {
              const active = tab === t.id, count = tabCounts[t.id];
              return (
                <button key={t.id} type="button" role="tab" aria-selected={active} tabIndex={active ? 0 : -1}
                  onMouseEnter={() => { hover.current = setTimeout(() => prefetch(t.id), 120); }}
                  onMouseLeave={() => clearTimeout(hover.current)}
                  onFocus={() => prefetch(t.id)}
                  onClick={() => setTab(t.id)}
                  className={cx(
                    "relative inline-flex shrink-0 cursor-pointer items-center gap-1.5 px-2.5 py-2 text-[13px] font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                  )}>
                  <span data-project-hue={active ? hue : undefined} className="inline-flex"><Icon name={t.icon} className="size-3.5" /></span>
                  <span>{t.id}</span>
                  {count !== undefined && (
                    <span className={cx("ini-count rounded-full border px-1.5 text-[10px] font-medium tabular-nums", tint(t.tone))}>{count}</span>
                  )}
                  {active && <span aria-hidden="true" data-project-hue={hue} className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-current" />}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      <div key={tab} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div role="tabpanel" className="ini-panel-inner px-3 py-4 sm:px-5 sm:py-5">
          <InlineError error={write.error ?? overview.error} />
          {tab === "Overview" ? <OverviewTab data={data} />
            : tab === "Threads" ? <ThreadsTab data={data} coordinator={{ model: coordModel, provider: coordProfile.providerId }} />
            : tab === "PRs" ? <PrsTab id={id} /> : tab === "Drive" ? <DriveTab id={id} /> : <SettingsTab data={data} dialog={openDialog} />}
        </div>
      </div>
      {dialog && <Dialog kind={dialog} data={data} onClose={() => setDialog(null)} />}
    </div>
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

/** One rail row: badge, name, Active/Paused and working count, what waits on the user. */
function RailRow({ p, selected, picked }: { p: ProjectTree["projects"][number]; selected: boolean; picked: boolean }) {
  const nav = useBbNavigate(), needs = p.needsYou ?? p.opinions, api = useApi(), cache = useQueryClient();
  const dwell = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const prefetch = () => void cache.prefetchQuery(queries.overview(api, p.id));
  useEffect(() => () => clearTimeout(dwell.current), []);
  return (
    <button type="button" data-initiative={p.id} title={p.name} aria-current={picked ? "page" : undefined} onClick={() => nav.toPluginPanel("initiatives", { subPath: p.id })}
      onMouseEnter={() => { clearTimeout(dwell.current); dwell.current = setTimeout(prefetch, 120); }} onMouseLeave={() => clearTimeout(dwell.current)} onFocus={prefetch}
      className={cx("flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
        selected ? "ini-preview bg-accent text-foreground" : "hover:bg-accent/60")}>
      <InitiativeBadge name={p.name} appearance={p.appearance} size="sm" />
      <span className="grid min-w-0 flex-1 grid-cols-1">
        <span className="truncate text-[13px] font-medium text-foreground">{p.name}</span>
        <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span aria-hidden="true" className={cx("size-1.5 shrink-0 rounded-full bg-current", ink(p.paused ? "neutral" : "success"), p.inFlight > 0 && "animate-pulse")} />
          <span className="truncate">{p.paused ? "Paused" : "Active"}{p.inFlight > 0 ? ` · ${p.inFlight} working` : ""}</span>
        </span>
      </span>
      {needs > 0 && <Pill tone="attention" className="px-1.5 tabular-nums">{needs}</Pill>}
    </button>
  );
}

/**
 * Master-detail: the Initiatives rail, then the picked one's Panel. Wide, both show (with no pick,
 * the first Initiative's); narrow, the rail alone until a pick, then the Panel with a Back bar.
 */
function Home({ id }: { id?: string }) {
  const tree = useQuery(queries.tree(useApi())), nav = useBbNavigate();
  const [search, setSearch] = useState(""), [creating, setCreating] = useState(false);
  const projects = useMemo(() => [...(tree.data?.projects ?? [])].sort((a, b) => Number(a.paused) - Number(b.paused)), [tree.data]);
  const split = useRef<HTMLDivElement>(null), previous = useRef(id);
  useEffect(() => {
    const last = previous.current;
    previous.current = id;
    if (id && !last) split.current?.querySelector<HTMLButtonElement>(".ini-back button")?.focus();
    if (!id && last && split.current) {
      const rows = split.current.querySelectorAll<HTMLButtonElement>("[data-initiative]");
      Array.from(rows).find((b) => b.dataset.initiative === last)?.focus();
    }
  }, [id]);
  const q = search.trim().toLowerCase();
  const visible = q ? projects.filter((p) => p.name.toLowerCase().includes(q) || p.objective.toLowerCase().includes(q)) : projects;
  const shown = id ?? projects[0]?.id;
  const create = <Btn variant="primary" size="md" onClick={() => setCreating(true)}><Icon name="Plus" className="size-4" /><span>New Initiative</span></Btn>;

  return (
    <main className="initiatives h-full min-h-0">
      <div ref={split} className="ini-split" data-picked={id ? "" : undefined}>
        <nav aria-label="Initiatives" className="ini-rail">
          <div className="flex items-center justify-between gap-2 px-3 pb-2 pt-3">
            <h1 className="text-sm font-semibold tracking-tight text-foreground">Initiatives</h1>
            <Btn variant="ghost" size="xs" onClick={() => setCreating(true)}><Icon name="Plus" className="size-3.5" /><span>New</span></Btn>
          </div>
          {(projects.length > 6 || search) && (
            <div className="px-2 pb-2">
              <input type="search" aria-label="Search initiatives" placeholder="Search…" value={search}
                onChange={(e) => setSearch(e.target.value)} className={cx(INPUT_CLASS, "h-8 text-xs")} />
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-3">
            <InlineError error={tree.error} />
            {!tree.data && !tree.error
              ? [0, 1, 2].map((i) => <Skeleton key={i} className="m-1 h-9 rounded-lg" />)
              : visible.map((p) => <RailRow key={p.id} p={p} selected={p.id === shown} picked={p.id === id} />)}
            {tree.data && !projects.length && <p className="px-2 py-3 text-xs text-muted-foreground">No Initiatives yet. Use New to start one.</p>}
            {tree.data && q && projects.length > 0 && !visible.length && <p className="px-2 py-3 text-xs text-muted-foreground">No matching Initiatives.</p>}
          </div>
        </nav>
        <section className="ini-detail">
          {id && (
            <div className="ini-back shrink-0 border-b border-border px-2 py-1.5">
              <Btn variant="ghost" size="sm" onClick={() => nav.toPluginPanel("initiatives", { subPath: "" })}>
                <Icon name="ChevronLeft" className="size-3.5" /><span>Initiatives</span>
              </Btn>
            </div>
          )}
          <div className="min-h-0 flex-1">
            {shown ? <Panel key={shown} id={shown} />
              : tree.data ? (
                <div className="flex h-full items-center justify-center p-4">
                  <EmptyState icon="Target" title="No Initiatives yet"
                    action={create} />
                </div>
              ) : !tree.error && <PanelSkeleton />}
          </div>
        </section>
      </div>
      {creating && <Dialog kind="create" onClose={() => setCreating(false)} onCreated={(created) => nav.toPluginPanel("initiatives", { subPath: created })} />}
    </main>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "initiatives", path: "initiatives", title: "Initiatives", icon: "Target",
    component: withQueries(({ subPath }: { subPath: string }) => {
      const [id, part] = subPath.split("/").map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
      return id && part === "compose" ? <Compose id={id} /> : <Home id={id || undefined} />;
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
