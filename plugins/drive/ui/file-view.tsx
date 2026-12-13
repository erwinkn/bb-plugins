import { Markdown, experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type KeyboardEvent } from "react";

import { fileQuery, queryKeys, type Api, type Target } from "../lib/queries";
import { refresh } from "../lib/query";
import { baseName, humanSize, isMarkdown, parentOf } from "../shared/files";
import { FileEditor } from "./file-editor";
import { FileName, ToolButton, Segmented, cn, shortDate } from "./kit";

type Draft = { text: string; base: string; original: string };

/** One file, full height: a preview or highlighted view, an editor, or an image. */
export function FileView({
  api,
  target,
  path,
  rawUrl,
  copied,
  onCopyPath,
  editOnOpen,
  onEditOpened,
  treeCollapsed,
  onToggleTree,
  onBack,
  onRename,
  onDelete,
  onDraftChange,
  onGone,
}: {
  api: Api;
  target: Target;
  path: string;
  rawUrl: (path: string, download?: boolean) => string;
  copied: boolean;
  onCopyPath?: () => void;
  editOnOpen: boolean;
  onEditOpened: () => void;
  treeCollapsed: boolean;
  onToggleTree: () => void;
  onBack: () => void;
  onRename: () => void;
  onDelete: () => void;
  onDraftChange: (dirty: boolean) => void;
  /** The file is gone from disk (deleted or moved by an agent) and nothing unsaved holds it open. */
  onGone: () => void;
}) {
  const { threadId, scope } = target;
  const client = useQueryClient();
  const file = useQuery(fileQuery(api, target, path));
  const data = file.data;
  const markdown = isMarkdown(path);
  // Only mount a Markdown editor on the first edit. Keep it through subsequent previews.
  const [mode, setMode] = useState<"preview" | "edit" | null>(editOnOpen ? "edit" : null);
  const editing = !markdown || mode === "edit";
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deletedOnSave, setDeletedOnSave] = useState(false);
  const dirty = draft !== null && draft.text !== draft.original;

  useEffect(() => onDraftChange(dirty), [dirty, draft?.text, onDraftChange]);
  useEffect(() => () => onDraftChange(false), [onDraftChange]);

  useEffect(() => {
    if (editOnOpen && data) {
      setMode("edit");
      onEditOpened();
    }
  }, [editOnOpen, data, onEditOpened]);
  // Gone from disk: the read that follows a change signal says so. Unsaved edits keep it open.
  const deleted =
    deletedOnSave || (!file.isFetching && file.isError && /is not in the drive/u.test((file.error as Error).message));
  useEffect(() => {
    if (!deleted || dirty) return;
    // Forget the failed read, so the file opened again after an agent recreates it reads afresh.
    client.removeQueries({ queryKey: queryKeys.file(target, path), exact: true });
    onGone();
  }, [deleted, dirty, onGone, client, target, path]);

  const save = useMutation({
    mutationFn: (input: { text: string; base: string | null }) =>
      api.call("save", { ...target, path, text: input.text, base: input.base }),
    onSuccess: (result, input) => {
      if ("saved" in result) {
        client.setQueryData(queryKeys.file(target, path), result.saved);
        // Keep anything typed while the save was in flight.
        setDraft((d) => (d ? { text: d.text, base: result.saved.version, original: input.text } : d));
        setDeletedOnSave(false);
        refresh(client, queryKeys.list(threadId, scope));
      } else {
        if (result.conflict) client.setQueryData(queryKeys.file(target, path), result.conflict);
        setDeletedOnSave(result.conflict === null);
      }
    },
  });
  const doSave = (base = draft?.base ?? null) => {
    if (draft && !save.isPending) save.mutate({ text: draft.text, base });
  };
  const stale = dirty && data !== undefined && data.version !== draft.base;
  const revert = () => {
    setDraft(null);
    save.reset();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (dirty) doSave();
    }
  };

  // Follow disk while clean. Keep tracking edits during a save, even an undo to the old original.
  const active = dirty || save.isPending ? draft : null;
  const editable = active !== null || (data?.kind === "text" && data.text !== null);
  const shown = active?.text ?? data?.text ?? "";
  const folder = parentOf(path);
  const title = [path, data && humanSize(data.size), data && shortDate(data.mtimeMs)].filter(Boolean).join(" · ");

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden" onKeyDownCapture={onKeyDown} data-testid="file-view">
      <div className="@container/toolbar shrink-0 border-b border-border">
        <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5 px-2 py-1.5">
          {/* Only focusable when the narrow layout hides the tree. */}
          <ToolButton autoFocus icon="ArrowLeft" label="Back to files" onClick={onBack} className="@min-[28rem]/drive:hidden" />
          <ToolButton
            icon="PanelLeft"
            iconFallback={treeCollapsed ? "ChevronRight" : "ArrowLeft"}
            label={treeCollapsed ? "Show file tree" : "Hide file tree"}
            aria-expanded={!treeCollapsed}
            onClick={onToggleTree}
            className="@max-[28rem]/drive:hidden"
          />
          <div className="flex min-w-0 flex-1 items-center gap-1.5 pl-1 text-[13px]" title={title}>
            {folder && <span className="hidden max-w-[40%] truncate text-muted-foreground @min-[26rem]/toolbar:inline">{folder}/</span>}
            <span className="min-w-0 font-medium">
              <FileName name={baseName(path)} />
            </span>
          </div>
          {editable && (markdown || dirty) && (
            <div className="order-last flex w-full flex-wrap items-center gap-1 @min-[34rem]/toolbar:order-none @min-[34rem]/toolbar:w-auto">
              {markdown && (
                <Segmented
                  label="Mode"
                  value={mode ?? "preview"}
                  onChange={setMode}
                  options={[
                    { value: "preview", label: "Preview" },
                    { value: "edit", label: "Edit" },
                  ]}
                />
              )}
              {dirty && (
                <div className="ml-auto flex items-center gap-1">
                  <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-foreground" role="status">
                    Unsaved
                  </span>
                  <ToolButton icon="RotateCcw" label="Revert" onClick={revert} disabled={save.isPending} />
                  <ToolButton
                    icon="Check"
                    label={save.isPending ? "Saving…" : "Save"}
                    showLabel
                    tone="primary"
                    disabled={save.isPending}
                    onClick={() => doSave()}
                  />
                </div>
              )}
            </div>
          )}
          <ToolButton
            icon={copied ? "Check" : "Copy"}
            label={copied ? "Copied" : "Copy file path"}
            onClick={onCopyPath}
            disabled={!onCopyPath}
          />
          <ToolButton icon="EditFile" label="Rename or move" onClick={onRename} />
          <a
            href={rawUrl(path, true)}
            download={baseName(path)}
            title="Download"
            aria-label="Download"
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Icon name="Download" className="size-3.5" aria-hidden />
          </a>
          <ToolButton icon="Trash2" label="Delete" tone="danger" onClick={onDelete} />
        </div>
      </div>

      {dirty && (deleted || stale) && (
        <div role="alert" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-amber-500/10 px-3 py-2 text-xs">
          <span className="mr-auto inline-flex items-center gap-1.5">
            <Icon name="AlertTriangle" className="size-3.5 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden />
            {deleted ? "File deleted on disk" : "File changed on disk"}
          </span>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            <button
              type="button"
              disabled={save.isPending}
              className="font-medium underline underline-offset-2"
              onClick={revert}
            >
              {deleted ? "Discard and close" : "Load current version"}
            </button>
            <button
              type="button"
              disabled={save.isPending}
              className="font-medium underline underline-offset-2"
              onClick={() => doSave(deleted ? null : data?.version)}
            >
              {deleted ? "Save mine anew" : "Overwrite with mine"}
            </button>
          </div>
        </div>
      )}
      {save.isError && (
        <div role="alert" className="shrink-0 border-b border-border break-words bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
          {(save.error as Error).message}
        </div>
      )}

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {editable && data && (editing || mode !== null) && (
          <FileEditor
            path={path}
            text={shown}
            visible={editing}
            autoFocus={editOnOpen}
            onChange={(text) => setDraft({ text, base: active?.base ?? data.version, original: active?.original ?? shown })}
          />
        )}
        {editing && editable ? null : file.isPending ? (
          <Centered>Loading…</Centered>
        ) : file.isError && !data ? (
          <Centered>
            <span className="break-words text-destructive">{(file.error as Error).message}</span>
            <button type="button" className="text-xs font-medium underline" onClick={() => void file.refetch()}>
              Retry
            </button>
          </Centered>
        ) : !data ? null : !editable && data.kind === "image" ? (
          <ImageView src={`${rawUrl(path)}&v=${encodeURIComponent(data.version)}`} name={baseName(path)} size={data.size} />
        ) : data.text === null && !editable ? (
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
          <div
            className="h-full min-h-0 flex-1 overflow-y-auto"
            data-testid="markdown-preview"
            onDoubleClick={() => setMode("edit")}
          >
            <div className="mx-auto max-w-3xl px-4 py-4 @min-[40rem]:px-6 @min-[40rem]:py-6">
              <Markdown content={shown} className="leading-6 [&_h1]:text-xl [&_h2]:mt-6 [&_h3]:mt-5 [&_p]:mb-3" />
            </div>
          </div>
        ) : null}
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
          style={{
            backgroundImage: "repeating-conic-gradient(color-mix(in srgb, currentColor 6%, transparent) 0 25%, transparent 0 50%)",
            backgroundSize: "16px 16px",
          }}
          src={src}
          alt={name}
          onLoad={(event) => setDims({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
          onClick={() => setActual((a) => !a)}
          className={cn(
            "rounded-sm bg-background shadow-sm ring-1 ring-border",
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
