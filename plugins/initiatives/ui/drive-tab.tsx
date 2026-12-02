import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { queries, queryKeys, useApi } from "./queries";
import { refresh } from "./query";
import { humanSize, type DriveChange, type DriveEntry, UPLOAD_MAX_BYTES } from "../shared/drive";
import { Btn, cx, EmptyState, Icon, ink, InlineError, INPUT_CLASS, Pill, relativeTime, Skeleton, type Tone } from "./kit";

/** File-type glyph and color: folders amber, docs blue, code teal, config violet, the rest muted. */
function EntryIcon({ entry, className = "size-4" }: { entry: DriveEntry; className?: string }) {
  const [name, tone]: [string, Tone] = entry.kind === "dir" ? ["Folder", "attention"]
    : /\.(md|txt|log)$/i.test(entry.path) ? ["FileText", "info"]
    : /\.(ts|tsx|js|jsx|mjs|py|sh|sql|css|html)$/i.test(entry.path) ? ["Code", "teal"]
    : /\.(json|ya?ml|toml)$/i.test(entry.path) ? ["Settings", "violet"] : ["File", "neutral"];
  return <Icon name={name} className={cx(className, ink(tone))} />;
}

function DriveEditor({ id, entry, onBack, onRename, onDelete, busy }: {
  id: string; entry: DriveEntry; onBack: () => void; onRename: (to: string) => void; onDelete: () => void; busy: boolean;
}) {
  const api = useApi(), c = useQueryClient(), file = useQuery({ ...queries.file(api, id, entry.path), enabled: entry.kind === "file" });
  const [edit, setEdit] = useState<{ base: string | null; text: string } | null>(null);
  const [conflict, setConflict] = useState(false), [renaming, setRenaming] = useState(false), [renameTo, setRenameTo] = useState(entry.path);

  const save = useMutation({
    mutationFn: () => api.call("driveSave", { projectId: id, path: entry.path, ...edit! }),
    onSuccess: (r) => {
      if ("saved" in r) {
        c.setQueryData(queryKeys.file(id, entry.path), r.saved);
        setEdit(null); setConflict(false); refresh(c, queryKeys.drive(id));
      } else {
        setConflict(true);
        if (r.conflict) c.setQueryData(queryKeys.file(id, entry.path), r.conflict);
      }
    },
  });

  const downloadHref = "/api/v1/plugins/initiatives/http/drive/raw?" + new URLSearchParams({ projectId: id, path: entry.path, download: "1" });
  return (
    <article className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3 rounded-xl border border-border bg-card p-3.5">
      <header className="flex flex-wrap items-center gap-2 border-b border-border/70 pb-2.5">
        <Btn variant="ghost" size="xs" className="ini-drive-narrow-only" onClick={onBack}>
          <Icon name="ChevronLeft" className="size-3.5" /><span>Files</span>
        </Btn>
        <div className="flex min-w-0 flex-1 basis-56 items-center gap-2">
          <EntryIcon entry={entry} />
          <div className="min-w-0 flex-1">
            <p className="truncate font-mono text-xs font-semibold text-foreground">{entry.path}</p>
            <p className="text-[11px] text-muted-foreground">{entry.kind === "dir" ? "Folder" : `${humanSize(entry.size)} · ${relativeTime(entry.mtimeMs)}`}</p>
          </div>
          {edit && <Pill tone="attention" dot>Unsaved</Pill>}
        </div>
        <div className="flex items-center gap-1">
          {entry.kind === "file" && (
            <a href={downloadHref} download className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground">
              <Icon name="Download" className="size-3.5" /><span>Download</span>
            </a>
          )}
          <Btn variant="ghost" size="xs" onClick={() => { setRenameTo(entry.path); setRenaming((v) => !v); }}>
            <Icon name="Edit" className="size-3.5" /><span>Rename</span>
          </Btn>
          <Btn variant="dangerGhost" size="xs" disabled={busy} onClick={onDelete}>
            <Icon name="Trash2" className="size-3.5" /><span>Delete</span>
          </Btn>
        </div>
      </header>

      {renaming && (
        <form className="flex items-center gap-2 rounded-lg border border-border bg-muted/25 p-2" onSubmit={(e) => {
          e.preventDefault();
          const next = renameTo.trim();
          if (next && next !== entry.path) onRename(next);
          setRenaming(false);
        }}>
          <input aria-label="Rename path" value={renameTo} onChange={(e) => setRenameTo(e.target.value)}
            className={cx(INPUT_CLASS, "h-7 flex-1 font-mono text-xs")} autoFocus />
          <Btn type="submit" variant="primary" size="xs" disabled={busy || !renameTo.trim()}>Move</Btn>
          <Btn variant="ghost" size="xs" onClick={() => setRenaming(false)}>Cancel</Btn>
        </form>
      )}

      {conflict && (
        <div role="alert" className="ini-tint ini-attention grid gap-2 rounded-lg border p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold"><Icon name="AlertTriangle" className="size-3.5" /><span>File changed on disk while you were editing.</span></span>
            <Btn variant="secondary" size="xs" onClick={() => { setConflict(false); setEdit(null); void file.refetch(); }}>Load current version</Btn>
          </div>
          {file.data?.text != null && (
            <pre className="max-h-36 overflow-auto rounded-md border border-border/70 bg-background/80 p-2 font-mono text-[11px] text-foreground">{file.data.text}</pre>
          )}
        </div>
      )}

      {entry.kind === "dir" ? (
        <p className="py-6 text-center text-xs text-muted-foreground">
          Folder on the shared Adventure Drive. Create files inside using a path like <code className="font-mono text-foreground">{entry.path}/notes.md</code>.
        </p>
      ) : file.isPending && !file.data ? (
        <Skeleton className="h-64 rounded-lg" />
      ) : file.data?.text != null ? (
        <div className="grid gap-2.5">
          <textarea aria-label="File contents" rows={14} value={edit?.text ?? file.data.text}
            onChange={(e) => setEdit({ base: edit?.base ?? file.data!.version, text: e.target.value })}
            className={cx(INPUT_CLASS, "min-h-[18rem] resize-y font-mono text-xs leading-relaxed")} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">{edit ? "Modified locally — save to update the shared Drive." : "Up to date with Drive."}</span>
            <div className="flex items-center gap-2">
              {edit && <Btn variant="ghost" size="sm" onClick={() => setEdit(null)}>Discard</Btn>}
              <Btn variant="tint" size="sm" disabled={!edit || conflict || save.isPending} onClick={() => save.mutate()}>
                <Icon name="Check" className="size-3.5" /><span>{save.isPending ? "Saving…" : "Save"}</span>
              </Btn>
            </div>
          </div>
        </div>
      ) : !file.error ? (
        <div className="rounded-lg border border-dashed border-border bg-muted/20 px-4 py-8 text-center text-xs text-muted-foreground">
          Binary or large file ({humanSize(entry.size)}). Use Download above to inspect it locally.
        </div>
      ) : null}
      <InlineError error={file.error ?? save.error} />
    </article>
  );
}

