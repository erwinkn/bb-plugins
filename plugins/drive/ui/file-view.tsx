import { Markdown, experimental_Icon as Icon, experimental_SourceCode as SourceCode } from "@get-bb/plugin-sdk/app";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { fileQuery, queryKeys, type Api } from "../lib/queries";
import { refresh } from "../lib/query";
import type { DriveFile } from "../shared/contract";
import { baseName, humanSize, isMarkdown, parentOf, type DriveScope } from "../shared/files";
import { ToolButton, Segmented, cn, shortDate } from "./kit";

type Draft = { text: string; base: string; original: string };

/** One file, full height: a preview or highlighted view, an editor, or an image. */
export function FileView({
  api,
  threadId,
  scope,
  path,
  rawUrl,
  editOnOpen,
  onEditOpened,
  onBack,
  onRename,
  onDelete,
  onDirty,
  onGone,
}: {
  api: Api;
  threadId: string;
  scope: DriveScope;
  path: string;
  rawUrl: (path: string, download?: boolean) => string;
  editOnOpen: boolean;
  onEditOpened: () => void;
  onBack: () => void;
  onRename: () => void;
  onDelete: () => void;
  onDirty: (dirty: boolean) => void;
  /** The file is gone from disk (deleted or moved by an agent) and nothing unsaved holds it open. */
  onGone: () => void;
}) {
  const client = useQueryClient();
  const file = useQuery(fileQuery(api, threadId, scope, path));
  const data = file.data;
  const [mode, setMode] = useState<"view" | "edit">("view");
  const [draft, setDraft] = useState<Draft | null>(null);
  /** A save refused because the file moved on: the file as it now is, null once it is gone. */
  const [conflict, setConflict] = useState<{ current: DriveFile | null } | null>(null);
  const dirty = draft !== null && draft.text !== draft.original;
  const editor = useRef<HTMLTextAreaElement>(null);

  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);

  const edit = (from: DriveFile) => {
    if (from.text === null) return;
    setDraft((d) => d ?? { text: from.text!, base: from.version, original: from.text! });
    setMode("edit");
  };
  useEffect(() => {
    if (editOnOpen && data) {
      edit(data);
      onEditOpened();
    }
  }, [editOnOpen, data]);
  useEffect(() => {
    if (mode === "edit") editor.current?.focus();
  }, [mode]);
  // An untouched draft follows the file when it changes on disk.
  useEffect(() => {
    if (data?.text != null && draft && !dirty && data.version !== draft.base)
      setDraft({ text: data.text, base: data.version, original: data.text });
  }, [data, draft, dirty]);
  // Gone from disk: the read that follows a change signal says so. Unsaved edits keep it open.
  // A conflict is newer news than a failed read; a read under way may yet find the file again.
  const deleted = conflict
    ? conflict.current === null
    : !file.isFetching && file.isError && /is not in the drive/u.test((file.error as Error).message);
  useEffect(() => {
    if (!deleted || dirty) return;
    // Forget the failed read, so the file opened again after an agent recreates it reads afresh.
    client.removeQueries({ queryKey: queryKeys.file(threadId, scope, path), exact: true });
    onGone();
  }, [deleted, dirty, onGone, client, threadId, scope, path]);

  const save = useMutation({
    mutationFn: (input: { text: string; base: string | null }) =>
      api.call("save", { threadId, scope, path, text: input.text, base: input.base }),
    onSuccess: (result, input) => {
      if ("saved" in result) {
        client.setQueryData(queryKeys.file(threadId, scope, path), result.saved);
        // Keep anything typed while the save was in flight.
        setDraft((d) => (d ? { text: d.text, base: result.saved.version, original: input.text } : d));
        setConflict(null);
        refresh(client, queryKeys.list(threadId, scope));
      } else {
        if (result.conflict) client.setQueryData(queryKeys.file(threadId, scope, path), result.conflict);
        setConflict({ current: result.conflict });
      }
    },
  });
  const doSave = (base = draft?.base ?? null) => {
    if (draft && !save.isPending) save.mutate({ text: draft.text, base });
  };
  const stale = dirty && data !== undefined && data.version !== draft.base;
  const loadCurrent = () => {
    const current = conflict?.current ?? data;
    if (!current) return;
    client.setQueryData(queryKeys.file(threadId, scope, path), current);
    setDraft(current.text !== null ? { text: current.text, base: current.version, original: current.text } : null);
    if (current.text === null) setMode("view");
    setConflict(null);
    save.reset();
  };
  const discard = () => {
    setDraft(null);
    setConflict(null);
    setMode("view");
    save.reset();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (dirty) doSave();
    }
  };

  const markdown = isMarkdown(path);
  const editable = data?.kind === "text" && data.text !== null;
  const shown = draft?.text ?? data?.text ?? "";
  const folder = parentOf(path);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden" onKeyDown={onKeyDown} data-testid="file-view">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border px-2 py-1.5">
        <ToolButton icon="ArrowLeft" label="Back to files" onClick={onBack} className="@min-[40rem]:hidden" />
        <div className="min-w-0 flex-1 pl-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-medium" title={path}>
              {baseName(path)}
            </span>
            {dirty && (
              <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-px text-[10px] font-medium text-amber-600 dark:text-amber-400">
                Unsaved
              </span>
            )}
          </div>
          <div className="truncate text-[11px] text-muted-foreground">
            {[folder && `${folder}/`, data && humanSize(data.size), data && shortDate(data.mtimeMs)].filter(Boolean).join(" · ")}
          </div>
        </div>
        {editable && (
          <Segmented
            label="Mode"
            value={mode}
            onChange={(next) => (next === "edit" ? edit(data) : setMode("view"))}
            options={[
              { value: "view", label: markdown ? "Preview" : "View" },
              { value: "edit", label: "Edit" },
            ]}
          />
        )}
        {dirty && (
          <>
            <ToolButton icon="RotateCcw" label="Discard" onClick={discard} />
            <ToolButton
              icon="Check"
              label={save.isPending ? "Saving…" : "Save"}
              showLabel
              tone="primary"
              disabled={save.isPending}
              onClick={() => doSave()}
            />
          </>
        )}
        <ToolButton icon="EditFile" label="Rename or move" onClick={onRename} />
        <a
          href={rawUrl(path, true)}
          download={baseName(path)}
          title="Download"
          aria-label="Download"
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
        >
          <Icon name="Download" className="size-3.5" aria-hidden />
        </a>
        <ToolButton icon="Trash2" label="Delete" tone="danger" onClick={onDelete} />
      </div>

      {dirty && deleted ? (
        <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-amber-500/10 px-3 py-1.5 text-xs">
          <Icon name="AlertTriangle" className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
          <span className="min-w-0 flex-1">File was deleted on disk while you edited it.</span>
          <button type="button" className="font-medium underline-offset-2 hover:underline" onClick={() => doSave(null)}>
            Save mine anew
          </button>
          <button type="button" className="font-medium underline-offset-2 hover:underline" onClick={() => {
              discard();
              onGone();
            }}>
            Discard and close
          </button>
        </div>
      ) : (
        (conflict || stale) && (
          <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-amber-500/10 px-3 py-1.5 text-xs">
            <Icon name="AlertTriangle" className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
            <span className="min-w-0 flex-1">File changed on disk since you started editing.</span>
            <button type="button" className="font-medium underline-offset-2 hover:underline" onClick={loadCurrent}>
              Load current version
            </button>
            <button
              type="button"
              className="font-medium underline-offset-2 hover:underline"
              onClick={() => doSave((conflict?.current ?? data)?.version ?? null)}
            >
              Overwrite with mine
            </button>
          </div>
        )
      )}
      {save.isError && (
        <div role="alert" className="shrink-0 border-b border-border bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
          {(save.error as Error).message}
        </div>
      )}

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {file.isPending ? (
          <Centered>Loading…</Centered>
        ) : file.isError && !data ? (
          <Centered>
            <span className="text-destructive">{(file.error as Error).message}</span>
            <button type="button" className="text-xs font-medium underline" onClick={() => void file.refetch()}>
              Retry
            </button>
          </Centered>
        ) : !data ? null : data.kind === "image" ? (
          <ImageView src={`${rawUrl(path)}&v=${encodeURIComponent(data.version)}`} name={baseName(path)} size={data.size} />
        ) : mode === "edit" && draft ? (
          <textarea
            ref={editor}
            aria-label={`Edit ${baseName(path)}`}
            value={draft.text}
            onChange={(event) => {
              const text = event.target.value;
              setDraft((d) => (d ? { ...d, text } : d));
            }}
            spellCheck={markdown}
            className="block h-full w-full resize-none bg-transparent px-4 py-3 font-mono text-[13px] leading-relaxed text-foreground outline-none"
          />
        ) : data.text === null && !draft ? (
          <Centered>
            <span>
              {data.kind === "text"
                ? `Too large to open here (${humanSize(data.size)}).`
                : "No preview for this kind of file."}
            </span>
            <a className="text-xs font-medium underline" href={rawUrl(path, true)} download={baseName(path)}>
              Download
            </a>
          </Centered>
        ) : markdown ? (
          <div className="h-full overflow-y-auto" data-testid="markdown-preview">
            <div className="mx-auto max-w-3xl px-6 py-5">
              <Markdown content={shown} />
            </div>
          </div>
        ) : (
          <div className="h-full overflow-auto" data-testid="source-view">
            <SourceCode content={shown} path={path} className="min-h-full" />
          </div>
        )}
      </div>
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

