import { useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { applyDoc, queryKeys } from "../lib/queries";
import type { snoozeContract } from "../lib/snooze-contract";
import {
  DEFAULT_SNOOZE_PRESETS,
  MAX_PRESETS,
  describeRule,
  formatWakeTime,
  normalizePresets,
  resolveRule,
  slugifyPresetId,
  snoozePresetsDocSchema,
  type SnoozePreset,
  type SnoozeRule,
} from "../lib/snooze-presets";
import { useSnoozePresets } from "../lib/use-snooze";
import { HostIcon } from "../lib/host-icon";

const inputClass =
  "h-8 w-full min-w-0 rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground/60 focus-visible:ring-2 focus-visible:ring-ring";
const iconButtonClass =
  "flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35";
const secondaryButtonClass =
  "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
const ghostButtonClass =
  "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2.5 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
const primaryButtonClass =
  "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-primary px-3 text-xs font-medium text-primary-foreground outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
const fieldLabelClass = "block text-[11px] font-medium text-muted-foreground";

/** A row in the editor: strings while typing, validated on save. */
interface Draft {
  key: number;
  id: string;
  label: string;
  type: SnoozeRule["type"];
  minutes: string;
  days: string;
  time: string;
}
let nextKey = 0;
const toDraft = (preset: SnoozePreset): Draft => ({
  key: nextKey++,
  id: preset.id,
  label: preset.label,
  type: preset.rule.type,
  minutes: String(preset.rule.type === "duration" ? preset.rule.minutes : 60),
  days: String(preset.rule.type === "time" ? preset.rule.days : 1),
  time:
    preset.rule.type === "time"
      ? `${String(preset.rule.hour).padStart(2, "0")}:${String(preset.rule.minute).padStart(2, "0")}`
      : "09:00",
});
const fromDraft = (draft: Draft): unknown => {
  const [hour, minute] = draft.time.split(":").map(Number);
  return {
    id: draft.id,
    label: draft.label,
    rule:
      draft.type === "duration"
        ? { type: "duration", minutes: Number(draft.minutes) }
        : { type: "time", days: Number(draft.days), hour, minute },
  };
};
const blankDraft = (): Draft => ({
  key: nextKey++,
  id: "",
  label: "",
  type: "duration",
  minutes: "60",
  days: "1",
  time: "09:00",
});

/**
 * Settings section: the preset list shared by the row popover, the row menu,
 * and `bb sidebar snooze --until <name>`. Saved as one document.
 */
export function SnoozeSettings() {
  const rpc = useRpc<typeof snoozeContract>();
  const presets = useSnoozePresets();
  const client = useQueryClient();
  // The saved document shows in every open list at once.
  const savePresets = useMutation({
    mutationFn: async (input: { presets: unknown[] }) =>
      snoozePresetsDocSchema.parse(await rpc.call("saveSnoozePresets", input)),
    onSuccess: (doc) => applyDoc(client, queryKeys.snoozePresets, doc),
  }).mutateAsync;
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [loadedRevision, setLoadedRevision] = useState<number | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // Load the form from the server document once; later signals only replace
  // an untouched form so another client's save is not typed over.
  useEffect(() => {
    if (presets.status !== "ready") return;
    if (drafts !== null && loadedRevision === presets.doc.revision) return;
    if (drafts === null || !dirty) {
      setDrafts(presets.doc.presets.map(toDraft));
      setLoadedRevision(presets.doc.revision);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presets.status, presets.doc]);

  const update = (key: number, patch: Partial<Draft>) => {
    setDirty(true);
    setSavedAt(null);
    setDrafts((current) =>
      (current ?? []).map((draft) =>
        draft.key === key ? { ...draft, ...patch } : draft,
      ),
    );
  };
  const move = (index: number, delta: number) => {
    setDirty(true);
    setSavedAt(null);
    setDrafts((current) => {
      const list = [...(current ?? [])];
      const target = index + delta;
      if (target < 0 || target >= list.length) return list;
      [list[index], list[target]] = [list[target]!, list[index]!];
      return list;
    });
  };

  // Live validation gives the preview and the message before a save.
  let preview: SnoozePreset[] | null = null;
  let problem: string | null = null;
  try {
    preview = drafts ? normalizePresets(drafts.map(fromDraft)) : null;
  } catch (cause) {
    problem = cause instanceof Error ? cause.message : String(cause);
  }

  const save = async () => {
    if (!drafts) return;
    setSaving(true);
    setError(null);
    try {
      const next = await savePresets({ presets: drafts.map(fromDraft) });
      setDrafts(next.presets.map(toDraft));
      setLoadedRevision(next.revision);
      setDirty(false);
      setSavedAt(Date.now());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  if (presets.status === "error" && drafts === null)
    return (
      <div
        role="alert"
        className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
      >
        Cannot load the snooze presets: {presets.error}
      </div>
    );

  if (!drafts)
    return (
      <div
        aria-label="Loading snooze presets"
        className="space-y-3 rounded-lg border border-border bg-card p-4"
      >
        <div className="h-4 w-40 animate-pulse rounded bg-muted" />
        <div className="h-8 w-full animate-pulse rounded bg-muted" />
      </div>
    );

  return (
    <form
      aria-label="Snooze presets"
      className="space-y-2.5"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        {drafts.length > 0 ? (
          <ol className="m-0 list-none divide-y divide-border p-0">
            {drafts.map((draft, index) => {
              const parsed = preview?.[index];
              const wakePreview = parsed
                ? `${describeRule(parsed.rule)} · ${formatWakeTime(resolveRule(parsed.rule, now), now)}`
                : null;
              return (
                <li
                  key={draft.key}
                  data-snooze-preset-row={index}
                  className="px-4 py-3.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5 text-xs">
                      <HostIcon
                        name="Clock"
                        fallback="Circle"
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      {wakePreview ? (
                        <span className="truncate tabular-nums text-muted-foreground">
                          {wakePreview}
                        </span>
                      ) : (
                        <span className="truncate text-muted-foreground">
                          Needs a valid label, CLI name, and schedule
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        aria-label={`Move preset ${index + 1} up`}
                        title="Move up"
                        disabled={index === 0}
                        onClick={() => move(index, -1)}
                        className={iconButtonClass}
                      >
                        <HostIcon
                          name="ChevronUp"
                          fallback="ArrowUp"
                          className="size-3.5"
                        />
                      </button>
                      <button
                        type="button"
                        aria-label={`Move preset ${index + 1} down`}
                        title="Move down"
                        disabled={index === drafts.length - 1}
                        onClick={() => move(index, 1)}
                        className={iconButtonClass}
                      >
                        <HostIcon
                          name="ChevronDown"
                          fallback="ArrowDown"
                          className="size-3.5"
                        />
                      </button>
                      <button
                        type="button"
                        aria-label={`Remove preset ${index + 1}`}
                        title="Remove preset"
                        onClick={() => {
                          setDirty(true);
                          setSavedAt(null);
                          setDrafts((current) =>
                            (current ?? []).filter((item) => item.key !== draft.key),
                          );
                        }}
                        className={`${iconButtonClass} hover:bg-destructive/10 hover:text-destructive`}
                      >
                        <HostIcon name="Trash2" fallback="X" className="size-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="mt-2.5 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="grid grid-cols-2 gap-2">
                      <div className="min-w-0 space-y-1">
                        <span className={fieldLabelClass}>Label</span>
                        <input
                          aria-label={`Preset ${index + 1} label`}
                          placeholder="e.g. Tomorrow"
                          value={draft.label}
                          onChange={(event) =>
                            update(draft.key, {
                              label: event.target.value,
                              // Keep the name in step until it was edited by hand.
                              ...(draft.id === slugifyPresetId(draft.label)
                                ? { id: slugifyPresetId(event.target.value) }
                                : {}),
                            })
                          }
                          className={inputClass}
                        />
                      </div>
                      <div className="min-w-0 space-y-1">
                        <span className={fieldLabelClass}>CLI name</span>
                        <input
                          aria-label={`Preset ${index + 1} name`}
                          placeholder="tomorrow"
                          value={draft.id}
                          onChange={(event) =>
                            update(draft.key, { id: event.target.value })
                          }
                          className={`${inputClass} font-mono`}
                        />
                      </div>
                    </div>
                    <div className="grid grid-cols-[minmax(0,7.25rem)_minmax(0,1fr)] gap-2">
                      <div className="min-w-0 space-y-1">
                        <span className={fieldLabelClass}>Type</span>
                        <select
                          aria-label={`Preset ${index + 1} kind`}
                          value={draft.type}
                          onChange={(event) =>
                            update(draft.key, {
                              type: event.target.value as SnoozeRule["type"],
                            })
                          }
                          className={inputClass}
                        >
                          <option value="duration">Delay</option>
                          <option value="time">Clock time</option>
                        </select>
                      </div>
                      {draft.type === "duration" ? (
                        <div className="min-w-0 space-y-1">
                          <span className={fieldLabelClass}>Minutes</span>
                          <div className="flex items-center gap-1.5">
                            <input
                              aria-label={`Preset ${index + 1} minutes`}
                              type="number"
                              min={1}
                              value={draft.minutes}
                              onChange={(event) =>
                                update(draft.key, { minutes: event.target.value })
                              }
                              className={`${inputClass} tabular-nums`}
                            />
                            <span className="shrink-0 text-xs text-muted-foreground">
                              min
                            </span>
                          </div>
                        </div>
                      ) : (
                        <div className="grid min-w-0 grid-cols-[minmax(0,4.5rem)_minmax(0,1fr)] gap-2">
                          <div className="min-w-0 space-y-1">
                            <span className={fieldLabelClass}>Days</span>
                            <input
                              aria-label={`Preset ${index + 1} days ahead`}
                              type="number"
                              min={0}
                              value={draft.days}
                              onChange={(event) =>
                                update(draft.key, { days: event.target.value })
                              }
                              className={`${inputClass} tabular-nums`}
                            />
                          </div>
                          <div className="min-w-0 space-y-1">
                            <span className={fieldLabelClass}>Time</span>
                            <input
                              aria-label={`Preset ${index + 1} time`}
                              type="time"
                              value={draft.time}
                              onChange={(event) =>
                                update(draft.key, { time: event.target.value })
                              }
                              className={`${inputClass} tabular-nums`}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        ) : (
          <div className="px-4 py-6 text-center text-sm text-muted-foreground">
            No snooze presets configured. Add one or reset to defaults.
          </div>
        )}
        {(problem || error) && (
          <div
            role="alert"
            className="border-t border-border bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
          >
            {problem ?? error}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/30 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={drafts.length >= MAX_PRESETS}
              onClick={() => {
                setDirty(true);
                setSavedAt(null);
                setDrafts((current) => [...(current ?? []), blankDraft()]);
              }}
              className={secondaryButtonClass}
            >
              <HostIcon name="Plus" fallback="FolderPlus" className="size-3.5" />
              Add preset
            </button>
            <button
              type="button"
              onClick={() => {
                setDirty(true);
                setSavedAt(null);
                setDrafts(DEFAULT_SNOOZE_PRESETS.map(toDraft));
              }}
              className={ghostButtonClass}
            >
              <HostIcon name="RotateCcw" fallback="Circle" className="size-3.5" />
              Reset to defaults
            </button>
          </div>
          <div className="flex items-center gap-2.5">
            {savedAt !== null && !dirty && (
              <span role="status" className="text-xs text-muted-foreground">
                Saved.
              </span>
            )}
            <button
              type="submit"
              disabled={saving || problem !== null || !dirty}
              className={primaryButtonClass}
            >
              {saving ? "Saving…" : "Save presets"}
            </button>
          </div>
        </div>
      </div>
      <p className="m-0 text-xs leading-relaxed text-muted-foreground">
        Delays count from now. Clock times use local time and land the given
        number of days ahead (0 means today, or tomorrow once it has passed).
      </p>
    </form>
  );
}
