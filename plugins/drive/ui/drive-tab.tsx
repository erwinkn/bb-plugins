import {
  experimental_Icon as Icon,
  experimental_usePluginId,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { fileQuery, listQuery, queryKeys, scopesQuery, useDriveSync, type Api, type Target } from "../lib/queries";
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
  const [chosen, setChosen] = useState<DriveScope>("thread");
  const [dirty, setDirty] = useState(false);
  // Keep the old editor mounted while the user has unsaved text. The server refuses
  // requests pinned to a former drive, even before a change signal reaches the tab.
  const [lastScopes, setLastScopes] = useState(scopes.data);
  const reassigned = lastScopes?.projectId !== scopes.data?.projectId;
  const holdingDraft = reassigned && dirty && chosen === "project";
  const current = holdingDraft ? lastScopes : scopes.data;
  const projectId = current?.projectId;
  const projectName = current?.isCrossRepoProject ? current.projectName : null;
  const hasProject = !!projectId;
  const scope: DriveScope = chosen === "project" && hasProject ? "project" : "thread";
  const targets = useMemo<Record<DriveScope, Target>>(() => ({
    thread: { threadId, scope: "thread" },
    project: { threadId, scope: "project", ...(projectId && { expectedProjectId: projectId }) },
  }), [threadId, projectId]);
  const lists = {
    thread: useQuery(listQuery(api, targets.thread)),
    project: useQuery(listQuery(api, targets.project)),
  };
  const list = lists[scope];

  const [views, setViews] = useState<Record<DriveScope, View>>({ thread: emptyView(), project: emptyView() });
  const view = views[scope];
  // Every update names its drive: an answer arriving after a scope switch still lands on its own.
  const setView = useCallback(
    (target: DriveScope, update: (view: View) => View) => setViews((all) => ({ ...all, [target]: update(all[target]) })),
    [],
  );
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const showTreeInSplit = !view.selected || !treeCollapsed;
  const [search, setSearch] = useState("");
  const [collapsedMatches, setCollapsedMatches] = useState(new Set<string>());
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);
  /** A file just created, to open in the editor. */
  const [editOnOpen, setEditOnOpen] = useState<{ scope: DriveScope; path: string } | null>(null);
  if (lastScopes !== scopes.data && !holdingDraft) {
    setLastScopes(scopes.data);
    if (reassigned) {
      setViews({ ...views, project: emptyView() });
      if (editOnOpen?.scope === "project") setEditOnOpen(null);
      if (chosen === "project") {
        setCopied(null);
        setPrompt(null);
        setError(null);
        setSearch("");
        if (!hasProject) setChosen("thread");
      }
    }
  }
  const draftRevision = useRef(0);
  const onDraftChange = useCallback((dirty: boolean) => {
    draftRevision.current++;
    setDirty(dirty);
  }, []);
  // What async work finishing later must see: the drive shown and unsaved edits now, not at its start.
  const live = useRef({ scope, dirty, targets });
  live.current = { scope, dirty, targets };
  const stillAssigned = (target: Target) => live.current.targets[target.scope].expectedProjectId === target.expectedProjectId;
  const upload = useRef<HTMLInputElement>(null);
  const treePane = useRef<HTMLDivElement>(null);
  const returnToTree = useRef(false);
  useEffect(() => {
    if (!returnToTree.current || view.selected) return;
    returnToTree.current = false;
    treePane.current?.querySelector<HTMLButtonElement>('[role="treeitem"][tabindex="0"]')?.focus();
  }, [view.selected]);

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
  useDriveSync();

  const entries = list.data?.entries ?? [];
  const tree = useMemo(() => buildTree(entries), [entries]);
  const filter = useMemo(() => {
    const matches = filterEntries(entries, search);
    for (const path of collapsedMatches) matches?.open.delete(path);
    return matches;
  }, [entries, search, collapsedMatches]);
  const filterFiles = (value: string) => {
    setSearch(value);
    setCollapsedMatches(new Set());
  };
  const fileCount = (s: DriveScope) => lists[s].data?.entries.filter((e) => e.kind === "file").length;
  const rootPath = (scope === "thread" ? scopes.data?.threadPath : current?.projectPath) ?? list.data?.rootPath ?? "";

  const filePath = rootPath && view.selected ? `${rootPath}/${view.selected}` : "";
  const rawUrl = useCallback(
    (path: string, download = false) =>
      `/api/v1/plugins/${encodeURIComponent(pluginId)}/http/raw?${new URLSearchParams({
        threadId,
        scope,
        path,
        ...(scope === "project" && projectId ? { expectedProjectId: projectId } : {}),
        ...(download ? { download: "1" } : {}),
      })}`,
    [pluginId, threadId, scope, projectId],
  );

  /** Whether the open file's unsaved edits may go: none, or the user says so. */
  const leave = () => !dirty || window.confirm("Discard unsaved changes?");
  const open = (path: string) => {
    if (path === view.selected || !leave()) return;
    setPrompt(null);
    setTreeCollapsed(false);
    setView(scope, (v) => opened(v, path));
  };
  const close = useCallback(() => setView(scope, (v) => ({ ...v, selected: null })), [setView, scope]);
  const toggle = (path: string) => {
    if (filter) {
      const collapsed = new Set(collapsedMatches);
      if (filter.open.has(path)) collapsed.add(path);
      else collapsed.delete(path);
      setCollapsedMatches(collapsed);
    }
    setView(scope, (v) => {
      const expanded = new Set(v.expanded);
      const closing = (filter?.open ?? expanded).has(path);
      if (!filter) {
        if (closing) expanded.delete(path);
        else expanded.add(path);
      }
      return { ...v, folder: closing ? parentOf(path) : path, expanded };
    });
  };
  const prefetch = (path: string) => void client.prefetchQuery(fileQuery(api, targets[scope], path));
  const switchScope = (next: DriveScope) => {
    if (next === scope || !leave()) return;
    setChosen(next);
    setTreeCollapsed(false);
    setPrompt(null);
    filterFiles("");
    setError(null);
    setCopied(null);
  };

  const changed = (target: DriveScope) => {
    refresh(client, queryKeys.list(threadId, target));
    refresh(client, queryKeys.files(threadId, target));
  };
  const change = useMutation({
    mutationFn: ({ target, change }: { target: Target; change: DriveChange }) =>
      api.call("change", { ...target, change }),
    onSuccess: (_, { target }) => changed(target.scope),
    onError: (e) => setError((e as Error).message),
  });
  const create = useMutation({
    mutationFn: ({ target, path }: { target: Target; path: string; revision: number }) =>
      api.call("save", { ...target, path, text: "", base: null }),
    onSuccess: (result, { target, path, revision }) => {
      if (!stillAssigned(target)) return;
      const { scope } = target;
      if ("conflict" in result) return setError(`${path} already exists.`);
      client.setQueryData(queryKeys.file(target, path), result.saved);
      changed(scope);
      // Opening the new file must not discard edits made while its creation was pending.
      if (live.current.scope === scope && live.current.dirty && revision !== draftRevision.current) return;
      setEditOnOpen({ scope, path });
      setView(scope, (v) => opened(v, path));
    },
    onError: (e) => setError((e as Error).message),
  });

  const submitPrompt = async (event: FormEvent) => {
    event.preventDefault();
    if (!prompt || create.isPending || change.isPending) return;
    const value = prompt.value.trim().replace(/^\/+|\/+$/gu, "");
    if (!value) return;
    const target = targets[scope];
    setError(null);
    try {
      if (prompt.kind === "file") {
        if (!leave()) return;
        // A name already taken keeps the prompt open to pick another.
        if ("conflict" in (await create.mutateAsync({ target, path: value, revision: draftRevision.current }))) return;
      } else if (prompt.kind === "folder") {
        await change.mutateAsync({ target, change: { kind: "mkdir", path: value } });
        if (!stillAssigned(target)) return;
        setView(scope, (v) => ({ ...v, folder: value, expanded: new Set([...v.expanded, ...ancestors(value), value]) }));
      } else {
        const { from } = prompt;
        if (value === from) return setPrompt(null);
        // Renaming the open file with unsaved edits would drop them: the editor reopens on the new path.
        if (from === view.selected && !leave()) return;
        await change.mutateAsync({ target, change: { kind: "move", from, to: value } });
        if (!stillAssigned(target)) return;
        setView(scope, (v) => ({
          ...(v.selected === from ? opened(v, value) : v),
          folder: parentOf(value),
          expanded: new Set([...v.expanded, ...ancestors(value)]),
        }));
      }
      setPrompt((current) => current === prompt ? null : current);
    } catch {
      // Shown by the mutation's onError.
    }
  };

  const remove = async (path: string) => {
    if (!window.confirm(`Delete ${path}? This can't be undone.`)) return;
    const target = targets[scope];
    try {
      await change.mutateAsync({ target, change: { kind: "delete", path } });
      if (!stillAssigned(target)) return;
      setView(scope, (v) => ({ ...v, selected: v.selected === path ? null : v.selected }));
    } catch {
      // Shown by the mutation's onError.
    }
  };

  const uploadFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const target = targets[scope];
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
        await change.mutateAsync({ target, change: { kind: "upload", path, base64, replace: exists } });
        last = path;
      } catch {
        // Shown by the mutation's onError.
      }
    }
    if (upload.current) upload.current.value = "";
    // Opens the last upload only where nothing would be lost: same drive still shown, no unsaved edits.
    const shown = last;
    if (shown && stillAssigned(target) && live.current.scope === scope && !live.current.dirty) setView(scope, (v) => opened(v, shown));
  };

  const copyPath = async (path = rootPath) => {
    try {
      await navigator.clipboard.writeText(path);
      if (live.current.scope !== scope) return;
      setCopied(path);
      clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopied(null), 1500);
    } catch {
      setError(`Couldn't copy. The path is ${path}`);
    }
  };

  const count = (s: DriveScope) => {
    const n = fileCount(s);
    return n === undefined ? null : <span className="tabular-nums text-muted-foreground">{n}</span>;
  };

  return (
    <div className="@container/drive flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background text-foreground" data-testid="drive-tab">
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
      {holdingDraft && (
        <div role="alert" className="border-b border-border bg-muted px-3 py-2 text-xs">
          This thread changed projects. Copy your edits before discarding this draft to switch drives.
        </div>
      )}
      {error && (
        <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-border bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button type="button" className="font-medium" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div
        className={cn(
          "grid min-h-0 flex-1 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] overflow-hidden",
          showTreeInSplit && "@min-[28rem]:grid-cols-[11.5rem_minmax(0,1fr)] @min-[40rem]:grid-cols-[14rem_minmax(0,1fr)]",
        )}
      >
        <div className="col-span-full flex flex-wrap items-center gap-1 border-b border-border px-2 py-1.5">
          <Segmented
            label="Drive"
            value={scope}
            onChange={switchScope}
            options={[
              { value: "thread", label: <>Thread {count("thread")}</>, title: "Shared by the root thread and its children" },
              {
                value: "project",
                label: <><span className="max-w-28 truncate">{projectName || "Project"}</span> {count("project")}</>,
                disabled: !hasProject,
                title: projectName
                  ? `Project Drive: ${projectName} — shared by every thread in ${projectName}`
                  : hasProject ? "Shared by every thread in this project" : "This thread has no project",
              },
            ]}
          />
          <div className="ml-auto flex items-center gap-0.5">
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
            <ToolButton
              icon={copied === rootPath ? "Check" : "Copy"}
              label={copied === rootPath ? "Copied" : `Copy folder path: ${rootPath}`}
              disabled={!rootPath}
              onClick={() => void copyPath()}
            />
          </div>
        </div>

        <aside
          data-testid="drive-sidebar"
          className={cn(
            "min-h-0 min-w-0 flex-col border-border @min-[28rem]:bg-muted/25 @min-[28rem]:border-r",
            view.selected ? "hidden" : "flex",
            showTreeInSplit && "@min-[28rem]:flex",
          )}
        >
          <div className="shrink-0 px-2 py-1.5">
            <label className="flex h-7 min-w-0 items-center gap-1.5 rounded-md border border-input bg-background px-2 text-xs focus-within:ring-2 focus-within:ring-ring">
              <Icon name="Search" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <input
                type="search"
                aria-label="Filter files"
                placeholder="Filter files"
                value={search}
                onChange={(event) => filterFiles(event.target.value)}
                className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground"
              />
            </label>
          </div>
          <div ref={treePane} className="min-h-0 flex-1 overflow-y-auto pb-2" data-testid="drive-tree">
            {list.isPending && !list.data ? (
              <div className="flex flex-col gap-1.5 px-3 py-2" aria-label="Loading files">
                {[70, 55, 80, 45].map((w) => (
                  <div key={w} className="h-4 animate-pulse rounded bg-muted" style={{ width: `${w}%` }} />
                ))}
              </div>
            ) : list.isError && !list.data ? (
              <div className="px-3 py-2 break-words text-xs text-destructive">
                {(list.error as Error).message}{" "}
                <button type="button" className="font-medium underline" onClick={() => void list.refetch()}>
                  Retry
                </button>
              </div>
            ) : !entries.length ? (
              <Placeholder compact />
            ) : filter && !filter.visible.size ? (
              <div className="break-words px-3 py-3 text-xs text-muted-foreground">No file matches “{search}”.</div>
            ) : (
              <TreeView
                key={scope}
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
        </aside>

        <main
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col @min-[28rem]:flex",
            view.selected ? "flex" : "hidden",
          )}
        >
          {view.selected ? (
            <FileView
              key={`${threadId}:${scope}:${view.selected}`}
              api={api}
              target={targets[scope]}
              path={view.selected}
              rawUrl={rawUrl}
              copied={copied === filePath}
              onCopyPath={filePath ? () => void copyPath(filePath) : undefined}
              editOnOpen={editOnOpen?.scope === scope && editOnOpen.path === view.selected}
              onEditOpened={() => setEditOnOpen(null)}
              treeCollapsed={treeCollapsed}
              onToggleTree={() => setTreeCollapsed((collapsed) => !collapsed)}
              onBack={() => {
                if (!leave()) return;
                returnToTree.current = true;
                close();
              }}
              onGone={close}
              onRename={() => setPrompt({ kind: "rename", from: view.selected!, value: view.selected! })}
              onDelete={() => void remove(view.selected!)}
              onDraftChange={onDraftChange}
            />
          ) : list.data ? (
            <Placeholder hasFiles={entries.length > 0} />
          ) : null}
        </main>
      </div>
    </div>
  );
}

function Placeholder({ compact, hasFiles }: { compact?: boolean; hasFiles?: boolean }) {
  return (
    <div
      className={cn(
        "flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground",
        compact && "@min-[28rem]:hidden",
      )}
    >
      <Icon name="FolderOpen" className="size-6 opacity-60" aria-hidden />
      <span>{hasFiles ? "Select a file" : "Create or upload a file"}</span>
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