/** An image fitted to the pane; a click shows it at full size, scrolling. */
function ImageView({ src, name, size }: { src: string; name: string; size: number }) {
  const [actual, setActual] = useState(false);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  return (
    <div className="flex h-full flex-col" data-testid="image-view">
      <div
        className={cn(
          "min-h-0 flex-1 bg-muted/30 p-4",
          actual ? "overflow-auto" : "flex items-center justify-center overflow-hidden",
        )}
      >
        <img
          src={src}
          alt={name}
          onLoad={(event) => setDims({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
          onClick={() => setActual((a) => !a)}
          className={cn(
            "rounded-sm shadow-sm",
            actual ? "max-w-none cursor-zoom-out" : "max-h-full max-w-full cursor-zoom-in object-contain",
          )}
        />
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-1 text-[11px] text-muted-foreground">
        <span className="tabular-nums">{dims ? `${dims.w} × ${dims.h} · ${humanSize(size)}` : humanSize(size)}</span>
        <button type="button" className="ml-auto inline-flex items-center gap-1 hover:text-foreground" onClick={() => setActual((a) => !a)}>
          <Icon name={actual ? "ZoomOut" : "ZoomIn"} className="size-3.5" aria-hidden />
          {actual ? "Fit" : "Actual size"}
        </button>
      </div>
    </div>
  );
}
