import { useState, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  definePluginApp,
  useBbNavigate,
  experimental_NewThreadComposer as Composer,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { withQueries, useSync, queries, useApi, client, useCommand } from "./queries";
import { OverviewTab } from "./overview-tab";
import { PrsTab } from "./prs-tab";
import { DriveTab } from "./drive-tab";
import { SettingsTab, GlobalSettings } from "./settings-tab";
import { Dialog, type DialogKind } from "./dialogs";
import "./panel.css";
const tabs = ["Overview", "PRs", "Drive", "Settings"] as const;
const tabRef = { id: "initiative-overview", context: { kind: "thread" }, availability: "action" } as const;
export function Panel({ id }: { id: string }) {
  const api = useApi(),
    overview = useQuery(queries.overview(api, id)),
    cache = useQueryClient(),
    write = useCommand(id),
    nav = useBbNavigate();
  const [tab, setTab] = useState<(typeof tabs)[number]>("Overview"),
    [menu, setMenu] = useState(false),
    [dialog, setDialog] = useState<DialogKind | null>(null);
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function prefetch(t: typeof tab) {
    if (t === "PRs") void cache.prefetchQuery(queries.prs(api, id));
    if (t === "Drive") void cache.prefetchQuery(queries.drive(api, id));
    if (t === "Settings") void cache.prefetchQuery(queries.defaults(api));
  }
  const data = overview.data;
  if (!data) return <p>{overview.error?.message ?? "Loading Initiative…"}</p>;
  function open(d: DialogKind) {
    setMenu(false);
    setDialog(d);
  }
  return (
    <main className="initiatives">
      <header className="title">
        <h2>{data.project.name}</h2>
        {data.questions.length > 0 && (
          <button onClick={() => setTab("Overview")}>Needs you · {data.questions.length}</button>
        )}
        <button
          title="Open coordinator"
          disabled={!data.project.coordinatorThreadId}
          onClick={() => nav.toThread(data.project.coordinatorThreadId!)}
        >
          G{data.project.generation} · {data.project.paused ? "Paused" : "Active"}
        </button>
        <button aria-label="Initiative actions" aria-expanded={menu} onClick={() => setMenu(!menu)}>
          ⋯
        </button>
      </header>
      {menu && (
        <div className="menu">
          <button
            onClick={() => {
              write.mutate({ action: data.project.paused ? "resume" : "pause" });
              setMenu(false);
            }}
          >
            {data.project.paused ? "Resume" : "Pause"}
          </button>
          <button onClick={() => open("replace")}>Replace Coordinator…</button>
          <button onClick={() => open("stop")}>Stop all work…</button>
          <button onClick={() => open("archive")}>Archive Initiative…</button>
        </div>
      )}
      <nav role="tablist">
        {tabs.map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onMouseEnter={() => {
              hover.current = setTimeout(() => prefetch(t), 120);
            }}
            onMouseLeave={() => clearTimeout(hover.current)}
            onFocus={() => prefetch(t)}
            onClick={() => setTab(t)}
          >
            {t}
          </button>
        ))}
      </nav>
      <div role="tabpanel">
        {tab === "Overview" ? (
          <OverviewTab data={data} />
        ) : tab === "PRs" ? (
          <PrsTab id={id} />
        ) : tab === "Drive" ? (
          <DriveTab id={id} />
        ) : (
          <SettingsTab data={data} dialog={open} />
        )}
      </div>
      {dialog && <Dialog kind={dialog} data={data} onClose={() => setDialog(null)} />}
      {(write.error ?? overview.error)?.message}
    </main>
  );
}
function Create({ thread }: { thread?: string }) {
  const [open, setOpen] = useState(false),
    nav = useBbNavigate();
  return (
    <section className="initiatives">
      <button onClick={() => setOpen(true)}>Create Initiative</button>
      {open && (
        <Dialog
          kind="create"
          thread={thread}
          onClose={() => setOpen(false)}
          onCreated={(id) => nav.toPluginPanel("initiatives", { subPath: id })}
        />
      )}
    </section>
  );
}
function ThreadPanel({ threadId }: { threadId: string }) {
  const panel = useQuery(queries.panel(useApi(), threadId));
  return panel.data?.projectId ? (
    <Panel key={panel.data.projectId} id={panel.data.projectId} />
  ) : panel.data ? (
    <Create thread={threadId} />
  ) : (
    <p>{panel.error?.message ?? "Loading Initiative…"}</p>
  );
}
function Compose({ id }: { id: string }) {
  const api = useApi(),
    nav = useBbNavigate(),
    data = useQuery(queries.overview(api, id));
  const send = useMutation({
    mutationFn: (request: NewThreadRequest) => api.call("compose", { projectId: id, request }),
    onSuccess: (r) => nav.toThread(r.threadId),
  });
  return (
    <section className="initiatives">
      <h2>New thread · {data.data?.project.name}</h2>
      {data.data && (
        <Composer
          defaultProjectId={data.data.project.memberProjectIds[0]}
          draftKey={"initiative:" + id + ":new-thread"}
          focusRequest={1}
          onSubmit={async (r) => {
            await send.mutateAsync(r);
          }}
        />
      )}
      {(send.error ?? data.error)?.message}
    </section>
  );
}
function ProjectList() {
  const tree = useQuery(queries.tree(useApi())),
    nav = useBbNavigate();
  return (
    <main className="initiatives">
      <h2>Initiatives</h2>
      {tree.data?.projects.map((p) => (
        <button className="row" key={p.id} onClick={() => nav.toPluginPanel("initiatives", { subPath: p.id })}>
          {p.name} {p.needsYou ? "· " + p.needsYou + " need you" : ""}
        </button>
      ))}
      <Create />
      {tree.error?.message}
    </main>
  );
}
export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "initiatives",
    path: "initiatives",
    title: "Initiatives",
    icon: "Target",
    component: withQueries(({ subPath }: { subPath: string }) => {
      const [id, part] = subPath.split("/").map(decodeURIComponent);
      return id ? part === "compose" ? <Compose id={id} /> : <Panel key={id} id={id} /> : <ProjectList />;
    }),
    experimental_useBadge: () => {
      const tree = useQuery(queries.tree(useApi()), client());
      useSync();
      const count = tree.data?.projects.reduce((n, p) => n + (p.needsYou ?? p.opinions), 0) ?? 0;
      return count ? { count, label: count + " need your attention", tone: "critical" } : null;
    },
  });
  app.slots.experimental_tab({
    ...tabRef,
    title: "Initiative",
    icon: "Target",
    layout: "flush",
    component: withQueries(ThreadPanel),
  });
  app.slots.experimental_threadAction({
    id: "initiative-status",
    title: "Initiative",
    icon: "Target",
    group: "initiative",
    placement: "header",
    item: ({ experimental_panel }) => ({
      label: "Initiative",
      icon: "Target",
      run: () => {
        experimental_panel.toggleTab({ tab: tabRef, title: "Initiative" });
      },
    }),
  });
  app.slots.settingsSection({
    id: "initiatives-defaults",
    title: "Initiative defaults",
    component: withQueries(GlobalSettings),
  });
});
