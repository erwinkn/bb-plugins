import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { experimental_useSidebarThreads as useSidebarThreads, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { FullOverview } from "../shared/contract";
import { queries, useApi, useCommand } from "./queries";
function Children({ id, thread }: { id: string; thread: string }) {
  const [offset, setOffset] = useState(0),
    api = useApi(),
    page = useQuery(queries.child(api, id, thread, offset));
  const navigate = useBbNavigate();
  return (
    <section>
      {page.data?.rows.map((t) => (
        <button key={t.id} onClick={() => navigate.toThread(t.id)}>
          {t.title} · {t.status}
        </button>
      ))}
      {page.data?.loading && "Loading children…"}
      {page.error?.message ?? page.data?.error}
      {page.data?.next != null && <button onClick={() => setOffset(page.data!.next!)}>More children</button>}
    </section>
  );
}
function Question({ id, q }: { id: string; q: FullOverview["questions"][number] }) {
  const write = useCommand(id),
    [choice, setChoice] = useState(""),
    [text, setText] = useState("");
  const body = JSON.parse(q.body) as {
    question?: string;
    context?: string;
    options?: { label: string; consequences: string }[];
    recommendation?: string;
  };
  return (
    <article>
      <strong>
        D{q.num} · {body.question ?? q.title}
      </strong>
      <p>{body.context}</p>
      {body.options?.map((o) => (
        <label key={o.label}>
          <input type="radio" name={"d" + q.num} checked={choice === o.label} onChange={() => setChoice(o.label)} />
          {o.label} <small>{o.consequences}</small>
        </label>
      ))}
      {body.recommendation && <p>{body.recommendation}</p>}
      <textarea
        aria-label="Answer note"
        placeholder="Your answer"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <button
        disabled={write.isPending || (!text.trim() && !choice)}
        onClick={() =>
          write.mutate({
            tool: "question",
            answered: "D" + q.num,
            text: text.trim() || choice,
            choice: choice || undefined,
          })
        }
      >
        Answer
      </button>
      <button
        disabled={write.isPending}
        onClick={() =>
          write.mutate({ tool: "question", withdraw: "D" + q.num, reason: text.trim() || "Dismissed in the Inbox" })
        }
      >
        Dismiss
      </button>
      {write.error?.message}
    </article>
  );
}
function Worker({ w, id }: { w: FullOverview["workers"]["current"][number]; id: string }) {
  const [open, setOpen] = useState(false),
    [message, setMessage] = useState(""),
    write = useCommand(id),
    nav = useBbNavigate();
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {w.ref} · {w.label}
        <small>{w.profile}</small>
      </summary>
      {open && (
        <>
          <p>{w.report?.summary}</p>
          {w.report && (
            <details>
              <summary>Handoff</summary>
              <pre>{w.report.report}</pre>
            </details>
          )}
          {w.threadId && (
            <>
              <button onClick={() => nav.toThread(w.threadId!)}>Open thread</button>
              <Children id={id} thread={w.threadId} />
            </>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              write.mutate({ tool: "message", to: w.ref, text: message }, { onSuccess: () => setMessage("") });
            }}
          >
            <input
              required
              aria-label={"Message " + w.ref}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
            />
            <button disabled={write.isPending}>Message</button>
          </form>
          <button onClick={() => write.mutate({ tool: "worker", action: "retire", worker: w.ref })}>Retire</button>
          {write.error?.message}
        </>
      )}
    </details>
  );
}
export function OverviewTab({ data }: { data: FullOverview }) {
  const id = data.project.id,
    write = useCommand(id),
    [title, setTitle] = useState("");
  const host = useSidebarThreads();
  const threads = useMemo(() => new Map(host.threads.map((t) => [t.id, t])), [host.threads]);
  const groups = useMemo(
    () =>
      Object.groupBy(data.workers.current, (w) => {
        const t = w.threadId ? threads.get(w.threadId) : undefined;
        return t?.hasPendingInteraction
          ? "needs"
          : t?.indicator === "runtime"
            ? "working"
            : ((t?.indicator === "unread-error"
                ? data.workerGroups[w.ref]?.errored
                : t
                  ? data.workerGroups[w.ref]?.quiet
                  : data.workerGroups[w.ref]?.group) ?? "idle");
      }),
    [threads, data],
  );
  return (
    <>
      <section>
        {data.questions.length > 0 && <h3>Needs you · {data.questions.length}</h3>}
        {data.questions.map((q) => (
          <Question id={id} q={q} key={q.num} />
        ))}
        <details>
          <summary>Recent updates</summary>
          {data.updates.map((u) => (
            <p key={u.num}>
              <strong>{u.summary}</strong> {u.body}
            </p>
          ))}
        </details>
      </section>
      <section>
        <header>
          <h3>Workers · {data.workers.current.length}</h3>
          <button onClick={() => write.mutate({ action: "retire-idle" })}>Retire idle</button>
        </header>
        {(["needs", "working", "waiting", "done", "stopped", "idle"] as const).map(
          (g) =>
            groups[g] && (
              <section key={g}>
                <h4>{g}</h4>
                {groups[g]!.map((w) => (
                  <Worker w={w} id={id} key={w.ref} />
                ))}
              </section>
            ),
        )}
      </section>
      <details>
        <summary>Tasks · {data.tasks.length}</summary>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            write.mutate({ tool: "task", action: "create", title }, { onSuccess: () => setTitle("") });
          }}
        >
          <input required aria-label="New task title" value={title} onChange={(e) => setTitle(e.target.value)} />
          <button>Add task</button>
        </form>
        {data.tasks.map((t) => (
          <details key={t.num}>
            <summary>
              T{t.num} · {t.title} · {t.status}
            </summary>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                write.mutate({
                  tool: "task",
                  action: "update",
                  task: "T" + t.num,
                  title: f.get("title"),
                  text: f.get("summary"),
                });
              }}
            >
              <input name="title" defaultValue={t.title} required />
              <textarea name="summary" defaultValue={t.summary} />
              <button>Save task</button>
            </form>
            <button
              onClick={() =>
                write.mutate({ tool: "task", action: t.status === "done" ? "reopen" : "close", task: "T" + t.num })
              }
            >
              {t.status === "done" ? "Reopen" : "Mark done"}
            </button>
          </details>
        ))}
      </details>
      {write.error?.message}
    </>
  );
}
