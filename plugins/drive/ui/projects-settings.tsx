import { useRpc } from "@get-bb/plugin-sdk/app";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { projectsQuery, queryKeys, reposQuery, useDriveSync } from "../lib/queries";
import { refresh } from "../lib/query";
import type { contract } from "../shared/contract";
import { PROJECT_COLORS, PROJECT_ID } from "../shared/project-options";
import type { BbRepo, DriveProject } from "../shared/projects";
import { cn, ToolButton } from "./kit";

const field =
  "w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm font-normal text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring";
const label = "grid min-w-0 gap-1.5 text-xs font-medium";
const slug = (name: string) =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 64)
    .replace(/^-|-$/g, "");

function tint(color?: string) {
  return color?.startsWith("#") ? color : PROJECT_COLORS[color as keyof typeof PROJECT_COLORS];
}

type Editor = { project?: DriveProject };

export function ProjectsSettings() {
  const api = useRpc<typeof contract>();
  const client = useQueryClient();
  const config = useQuery(projectsQuery(api));
  const directory = useQuery(reposQuery(api));
  const [editor, setEditor] = useState<Editor | null>(null);
  const lastTrigger = useRef<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (editor || lastTrigger.current === null) return;
    const id = lastTrigger.current;
    lastTrigger.current = null;
    // The trigger was unmounted while editing. On deletion, return to New project.
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>("[data-edit]");
    const trigger = Array.from(buttons ?? []).find((button) => button.dataset.edit === id);
    (trigger ?? list.current?.querySelector<HTMLButtonElement>("[data-new]"))?.focus();
  }, [editor]);
  const write = useMutation({
    mutationFn: (action: { save: DriveProject } | { remove: string }) =>
      "save" in action ? api.call("saveProject", action.save) : api.call("deleteProject", { id: action.remove }),
    onSuccess: (next) => {
      client.setQueryData(queryKeys.projects, next);
      refresh(client, ["scopes"]);
      setEditor(null);
    },
  });
  useDriveSync();

  if (!config.data || !directory.data) {
    const error = config.error ?? directory.error;
    return error ? (
      <div role="alert" className="text-sm text-destructive-text">
        {error.message}{" "}
        <button
          className="underline"
          onClick={() => {
            void config.refetch();
            void directory.refetch();
          }}
        >
          Retry
        </button>
      </div>
    ) : (
      <div role="status" aria-label="Loading projects" className="h-20 animate-pulse rounded-lg bg-muted" />
    );
  }
  const { projects } = config.data;
  const { repos } = directory.data;
  const names = new Map(repos.map((r) => [r.id, r.name]));
  const edit = (next: Editor | null) => {
    write.reset();
    if (next) lastTrigger.current = next.project?.id ?? "";
    setEditor(next);
  };
  return (
    <div ref={list} className="@container/projects grid min-w-0 gap-3 text-foreground">
      {editor ? (
        <ProjectForm
          initial={editor.project}
          projects={projects}
          repos={repos}
          pending={write.isPending}
          onCancel={() => edit(null)}
          onSave={(save) => write.mutate({ save })}
          onDelete={(remove) => write.mutate({ remove })}
        />
      ) : (
        <>
          {projects.length > 0 && (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {projects.map((p) => (
                <li key={p.id} className="flex items-start gap-2.5 p-3">
                  <span
                    className="mt-1.5 size-2.5 shrink-0 rounded-full bg-muted-foreground ring-1 ring-foreground/10"
                    style={{ backgroundColor: tint(p.color) }}
                    aria-hidden
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="break-all text-sm font-medium">{p.name}</span>
                      <code className="break-all text-xs text-muted-foreground">{p.id}</code>
                    </div>
                    {p.description && (
                      <p className="mt-0.5 break-words text-xs text-muted-foreground">{p.description}</p>
                    )}
                    <div className="mt-2 flex flex-wrap gap-1 text-xs">
                      {p.repoIds.map((id) => (
                        <span key={id} title={id} className="max-w-full truncate rounded bg-muted px-1.5 py-0.5">
                          {names.get(id) ?? id}
                        </span>
                      ))}
                      {!p.repoIds.length && <span className="text-muted-foreground">No repos</span>}
                    </div>
                  </div>
                  <ToolButton
                    icon="Pencil"
                    data-edit={p.id}
                    showLabel
                    label="Edit"
                    aria-label={`Edit ${p.name}`}
                    onClick={() => edit({ project: p })}
                  />
                </li>
              ))}
            </ul>
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{!projects.length && "No projects yet"}</span>
            <ToolButton icon="Plus" data-new="" showLabel tone="primary" label="New project" onClick={() => edit({})} />
          </div>
        </>
      )}
      {write.error && (
        <p role="alert" className="break-words text-xs text-destructive-text">
          {write.error.message}
        </p>
      )}
    </div>
  );
}

function ProjectForm({
  initial,
  projects,
  repos,
  pending,
  onCancel,
  onSave,
  onDelete,
}: {
  initial?: DriveProject;
  projects: DriveProject[];
  repos: BbRepo[];
  pending: boolean;
  onCancel: () => void;
  onSave: (project: DriveProject) => void;
  onDelete: (id: string) => void;
}) {
  const group = useId();
  const [name, setName] = useState(initial?.name ?? "");
  const [customId, setCustomId] = useState(initial?.id);
  const [color, setColor] = useState(initial ? initial.color : "blue");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [repoIds, setRepoIds] = useState(initial?.repoIds ?? []);
  const id = customId ?? slug(name);
  const duplicate = !initial && projects.some((p) => p.id === id);
  const problem = duplicate
    ? "This ID is already in use."
    : !PROJECT_ID.test(id) && (name || customId !== undefined)
      ? "Start with a letter or digit. Use lowercase letters, digits, hyphens and underscores."
      : null;
  const valid = !!name.trim() && !!id && !problem;
  const owners = new Map(projects.flatMap((p) => p.repoIds.map((repo) => [repo, p] as const)));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (pending || !valid) return;
    onSave({
      id,
      name: name.trim(),
      repoIds,
      ...(color && { color }),
      ...(initial?.icon && { icon: initial.icon }),
      ...(description.trim() && { description: description.trim() }),
    });
  };
  const swatches = Object.keys(PROJECT_COLORS);
  if (initial?.color?.startsWith("#")) swatches.push(initial.color);
  return (
    <form
      aria-label={initial ? "Edit project" : "New project"}
      onSubmit={submit}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !pending) onCancel();
      }}
    >
      <fieldset disabled={pending} className="grid min-w-0 gap-4 rounded-lg border border-border p-3">
        <div className="grid gap-3 @min-[26rem]/projects:grid-cols-2">
          <label className={label}>
            Name
            <input
              autoFocus
              required
              maxLength={120}
              className={field}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <div>
            <label className={label}>
              Project ID
              <input
                required
                maxLength={64}
                readOnly={!!initial}
                aria-invalid={!!problem}
                aria-describedby={problem ? group : undefined}
                className={cn(field, "font-mono read-only:bg-muted read-only:text-muted-foreground")}
                value={id}
                onChange={(e) => setCustomId(e.target.value)}
              />
            </label>
            {problem && (
              <p id={group} role="alert" className="mt-1 text-xs text-destructive-text">
                {problem}
              </p>
            )}
          </div>
        </div>
        <fieldset>
          <legend className="text-xs font-medium">Color</legend>
          <div className="mt-2 flex flex-wrap gap-2">
            {swatches.map((value) => (
              <input
                key={value}
                type="radio"
                value={value}
                name={group}
                aria-label={value}
                title={value}
                checked={value === color}
                onChange={() => setColor(value)}
                style={{ backgroundColor: tint(value) }}
                className="size-5 cursor-pointer appearance-none rounded-full border border-foreground/10 checked:ring-2 checked:ring-foreground checked:ring-offset-2 checked:ring-offset-background focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
              />
            ))}
          </div>
        </fieldset>
        <label className={label}>
          Description
          <textarea
            rows={2}
            maxLength={500}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className={cn(field, "resize-y")}
            placeholder="Optional context for agents in this project"
          />
        </label>
        <fieldset className="min-w-0">
          <legend className="mb-1.5 text-xs font-medium">Repositories</legend>
          <div className="max-h-56 overflow-y-auto rounded-md border border-border p-1">
            {!repos.length && <p className="p-2 text-xs text-muted-foreground">No repositories in BB</p>}
            {repos.map((repo) => {
              const owner = owners.get(repo.id);
              const checked = repoIds.includes(repo.id);
              return (
                <label
                  key={repo.id}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-muted focus-within:bg-muted"
                >
                  <input
                    type="checkbox"
                    className="size-3.5 shrink-0 accent-primary"
                    checked={checked}
                    onChange={() => setRepoIds(checked ? repoIds.filter((r) => r !== repo.id) : [...repoIds, repo.id])}
                  />
                  <span className="flex-1 truncate" title={repo.path ?? repo.id}>
                    {repo.name}
                  </span>
                  {owner && owner.id !== initial?.id && (
                    <span className="max-w-1/2 truncate text-muted-foreground" title={owner.name}>
                      {checked ? "Moves from " : ""}
                      {owner.name}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
        </fieldset>
        <div className="flex flex-wrap items-center justify-end gap-1">
          {initial && (
            <ToolButton
              className="mr-auto"
              tone="danger"
              label="Delete project"
              icon="Trash2"
              onClick={() => {
                if (
                  window.confirm(`Delete “${initial.name}” and clear its assignments? Drive files will stay on disk.`)
                )
                  onDelete(initial.id);
              }}
            />
          )}
          <ToolButton label="Cancel" showLabel icon="CircleX" onClick={onCancel} />
          <ToolButton
            type="submit"
            label={initial ? "Save changes" : "Create project"}
            icon="Check"
            tone="primary"
            showLabel
            disabled={!valid}
          />
        </div>
      </fieldset>
    </form>
  );
}