export function DriveTab({ id }: { id: string }) {
  const api = useApi(), c = useQueryClient(), list = useQuery(queries.drive(api, id));
  const [filter, setFilter] = useState(""), [selected, setSelected] = useState(""), [creating, setCreating] = useState<"file" | "dir" | null>(null), [newPath, setNewPath] = useState("");
  const uploadRef = useRef<HTMLInputElement>(null);

  const mutate = useMutation({
    mutationFn: async (change: DriveChange | { kind: "file"; path: string } | File) => {
      if (change instanceof File) {
        if (change.size > UPLOAD_MAX_BYTES) throw Error("Upload exceeds 25 MB");
        const base64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = () => reject(reader.error);
          reader.onload = () => resolve(String(reader.result).split(",")[1]);
          reader.readAsDataURL(change);
        });
        await api.call("driveChange", { projectId: id, change: { kind: "upload", path: change.name, base64, replace: false } });
        setSelected(change.name);
      } else if (change.kind === "file") {
        const result = await api.call("driveSave", { projectId: id, path: change.path, text: "", base: null });
        if ("conflict" in result) throw Error("File already exists");
        setSelected(change.path);
      } else {
        await api.call("driveChange", { projectId: id, change });
        if (change.kind === "move") setSelected(change.to);
        if (change.kind === "delete") setSelected("");
      }
    },
    onSuccess: () => { setNewPath(""); setCreating(null); refresh(c, queryKeys.drive(id)); },
  });

  const entries = list.data?.entries ?? [];
  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? entries.filter((e) => e.path.toLowerCase().includes(q) || (e.title ?? "").toLowerCase().includes(q)) : entries;
  }, [entries, filter]);
  const selectedEntry = entries.find((e) => e.path === selected) ?? null;

  return (
    <div className="grid gap-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[14rem] flex-1">
          <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"><Icon name="Search" className="size-3.5" /></span>
          <input type="search" aria-label="Filter files" placeholder="Filter Drive files…" value={filter}
            onChange={(e) => setFilter(e.target.value)} className={cx(INPUT_CLASS, "h-8 pl-8 text-xs")} />
        </div>
        <div className="flex items-center gap-1.5">
          <Btn variant="secondary" size="sm" onClick={() => setCreating(creating === "file" ? null : "file")}>
            <Icon name="Plus" className="size-3.5" /><span>New file</span>
          </Btn>
          <Btn variant="secondary" size="sm" onClick={() => setCreating(creating === "dir" ? null : "dir")}>
            <Icon name="FolderPlus" className="size-3.5" /><span>New folder</span>
          </Btn>
          <Btn variant="ghost" size="sm" onClick={() => uploadRef.current?.click()}>
            <Icon name="Paperclip" className="size-3.5" /><span>Upload</span>
          </Btn>
        </div>
        <input ref={uploadRef} type="file" aria-label="Upload file" className="hidden" onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) mutate.mutate(f);
          e.target.value = "";
        }} />
      </div>

      {creating && (
        <form className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-2.5" onSubmit={(e) => {
          e.preventDefault();
          const p = newPath.trim();
          if (p) mutate.mutate(creating === "file" ? { kind: "file", path: p } : { kind: "mkdir", path: p });
        }}>
          <input required autoFocus aria-label="File or folder path" placeholder={creating === "file" ? "notes/plan.md" : "research"}
            value={newPath} onChange={(e) => setNewPath(e.target.value)} className={cx(INPUT_CLASS, "h-8 min-w-[12rem] flex-1 font-mono text-xs")} />
          <Btn type="submit" variant="primary" size="sm" disabled={mutate.isPending || !newPath.trim()}>{creating === "file" ? "Create file" : "Create folder"}</Btn>
          <Btn variant="ghost" size="sm" onClick={() => setCreating(null)}>Cancel</Btn>
        </form>
      )}

      <InlineError error={mutate.error ?? list.error} />

      {list.isPending && !list.data ? (
        <div className="grid gap-2"><Skeleton className="h-12 rounded-xl" /><Skeleton className="h-12 rounded-xl" /></div>
      ) : entries.length === 0 ? (
        <EmptyState icon="FolderOpen" title="Adventure Drive is empty"
          description="Shared plans, notes, and scripts live here so every coordinator and worker thread can read them."
          action={<Btn variant="primary" size="sm" onClick={() => setCreating("file")}><Icon name="Plus" className="size-3.5" /><span>Create first file</span></Btn>} />
      ) : (
        <div className="ini-drive-grid">
          <div className={cx("flex flex-col overflow-hidden rounded-xl border border-border bg-card", selectedEntry && "ini-drive-hide-narrow hidden")}>
            <div className="flex items-center justify-between border-b border-border/70 bg-muted/25 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
              <span>{filtered.length} item{filtered.length === 1 ? "" : "s"}</span>
              {list.data?.truncated && <Pill tone="warning">Truncated</Pill>}
            </div>
            <div className="max-h-[30rem] divide-y divide-border/60 overflow-y-auto">
              {filtered.map((e) => (
                <button key={e.path} type="button" onClick={() => setSelected(e.path)}
                  className={cx("flex w-full cursor-pointer items-start gap-2.5 px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected === e.path ? "bg-accent text-foreground" : "hover:bg-accent/50")}>
                  <EntryIcon entry={e} className="mt-0.5 size-4" />
                  <span className="grid min-w-0 flex-1 gap-0.5">
                    <span className="truncate font-mono text-xs font-medium text-foreground">{e.path}{e.kind === "dir" ? "/" : ""}</span>
                    {e.title && <span className="truncate text-[11px] text-muted-foreground">{e.title}</span>}
                    <span className="text-[11px] text-[var(--subtle-foreground,var(--muted-foreground))]">
                      {e.kind === "dir" ? "Folder" : `${humanSize(e.size)} · ${relativeTime(e.mtimeMs)}`}
                    </span>
                  </span>
                </button>
              ))}
              {filtered.length === 0 && <p className="px-3 py-6 text-center text-xs text-muted-foreground">No files match "{filter}".</p>}
            </div>
          </div>

          {selectedEntry ? (
            <DriveEditor key={selectedEntry.path} id={id} entry={selectedEntry} busy={mutate.isPending} onBack={() => setSelected("")}
              onRename={(to) => mutate.mutate({ kind: "move", from: selectedEntry.path, to })}
              onDelete={() => { if (window.confirm(`Delete ${selectedEntry.path}?`)) mutate.mutate({ kind: "delete", path: selectedEntry.path }); }} />
          ) : (
            <div className="ini-drive-hide-narrow hidden flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/15 px-6 py-16 text-center text-xs text-muted-foreground">
              <Icon name="FileText" className="mb-2 size-6 opacity-50" />
              <span>Select a file from the list to view or edit it.</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
