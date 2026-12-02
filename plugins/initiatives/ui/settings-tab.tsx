import { useCallback, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { experimental_ProviderModelPicker as Picker, type ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import { DEFAULT_PROFILES, parseProfiles, PROFILE_KEYS, PROFILE_ROLE_LABELS, REASONING_LEVELS, type Profile, type ProfileKey, type ReasoningLevel } from "../shared/types";
import { PROJECT_COLORS, PROJECT_ICONS, type FullOverview } from "../shared/contract";
import { queries, queryKeys, useApi, useCommand } from "./queries";
import type { DialogKind } from "./dialogs";
import { Btn, cx, Field, hueStep, Icon, InitiativeBadge, InlineError, INPUT_CLASS, ModelChip, Pill, Skeleton } from "./kit";

function SettingsCard({ title, description, danger, children }: {
  title: string; description?: string; danger?: boolean; children: ReactNode;
}) {
  return (
    <section className={cx("grid gap-4 rounded-xl border bg-card p-4 sm:p-5", danger ? "ini-danger-card" : "border-border")}>
      <div className="grid gap-0.5">
        <h3 className={cx("inline-flex items-center gap-1.5 text-sm font-semibold", danger ? "ini-ink ini-danger" : "text-foreground")}>
          {danger && <Icon name="AlertTriangle" className="size-4" />}{title}
        </h3>
        {description && <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>}
      </div>
      {children}
    </section>
  );
}

function toProfile(v: ExperimentalProviderModelPickerValue): Profile {
  const reasoningLevel: ReasoningLevel = (REASONING_LEVELS as readonly string[]).includes(v.reasoningLevel)
    ? (v.reasoningLevel as ReasoningLevel)
    : "high";
  return {
    providerId: v.providerId,
    model: v.model,
    reasoningLevel,
    ...(v.serviceTier === "default" || v.serviceTier === "fast" ? { serviceTier: v.serviceTier } : {}),
  };
}

function ProfilesCard({ title, description, values, defaults, defaultLabel = "Inherited", saving, onSave }: {
  title: string; description: string; values: Partial<Record<ProfileKey, Profile>>;
  defaults: Record<ProfileKey, Profile>; defaultLabel?: string; saving?: boolean;
  onSave: (v: Partial<Record<ProfileKey, Profile>>) => void;
}) {
  const [editing, setEditing] = useState<ProfileKey>();
  const [draft, setDraft] = useState<Profile | null>(null);
  const handlePick = useCallback((v: ExperimentalProviderModelPickerValue) => {
    setDraft(toProfile(v));
  }, []);
  const toggle = (k: ProfileKey, current: Profile) => {
    if (editing === k) {
      setEditing(undefined);
      setDraft(null);
    } else {
      setEditing(k);
      setDraft(current);
    }
  };
  return (
    <SettingsCard title={title} description={description}>
      <div className="divide-y divide-border/70 rounded-lg border border-border">
        {PROFILE_KEYS.map((k) => {
          const profile = values[k] ?? defaults[k], isCustom = Boolean(values[k]), isOpen = editing === k;
          const activeDraft = isOpen && draft ? draft : profile;
          return (
            <div key={k} className={cx("first:rounded-t-lg last:rounded-b-lg", isOpen && "bg-muted/20")}>
              <button type="button" aria-expanded={isOpen} onClick={() => toggle(k, profile)}
                className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-accent/50 outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <span className="min-w-[8rem] text-[13px] font-medium text-foreground">{PROFILE_ROLE_LABELS[k]}</span>
                <span className="flex flex-wrap items-center gap-2">
                  <ModelChip provider={profile.providerId + " " + profile.model}>
                    {profile.model} · {profile.reasoningLevel}{profile.serviceTier ? ` · ${profile.serviceTier}` : ""}
                  </ModelChip>
                  <Pill tone={isCustom ? "info" : "neutral"} dot={isCustom}>{isCustom ? "Custom" : defaultLabel}</Pill>
                  <Icon name="ChevronDown" className={cx("ini-hide-narrow size-3.5 text-muted-foreground transition-transform", isOpen && "rotate-180")} />
                </span>
              </button>
              {isOpen && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-background/60 px-3 py-3">
                  <Picker value={activeDraft} disabled={saving} onChange={handlePick} />
                  <div className="flex items-center gap-1.5">
                    {isCustom && (
                      <Btn variant="ghost" size="xs" disabled={saving} onClick={() => {
                        const next = { ...values };
                        delete next[k];
                        onSave(next);
                        setEditing(undefined);
                        setDraft(null);
                      }}>
                        <Icon name="RotateCcw" className="size-3" /><span>Reset</span>
                      </Btn>
                    )}
                    <Btn variant="ghost" size="xs" disabled={saving} onClick={() => { setEditing(undefined); setDraft(null); }}>
                      Cancel
                    </Btn>
                    <Btn variant="primary" size="xs" disabled={saving} onClick={() => {
                      onSave({ ...values, [k]: activeDraft });
                      setEditing(undefined);
                      setDraft(null);
                    }}>
                      {saving ? "Saving…" : "Save"}
                    </Btn>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </SettingsCard>
  );
}

const SWATCH =
  "flex size-7 cursor-pointer items-center justify-center rounded-lg border border-transparent transition-colors hover:bg-accent outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45 aria-pressed:border-foreground/35 aria-pressed:bg-accent";

export function SettingsTab({ data, dialog }: { data: FullOverview; dialog: (k: DialogKind) => void }) {
  const p = data.project, write = useCommand(p.id), api = useApi();
  const defaults = useQuery(queries.defaults(api)), inventory = useQuery(queries.inventory(api));
  const memberOptions = [
    ...(inventory.data ?? []),
    ...p.memberProjectIds.filter((id) => !inventory.data?.some((m) => m.id === id)).map((id) => ({ id, name: id })),
  ];

  return (
    <div className="grid gap-5">
      <SettingsCard title="General" description="Identity, objective, appearance, and member repositories for this Initiative.">
        <form key={p.name + p.objective + p.memberProjectIds.join()} className="grid gap-4" onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          write.mutate({ action: "edit", name: f.get("name"), objective: f.get("objective"), memberProjectIds: f.getAll("members") });
        }}>
          <Field label="Name"><input required name="name" defaultValue={p.name} className={INPUT_CLASS} /></Field>
          <Field label="Objective" hint="Shared with the coordinator and every delegated worker.">
            <textarea required name="objective" rows={3} defaultValue={p.objective} className={cx(INPUT_CLASS, "min-h-[5rem] resize-y")} />
          </Field>
          <div className="grid gap-2">
            <span className="text-[13px] font-medium text-foreground">Member repositories</span>
            {!inventory.data?.length && !memberOptions.length && <span className="text-xs text-muted-foreground">Loading repositories…</span>}
            <div className="flex flex-wrap gap-2">
              {memberOptions.map((m) => (
                <label key={m.id} className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground transition-colors hover:bg-accent/50">
                  <input type="checkbox" name="members" value={m.id} defaultChecked={p.memberProjectIds.includes(m.id)} className="accent-[var(--primary)]" />
                  <span>{m.name}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="flex justify-end">
            <Btn type="submit" variant="primary" size="md" disabled={write.isPending}>{write.isPending ? "Saving…" : "Save details"}</Btn>
          </div>
        </form>

        <div className="grid gap-3 border-t border-border/70 pt-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <InitiativeBadge name={p.name} appearance={p.appearance} size="md" />
              <div>
                <p className="text-[13px] font-medium text-foreground">Appearance</p>
                <p className="text-xs text-muted-foreground">Matches the badge shown in the Threads sidebar.</p>
              </div>
            </div>
            {(p.appearance.color || p.appearance.icon) && (
              <Btn variant="ghost" size="xs" disabled={write.isPending} onClick={() => write.mutate({ action: "appearance", color: null, icon: null })}>Reset badge</Btn>
            )}
          </div>
          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Accent color</span>
            <div role="group" aria-label="Accent color" className="flex flex-wrap items-center gap-1">
              <button type="button" aria-label="Automatic color" title="Automatic (from name)" aria-pressed={p.appearance.color === null}
                disabled={write.isPending} onClick={() => write.mutate({ action: "appearance", color: null })} className={SWATCH}>
                <span aria-hidden="true" data-project-hue={hueStep(p.name, null)} className="size-4 rounded-full border-2 border-current" />
              </button>
              {PROJECT_COLORS.map((c) => (
                <button key={c} type="button" aria-label={c} title={c} aria-pressed={p.appearance.color === c}
                  disabled={write.isPending} onClick={() => write.mutate({ action: "appearance", color: c })} className={SWATCH}>
                  <span aria-hidden="true" data-project-hue={hueStep(p.name, c)} className="size-4 rounded-full bg-current" />
                </button>
              ))}
            </div>
          </div>
          <div className="grid gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Icon</span>
            <div role="group" aria-label="Icon" className="flex flex-wrap gap-1">
              {PROJECT_ICONS.map((icon) => (
                <button key={icon} type="button" aria-label={icon} title={icon} aria-pressed={(p.appearance.icon ?? "Target") === icon}
                  disabled={write.isPending} onClick={() => write.mutate({ action: "appearance", icon: icon === "Target" ? null : icon })} className={SWATCH}>
                  <Icon name={icon} fallback="Target" className="size-4 text-foreground" />
                </button>
              ))}
            </div>
          </div>
        </div>
      </SettingsCard>

      <SettingsCard title="Task tracking">
        <label className="flex flex-wrap items-center gap-2 text-[13px] text-foreground">
          <input type="checkbox" checked={p.housekeeper !== false} disabled={write.isPending} className="accent-[var(--primary)]"
            onChange={(e) => write.mutate({ action: "edit", housekeeper: e.target.checked })} />
          <span>Auto-track tasks &amp; updates</span>
          <Pill tone={p.housekeeper !== false ? "violet" : "neutral"} dot={p.housekeeper !== false}>{p.housekeeper !== false ? "Auto · GPT-6 Luna" : "Off"}</Pill>
        </label>
      </SettingsCard>

      <ProfilesCard title="Execution profiles"
        description="Override the model and reasoning level for any role in this Initiative. Unset roles inherit global defaults."
        values={p.profiles} defaults={{ ...DEFAULT_PROFILES, ...parseProfiles(JSON.parse(defaults.data?.executionProfiles || "{}")) }}
        saving={write.isPending}
        onSave={(profiles) => write.mutate({ action: "edit", profiles })} />

      <SettingsCard danger title="Danger zone" description="Lifecycle controls for pausing, handing over, stopping active workers, or archiving this Initiative.">
        <div className="divide-y divide-border/70">
          {[
            { title: p.paused ? "Resume Initiative" : "Pause Initiative", desc: p.paused ? "Resume automatic wakeups and PR watch polling." : "Pause automatic coordinator wakeups while keeping state intact.", btn: p.paused ? "Resume" : "Pause", variant: "secondary" as const, onClick: () => write.mutate({ action: p.paused ? "resume" : "pause" }), disabled: write.isPending },
            { title: "Replace Coordinator", desc: `Start a fresh coordinator thread (G${p.generation + 1}) with an optional handover note.`, btn: "Replace Coordinator", variant: "secondary" as const, onClick: () => dialog("replace") },
            { title: "Stop all work", desc: `Interrupt all ${data.workers.current.length} current workers immediately.`, btn: "Stop all work", variant: "dangerGhost" as const, onClick: () => dialog("stop") },
            { title: "Archive Initiative", desc: "Hide from active lists and stop watches. Existing BB threads remain accessible.", btn: "Archive Initiative", variant: "danger" as const, onClick: () => dialog("archive") },
          ].map((row) => (
            <div key={row.title} className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
              <div>
                <p className="text-[13px] font-medium text-foreground">{row.title}</p>
                <p className="text-xs text-muted-foreground">{row.desc}</p>
              </div>
              <Btn variant={row.variant} size="sm" disabled={row.disabled} onClick={row.onClick}>{row.btn}</Btn>
            </div>
          ))}
        </div>
      </SettingsCard>
      <InlineError error={write.error} />
    </div>
  );
}

export function GlobalSettings() {
  const api = useApi(), c = useQueryClient(), defaults = useQuery(queries.defaults(api));
  const save = useMutation({
    mutationFn: (patch: Partial<Record<"coordinatorInstructions" | "workerInstructions" | "executionProfiles", string | null>>) => api.call("saveDefaults", patch),
    onSuccess: (data) => c.setQueryData(queryKeys.defaults, data),
  });
  if (!defaults.data) {
    return (
      <div className="initiatives grid gap-4">
        <InlineError error={defaults.error} />
        {!defaults.error && <><Skeleton className="h-44 rounded-xl" /><Skeleton className="h-36 rounded-xl" /></>}
      </div>
    );
  }
  return (
    <div className="initiatives grid max-w-3xl gap-5">
      <ProfilesCard title="Global execution profile defaults"
        description="Default provider, model, and reasoning level used by every Initiative unless overridden."
        values={parseProfiles(JSON.parse(defaults.data.executionProfiles || "{}"))} defaults={DEFAULT_PROFILES} defaultLabel="Default"
        saving={save.isPending}
        onSave={(profiles) => save.mutate({ executionProfiles: JSON.stringify(profiles) })} />
      {([
        { key: "coordinatorInstructions", title: "Global coordinator instructions", description: "Appended to every Initiative coordinator's system context across all repositories." },
        { key: "workerInstructions", title: "Global worker instructions", description: "Appended to every delegated worker's system context." },
      ] as const).map((item) => (
        <SettingsCard key={item.key} title={item.title} description={item.description}>
          <form key={item.key + defaults.data![item.key]} className="grid gap-3" onSubmit={(e) => {
            e.preventDefault();
            save.mutate({ [item.key]: new FormData(e.currentTarget).get("text") as string });
          }}>
            <textarea name="text" aria-label={item.title} rows={6} defaultValue={defaults.data![item.key]} required
              className={cx(INPUT_CLASS, "min-h-[8rem] resize-y font-mono text-xs leading-relaxed")} />
            <div className="flex items-center justify-between gap-2">
              <Btn variant="ghost" size="sm" disabled={save.isPending} onClick={() => save.mutate({ [item.key]: null })}>
                <Icon name="RotateCcw" className="size-3.5" /><span>Reset to default</span>
              </Btn>
              <Btn type="submit" variant="primary" size="sm" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save instructions"}</Btn>
            </div>
          </form>
        </SettingsCard>
      ))}
      <InlineError error={save.error} />
    </div>
  );
}
