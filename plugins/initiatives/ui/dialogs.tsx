import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { experimental_ProviderModelPicker as Picker, type ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import { DEFAULT_PROFILES, parseProfiles, REASONING_LEVELS, type Profile, type ReasoningLevel } from "../shared/types";
import type { FullOverview } from "../shared/contract";
import { queries, useApi, useCommand } from "./queries";
import { Btn, cx, Field, Icon, InlineError, INPUT_CLASS } from "./kit";

export type DialogKind = "create" | "replace" | "stop" | "archive";
const META: Record<DialogKind, { title: string; icon: string; confirm: string; danger?: boolean }> = {
  create: { title: "Create Initiative", icon: "Target", confirm: "Create Initiative" },
  replace: { title: "Replace Coordinator", icon: "Repeat", confirm: "Replace Coordinator" },
  stop: { title: "Confirm Stop All Work", icon: "AlertTriangle", confirm: "Stop all work", danger: true },
  archive: { title: "Confirm Archive", icon: "Archive", confirm: "Archive", danger: true },
};

export function Dialog({ kind, data, thread, onClose, onCreated }: {
  kind: DialogKind; data?: FullOverview; thread?: string; onClose: () => void; onCreated?: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null), api = useApi(), id = data?.project.id;
  const [text, setText] = useState(""), [name, setName] = useState(""), [members, setMembers] = useState<string[]>([]), [picked, setPicked] = useState<Profile>();
  const inventory = useQuery({ ...queries.inventory(api), enabled: kind === "create" });
  const defaults = useQuery({ ...queries.defaults(api), enabled: kind === "replace" });
  const inherited = data?.project.profiles.coordinator ?? parseProfiles(JSON.parse(defaults.data?.executionProfiles || "{}")).coordinator ?? DEFAULT_PROFILES.coordinator;
  const handlePick = useCallback((v: ExperimentalProviderModelPickerValue) => {
    const reasoningLevel: ReasoningLevel = (REASONING_LEVELS as readonly string[]).includes(v.reasoningLevel)
      ? (v.reasoningLevel as ReasoningLevel)
      : "high";
    setPicked({
      providerId: v.providerId,
      model: v.model,
      reasoningLevel,
      ...(v.serviceTier === "default" || v.serviceTier === "fast" ? { serviceTier: v.serviceTier } : {}),
    });
  }, []);

  const [draft, setDraft] = useState<string>();
  const writer = useMutation({ mutationFn: () => api.call("draft", { projectId: id! }), onSuccess: (r) => setDraft(r.threadId) });
  const result = useQuery({
    queryKey: ["draft", id, draft], enabled: !!draft,
    queryFn: () => api.call("draftResult", { projectId: id!, threadId: draft! }),
    refetchInterval: (q) => (draft && !q.state.data ? 5000 : false),
  });
  useEffect(() => { if (result.data) { setText(result.data); setDraft(undefined); } }, [result.data]);
  // A portaled overlay, not a native <dialog>: showModal() puts the dialog in the Top Layer and makes
  // everything outside it inert, so BB's popovers (the model picker's menu, portaled to <body> at z-50)
  // would render behind the backdrop. The overlay sits at z-40: above our header and menu, below BB's popovers.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null, box = ref.current!;
    if (!box.contains(document.activeElement)) box.focus();
    // An open popover inside the dialog (the picker's menu) handles Escape first and marks it handled.
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); close.current(); } };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); previous?.focus?.(); };
  }, []);

  const write = useCommand(id), meta = META[kind];
  function confirm() {
    const command = kind === "create"
      ? { action: "create", name, objective: text, memberProjectIds: members, coordinator: thread ? { kind: "adopt", threadId: thread } : { kind: "new" } }
      : kind === "replace"
        ? { action: "handover", ...(text.trim() ? { note: text.trim() } : {}), ...(picked ? { profile: picked } : {}) }
      : { action: kind === "stop" ? "stop-work" : "archive" };
    write.mutate(command, {
      onSuccess: (value) => { if (kind === "create") onCreated?.((value as { project: { id: string } }).project.id); onClose(); },
    });
  }

  return createPortal(
    <div className="ini-dialog-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={meta.title} tabIndex={-1} className="ini-dialog">
      <form className="flex max-h-[85vh] flex-col" onSubmit={(e) => { e.preventDefault(); confirm(); }}>
        <header className="flex items-center justify-between gap-3 border-b border-border px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <span className={cx("flex size-7 items-center justify-center rounded-lg border", meta.danger ? "ini-tint ini-danger" : "border-border bg-muted/50 text-foreground")}>
              <Icon name={meta.icon} fallback="Circle" className="size-4" />
            </span>
            <h2 className="text-sm font-semibold text-foreground">{meta.title}</h2>
          </div>
          <Btn variant="ghost" size="icon" aria-label="Close dialog" onClick={onClose}><Icon name="X" className="size-4" /></Btn>
        </header>

        <div className="grid gap-4 overflow-y-auto px-5 py-4">
          {kind === "create" && (
            <>
              <Field label="Name">
                <input autoFocus required placeholder="e.g. Checkout v2 Migration" value={name} onChange={(e) => setName(e.target.value)} className={INPUT_CLASS} />
              </Field>
              <Field label="Objective" hint="Describe the goal and boundaries for the coordinator.">
                <textarea required rows={3} placeholder="What does done look like?" value={text} onChange={(e) => setText(e.target.value)} className={cx(INPUT_CLASS, "min-h-[5rem] resize-y")} />
              </Field>
              <div className="grid gap-2">
                <span className="text-[13px] font-medium text-foreground">Member repositories</span>
                {!inventory.data?.length && <span className="text-xs text-muted-foreground">Loading projects…</span>}
                <div className="flex max-h-44 flex-wrap gap-2 overflow-y-auto rounded-lg border border-border bg-muted/20 p-2.5">
                  {inventory.data?.map((p) => {
                    const checked = members.includes(p.id);
                    return (
                      <label key={p.id} className={cx("inline-flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                        checked ? "border-foreground/40 bg-accent text-foreground" : "border-border bg-card text-muted-foreground hover:text-foreground")}>
                        <input type="checkbox" checked={checked}
                          onChange={(e) => setMembers(e.target.checked ? [...members, p.id] : members.filter((m) => m !== p.id))}
                          className="accent-[var(--primary)]" />
                        <span>{p.name}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          {kind === "replace" && (
            <>
              <div className="grid gap-1.5">
                <span className="text-[13px] font-medium text-foreground">Coordinator model</span>
                <Picker value={picked ?? inherited} onChange={handlePick} />
              </div>
              <div className="grid gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-medium text-foreground">Handover note</span>
                  <Btn variant="secondary" size="xs" disabled={writer.isPending || !!draft} onClick={() => writer.mutate()}>
                    <Icon name={draft ? "Loading" : "AiContentGenerator01"} fallback="Edit" className={cx("size-3.5", draft && "animate-spin")} />
                    <span>{draft ? "Drafting…" : "Draft handover"}</span>
                  </Btn>
                </div>
                <textarea aria-label="Handover" rows={5} placeholder="Optional context for the incoming coordinator generation…"
                  value={text} onChange={(e) => setText(e.target.value)} className={cx(INPUT_CLASS, "min-h-[6.5rem] resize-y font-mono text-xs")} />
              </div>
            </>
          )}

          {kind === "stop" && (
            <div className="ini-tint ini-danger flex items-start gap-2.5 rounded-lg border p-3 text-xs leading-relaxed">
              <Icon name="AlertTriangle" className="mt-0.5 size-4" />
              <p>Stop work for <strong>{data?.workers.current.length}</strong> current worker{data?.workers.current.length === 1 ? "" : "s"} in <strong>{data?.project.name}</strong>? Active turns will be interrupted immediately.</p>
            </div>
          )}

          {kind === "archive" && (
            <p className="text-[13px] leading-relaxed text-muted-foreground">
              Archive <strong className="text-foreground">{data?.project.name}</strong>? Its watches will stop and it will leave active lists, while its existing BB threads remain accessible.
            </p>
          )}
          <InlineError error={write.error ?? writer.error ?? result.error ?? inventory.error} />
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border bg-muted/20 px-5 py-3">
          <Btn variant="ghost" size="md" onClick={onClose}>Cancel</Btn>
          <Btn type="submit" variant={meta.danger ? "danger" : "primary"} size="md" disabled={write.isPending || (kind === "create" && !members.length)}>
            {write.isPending ? "Working…" : meta.confirm}
          </Btn>
        </footer>
      </form>
      </div>
    </div>,
    document.body,
  );
}
