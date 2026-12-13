import {
  experimental_Icon as Icon,
  experimental_usePluginId,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { fileQuery, listQuery, queryKeys, scopesQuery, type Api } from "../lib/queries";
import { refresh } from "../lib/query";
import { ancestors, buildTree, filterEntries } from "../lib/tree";
import type { DriveChange, contract } from "../shared/contract";
import { DRIVE_CHANGED, parseDriveChanged } from "../shared/signal";
import { UPLOAD_MAX_BYTES, humanSize, parentOf, type DriveScope } from "../shared/files";
import { FileView } from "./file-view";
import { Segmented, ToolButton, cn } from "./kit";
import { TreeView } from "./tree-view";

type Prompt =
  | { kind: "file"; value: string }
  | { kind: "folder"; value: string }
  | { kind: "rename"; from: string; value: string };

/** Per drive: the open file, the folder new files go to, and which folders are expanded. */
type View = { selected: string | null; folder: string; expanded: Set<string> };
const emptyView = (): View => ({ selected: null, folder: "", expanded: new Set() });
const opened = (v: View, path: string): View => ({
  ...v,
  selected: path,
  folder: parentOf(path),
  expanded: new Set([...v.expanded, ...ancestors(path)]),
});

export function DriveTab({ threadId }: { threadId: string }) {
  const api: Api = useRpc<typeof contract>();
  const client = useQueryClient();
  const pluginId = experimental_usePluginId();
  const scopes = useQuery(scopesQuery(api, threadId));
  const hasProject = Boolean(scopes.data?.projectId);
  const [chosen, setChosen] = useState<DriveScope>("thread");
  const scope: DriveScope = chosen === "project" && hasProject ? "project" : "thread";
  const lists = {
    thread: useQuery(listQuery(api, threadId, "thread")),
    project: useQuery(listQuery(api, threadId, "project", hasProject)),
  };
  const list = lists[scope];

  const [views, setViews] = useState<Record<DriveScope, View>>({ thread: emptyView(), project: emptyView() });
  const view = views[scope];
  // Every update names its drive: an answer arriving after a scope switch still lands on its own.
  const setView = useCallback(
    (target: DriveScope, update: (view: View) => View) => setViews((all) => ({ ...all, [target]: update(all[target]) })),
    [],
  );
  const [search, setSearch] = useState("");
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);
  /** A file just created, to open in the editor. */
  const [editOnOpen, setEditOnOpen] = useState<{ scope: DriveScope; path: string } | null>(null);
  const [dirty, setDirty] = useState(false);
  // What async work finishing later must see: the drive shown and unsaved edits now, not at its start.
  const live = useRef({ scope: "thread" as DriveScope, dirty: false });
  live.current = { scope, dirty };
  const upload = useRef<HTMLInputElement>(null);

  // Realtime: a drive changed on disk. Only the lists and files of that drive read again.
  useRealtime(DRIVE_CHANGED, (payload: unknown) => {
    const signal = parseDriveChanged(payload);
    if (!signal) return;
    const { scope: changed, scopeId } = signal;
    const known = changed === "thread" ? scopes.data?.rootThreadId : scopes.data?.projectId;
    if (known !== undefined && known !== scopeId) return;
    refresh(client, queryKeys.list(threadId, changed));
    refresh(client, queryKeys.files(threadId, changed));
  });
  // Signals sent while the connection was down were missed: read everything again on reconnect.
  const connection = useRealtimeConnectionState();
  const wasConnected = useRef<boolean | null>(null);
  useEffect(() => {
    if (connection !== "connected") {
      if (wasConnected.current) wasConnected.current = false;
      return;
    }
    if (wasConnected.current === false) {
      refresh(client, queryKeys.list(threadId, "thread"));
      refresh(client, queryKeys.list(threadId, "project"));
      refresh(client, ["file", threadId]);
    }
    wasConnected.current = true;
  }, [connection, client, threadId]);

  const entries = list.data?.entries ?? [];
  const tree = useMemo(() => buildTree(entries), [entries]);
  const filter = useMemo(() => filterEntries(entries, search), [entries, search]);
  const fileCount = (s: DriveScope) => lists[s].data?.entries.filter((e) => e.kind === "file").length;
  const rootPath = (scope === "thread" ? scopes.data?.threadPath : scopes.data?.projectPath) ?? list.data?.rootPath ?? "";

  const rawUrl = useCallback(
    (path: string, download = false) =>
      `/api/v1/plugins/${encodeURIComponent(pluginId)}/http/raw?${new URLSearchParams({
        threadId,
        scope,
        path,
        ...(download ? { download: "1" } : {}),
      })}`,
    [pluginId, threadId, scope],
  );

  /** Whether the open file's unsaved edits may go: none, or the user says so. */
  const leave = () => !dirty || window.confirm("Discard unsaved changes?");
  const open = (path: string) => {
    if (path === view.selected || !leave()) return;
    setPrompt(null);
    setView(scope, (v) => opened(v, path));
  };
  const close = useCallback(() => setView(scope, (v) => ({ ...v, selected: null })), [setView, scope]);
  const toggle = (path: string) =>
    setView(scope, (v) => {
      const expanded = new Set(v.expanded);
      if (expanded.has(path)) expanded.delete(path);
      else expanded.add(path);
      return { ...v, folder: path, expanded };
    });
  const prefetch = (path: string) => void client.prefetchQuery(fileQuery(api, threadId, scope, path));
  const switchScope = (next: DriveScope) => {
    if (next === scope || !leave()) return;
    setChosen(next);
    setPrompt(null);
    setSearch("");
  };

  const changed = (target: DriveScope) => {
    refresh(client, queryKeys.list(threadId, target));
    refresh(client, queryKeys.files(threadId, target));
  };
  const change = useMutation({
    mutationFn: ({ scope, change }: { scope: DriveScope; change: DriveChange }) =>
      api.call("change", { threadId, scope, change }),
    onSuccess: (_, { scope }) => changed(scope),
    onError: (e) => setError((e as Error).message),
  });
  const create = useMutation({
    mutationFn: ({ scope, path }: { scope: DriveScope; path: string }) =>
      api.call("save", { threadId, scope, path, text: "", base: null }),
    onSuccess: (result, { scope, path }) => {
      if ("conflict" in result) return setError(`${path} already exists.`);
      client.setQueryData(queryKeys.file(threadId, scope, path), result.saved);
      changed(scope);
      setEditOnOpen({ scope, path });
      setView(scope, (v) => opened(v, path));
    },
    onError: (e) => setError((e as Error).message),
  });

  const submitPrompt = async (event: FormEvent) => {
    event.preventDefault();
    if (!prompt) return;
    const value = prompt.value.trim().replace(/^\/+|\/+$/gu, "");
    if (!value) return;
    const target = scope;
    setError(null);
    try {
      if (prompt.kind === "file") {
        if (!leave()) return;
        // A name already taken keeps the prompt open to pick another.
        if ("conflict" in (await create.mutateAsync({ scope: target, path: value }))) return;
      } else if (prompt.kind === "folder") {
        await change.mutateAsync({ scope: target, change: { kind: "mkdir", path: value } });
        setView(target, (v) => ({ ...v, folder: value, expanded: new Set([...v.expanded, ...ancestors(value), value]) }));
      } else {
        const { from } = prompt;
        if (value === from) return setPrompt(null);
        // Renaming the open file with unsaved edits would drop them: the editor reopens on the new path.
        if (from === view.selected && !leave()) return;
        await change.mutateAsync({ scope: target, change: { kind: "move", from, to: value } });
        setView(target, (v) => ({
          ...(v.selected === from ? opened(v, value) : v),
          folder: parentOf(value),
          expanded: new Set([...v.expanded, ...ancestors(value)]),
        }));
      }
      setPrompt(null);
    } catch {
      // Shown by the mutation's onError.
    }
  };

  const remove = async (path: string) => {
    if (!window.confirm(`Delete ${path}? This can't be undone.`)) return;
    const target = scope;
    try {
      await change.mutateAsync({ scope: target, change: { kind: "delete", path } });
      setView(target, (v) => ({ ...v, selected: v.selected === path ? null : v.selected }));
    } catch {
      // Shown by the mutation's onError.
    }
  };

  const uploadFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const target = scope;
    const folder = view.folder;
    setError(null);
    let last: string | null = null;
    for (const file of Array.from(files)) {
      if (file.size > UPLOAD_MAX_BYTES) {
        setError(`${file.name} is ${humanSize(file.size)}; an upload is at most ${humanSize(UPLOAD_MAX_BYTES)}.`);
        continue;
      }
      const path = folder ? `${folder}/${file.name}` : file.name;
      const base64 = await toBase64(file);
      const exists = entries.some((e) => e.path === path);
      if (exists && !window.confirm(`${path} already exists. Replace it?`)) continue;
      try {
        await change.mutateAsync({ scope: target, change: { kind: "upload", path, base64, replace: exists } });
        last = path;
      } catch {
        // Shown by the mutation's onError.
      }
    }
    if (upload.current) upload.current.value = "";
    // Opens the last upload only where nothing would be lost: same drive still shown, no unsaved edits.
    const shown = last;
    if (shown && live.current.scope === target && !live.current.dirty) setView(target, (v) => opened(v, shown));
  };

  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(rootPath);
      setCopied(true);
      clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      setError(`Couldn't copy. The folder is ${rootPath}`);
    }
  };

  const count = (s: DriveScope) => {
    const n = fileCount(s);
    return n === undefined ? null : <span className="tabular-nums text-muted-foreground">{n}</span>;
  };

  return (
    <div className="@container flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground" data-testid="drive-tab">
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
        <Segmented
          label="Drive"
          value={scope}
          onChange={switchScope}
          options={[
            { value: "thread", label: <>Thread {count("thread")}</>, title: "Shared by this thread's whole family" },
            {
              value: "project",
              label: <>Project {count("project")}</>,
              disabled: !hasProject,
              title: hasProject ? "Shared by every thread in this project" : "This thread has no project",
            },
          ]}
        />
        <div className="ml-auto flex items-center gap-0.5">
          <ToolButton
            icon={copied ? "Check" : "Copy"}
            label={copied ? "Copied" : `Copy folder path: ${rootPath}`}
            disabled={!rootPath}
            onClick={() => void copyPath()}
          />
          <ToolButton
            icon="Plus"
            label="New file"
            onClick={() => setPrompt({ kind: "file", value: view.folder ? `${view.folder}/` : "" })}
          />
          <ToolButton
            icon="FolderPlus"
            label="New folder"
            onClick={() => setPrompt({ kind: "folder", value: view.folder ? `${view.folder}/` : "" })}
          />
          <ToolButton icon="ArrowUp" label="Upload" onClick={() => upload.current?.click()} />
          <input
            ref={upload}
            type="file"
            multiple
            hidden
            data-testid="upload-input"
            onChange={(event) => void uploadFiles(event.target.files)}
          />
        </div>
      </div>

      {prompt && (
        <form onSubmit={submitPrompt} className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5">
          <span className="shrink-0 text-xs font-medium text-muted-foreground">
            {prompt.kind === "file" ? "New file" : prompt.kind === "folder" ? "New folder" : "Rename to"}
          </span>
          <input
            autoFocus
            aria-label="Path"
            value={prompt.value}
            placeholder={prompt.kind === "folder" ? "designs" : "notes/plan.md"}
            onChange={(event) => setPrompt({ ...prompt, value: event.target.value })}
            onKeyDown={(event) => event.key === "Escape" && setPrompt(null)}
            className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <ToolButton icon="Check" label={prompt.kind === "rename" ? "Rename" : "Create"} showLabel tone="primary" type="submit" />
          <ToolButton icon="CircleX" label="Cancel" onClick={() => setPrompt(null)} />
        </form>
      )}
      {error && (
        <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-border bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
          <span className="min-w-0 flex-1">{error}</span>
          <button type="button" className="font-medium" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside
          data-testid="drive-sidebar"
          className={cn(
            "min-h-0 w-full flex-col border-border @min-[40rem]:flex @min-[40rem]:w-64 @min-[40rem]:shrink-0 @min-[40rem]:border-r",
            view.selected ? "hidden" : "flex",
          )}
        >
          <div className="shrink-0 px-2 pb-1 pt-2">
            <label className="flex h-7 items-center gap-1.5 rounded-md border border-input bg-background px-2 text-xs focus-within:ring-2 focus-within:ring-ring">
              <Icon name="Search" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <input
                type="search"
                aria-label="Filter files"
                placeholder="Filter files"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
              />
            </label>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto pb-2" data-testid="drive-tree">
            {list.isPending && !list.data ? (
              <div className="flex flex-col gap-1.5 px-3 py-2" aria-label="Loading files">
                {[70, 55, 80, 45].map((w) => (
                  <div key={w} className="h-4 animate-pulse rounded bg-muted" style={{ width: `${w}%` }} />
                ))}
              </div>
            ) : list.isError && !list.data ? (
              <div className="px-3 py-2 text-xs text-destructive">
                {(list.error as Error).message}{" "}
                <button type="button" className="font-medium underline" onClick={() => void list.refetch()}>
                  Retry
                </button>
              </div>
            ) : !entries.length ? (
              <div className="px-3 py-3 text-xs leading-relaxed text-muted-foreground">
                Nothing here yet. Agents write to this folder with their file tools; you can also create or upload a file.
              </div>
            ) : filter && !filter.visible.size ? (
              <div className="px-3 py-3 text-xs text-muted-foreground">No file matches “{search}”.</div>
            ) : (
              <TreeView
                nodes={tree}
                selected={view.selected}
                folder={view.folder}
                expanded={view.expanded}
                filter={filter}
                onToggle={toggle}
                onOpen={open}
                onPrefetch={prefetch}
              />
            )}
            {list.data?.truncated && (
              <div className="px-3 py-2 text-[11px] text-muted-foreground">Showing the first {entries.length} entries.</div>
            )}
          </div>
          <div className="shrink-0 truncate border-t border-border px-3 py-1 font-mono text-[10px] text-muted-foreground/80" title={rootPath} dir="rtl">
            {/* Right-to-left so a long path is cut at its start; the marks keep its slashes in place. */}
            {`\u200E${rootPath}\u200E`}
          </div>
        </aside>

        <main
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col @min-[40rem]:flex",
            view.selected ? "flex" : "hidden",
          )}
        >
          {view.selected ? (
            <FileView
              key={`${threadId}:${scope}:${view.selected}`}
              api={api}
              threadId={threadId}
              scope={scope}
              path={view.selected}
              rawUrl={rawUrl}
              editOnOpen={editOnOpen?.scope === scope && editOnOpen.path === view.selected}
              onEditOpened={() => setEditOnOpen(null)}
              onBack={() => leave() && close()}
              onGone={close}
              onRename={() => setPrompt({ kind: "rename", from: view.selected!, value: view.selected! })}
              onDelete={() => void remove(view.selected!)}
              onDirty={setDirty}
            />
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-1 p-6 text-center text-sm text-muted-foreground">
              <Icon name="FolderOpen" className="mb-1 size-6 opacity-50" aria-hidden />
              <span>{entries.length ? "Select a file" : scope === "thread" ? "Thread Drive" : "Project Drive"}</span>
              <span className="max-w-xs text-xs text-muted-foreground/80">
                {scope === "thread"
                  ? "Shared by this thread, its root and every thread spawned under it."
                  : "Shared by every thread in this project: plans, docs, designs, decisions."}
              </span>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/u, ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
