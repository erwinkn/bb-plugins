import { useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { experimental_useSidebarThreads as useSidebarThreads, useBbNavigate, type PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { FullOverview, ProjectTree } from "../shared/contract";
import { queries, useApi } from "./queries";
import { ChildThreads } from "./overview-tab";
import { Btn, cx, Icon, ink, InlineError, ModelChip, MonoTag, Pill, Ref, shortModel, Skeleton, type Tone } from "./kit";

type Node = ProjectTree["projects"][number]["nodes"][number];

/** BB's live view of a thread wins over the ledger's state: needs you, working, failed, unread. */
function liveState(t: PluginSidebarThread | undefined, state: string): { tone: Tone; label: string; pulse?: boolean } {
  if (t?.hasPendingInteraction || t?.indicator === "waiting-for-input") return { tone: "attention", label: "Needs input" };
  if (t && ["runtime", "workflow", "background-agent", "background-command", "plan-mode", "working-draft"].includes(t.indicator)) return { tone: "info", label: "Working", pulse: true };
  if (t?.indicator === "unread-error") return { tone: "danger", label: "Error" };
  if (t?.isUnread || t?.indicator === "unread-success") return { tone: "success", label: "Unread" };
  // The ledger's "active" (or a member, or a coordinator at work) only means the thread is current, not running.
  return { tone: "neutral", label: !state || ["active", "member", "coordinating"].includes(state) ? "Idle" : state[0]!.toUpperCase() + state.slice(1) };
}

function ThreadLine({ id, node, thread, lead, chip }: {
  id: string; node: Node; thread?: PluginSidebarThread; lead: ReactNode; chip?: ReactNode;
}) {
  const nav = useBbNavigate(), [open, setOpen] = useState(false), s = liveState(thread, node.state);
  const title = thread?.displayTitle && thread.displayTitle !== node.label ? `${node.label} · ${thread.displayTitle}` : node.label;
  return (
    <div>
      <div className="flex items-center gap-1 px-2 py-1.5">
        <button type="button" disabled={!node.threadId} onClick={() => node.threadId && nav.toThread(node.threadId)} title={title}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1 py-0.5 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60">
          <span role="img" aria-label={s.label} title={s.label} className={cx("size-2 shrink-0 rounded-full bg-current", ink(s.tone), s.pulse && "animate-pulse")} />
          {lead}
          <span className={cx("min-w-0 flex-1 truncate text-[13px] text-foreground", thread?.isUnread ? "font-semibold" : "font-medium")}>{node.label}</span>
          {chip}
          <span aria-hidden="true" className="ini-hide-narrow"><Pill tone={s.tone}>{s.label}</Pill></span>
        </button>
        {node.threadId && (
          <Btn variant="ghost" size="icon" aria-expanded={open} aria-label={`Child threads of ${node.label}`} onClick={() => setOpen((v) => !v)}>
            <Icon name="ChevronDown" className={cx("size-3.5 transition-transform", open && "rotate-180")} />
          </Btn>
        )}
      </div>
      {open && node.threadId && (
        <div className="px-3 pb-2.5">
          <ChildThreads id={id} thread={node.threadId} empty />
        </div>
      )}
    </div>
  );
}

function Section({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (!count) return null;
  return (
    <section aria-label={title} className="grid grid-cols-1 gap-1.5">
      {title !== "Coordinator" && <h3 className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        {title} <span className="tabular-nums">{count}</span>
      </h3>}
      <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-card">{children}</div>
    </section>
  );
}

/** Every thread the Initiative owns: its coordinator, workers (newest first) and discussions, with live status. */
export function ThreadsTab({ data, coordinator }: { data: FullOverview; coordinator: { model: string; provider: string } }) {
  const id = data.project.id, tree = useQuery(queries.tree(useApi())), host = useSidebarThreads(), nav = useBbNavigate();
  const threads = useMemo(() => new Map(host.threads.map((t) => [t.id, t])), [host.threads]);
  const profiles = useMemo(() => new Map(data.workers.current.map((w) => [w.ref, w.profile])), [data.workers]);
  const project = tree.data?.projects.find((p) => p.id === id), nodes = project?.nodes ?? [];
  const num = (n: Node) => Number(n.worker?.slice(1) ?? 0);
  const workers = nodes.filter((n) => n.role === "work" || n.role === "review").sort((a, b) => num(b) - num(a));
  const lead = nodes.find((n) => n.role === "coordinator");
  // The tree's ad-hoc nodes also hold every child BB ever spawned under a member, archived or not: Discussions lists
  // only the live ones under no member, current or former (the coordinator's and workers' child toggles show the rest).
  const members = new Set([...nodes.flatMap((n) => (n.threadId ? [n.threadId] : [])), ...(project?.formerThreadIds ?? [])]);
  const adhoc = nodes.filter((n) => {
    const t = n.role === "adhoc" && n.threadId ? threads.get(n.threadId) : undefined;
    return t && !(t.parentThreadId && members.has(t.parentThreadId));
  });
  const shown = (lead ? 1 : 0) + workers.length + adhoc.length;
  const line = (n: Node, leading: ReactNode, chip?: ReactNode) => (
    <ThreadLine key={n.threadId ?? n.worker ?? n.label} id={id} node={n} thread={n.threadId ? threads.get(n.threadId) : undefined} lead={leading} chip={chip} />
  );

  return (
    <div className="grid grid-cols-1 gap-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
          {tree.data && <span>{shown} thread{shown === 1 ? "" : "s"}</span>}
          {!!project?.retired && <span>· {project.retired} retired worker{project.retired === 1 ? "" : "s"}</span>}
        </div>
        <Btn variant="secondary" size="xs" disabled={data.project.paused} title={data.project.paused ? "Resume the Initiative to start threads" : undefined} onClick={() => nav.toPluginPanel("initiatives", { subPath: encodeURIComponent(id) + "/compose" })}>
          <Icon name="Plus" className="size-3" /><span>New thread</span>
        </Btn>
      </div>
      <InlineError error={tree.error} />
      {!tree.data ? (
        !tree.error && <div className="grid gap-2"><Skeleton className="h-10 rounded-xl" /><Skeleton className="h-24 rounded-xl" /></div>
      ) : (
        <>
          <Section title="Coordinator" count={lead ? 1 : 0}>
            {lead && line({ ...lead, label: "Coordinator" }, <Icon name="Target" className="size-3.5 text-muted-foreground" />, <>
              <ModelChip provider={coordinator.provider + coordinator.model} className="ini-thread-model">{coordinator.model}</ModelChip>
              <MonoTag>G{data.project.generation}</MonoTag>
            </>)}
          </Section>
          <Section title="Workers" count={workers.length}>
            {workers.map((n) => {
              const profile = n.worker ? profiles.get(n.worker) : null;
              return line(n, <>{n.worker && <Ref id={n.worker} />}{n.role === "review" && <Pill tone="violet">review</Pill>}</>,
                profile ? <ModelChip provider={profile} className="ini-thread-model">{shortModel(profile)}</ModelChip> : undefined);
            })}
          </Section>
          <Section title="Discussions" count={adhoc.length}>
            {adhoc.map((n) => line(n, <Icon name="MessageSquare" className="size-3.5 text-muted-foreground" />))}
          </Section>
          {!shown && <p className="rounded-xl border border-dashed border-border px-4 py-4 text-center text-xs text-muted-foreground">No threads yet.</p>}
        </>
      )}
    </div>
  );
}
