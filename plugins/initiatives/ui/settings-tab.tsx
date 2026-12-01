import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { experimental_ProviderModelPicker as Picker } from "@get-bb/plugin-sdk/app";
import {
  DEFAULT_PROFILES,
  parseProfiles,
  PROFILE_KEYS,
  PROFILE_ROLE_LABELS,
  type Profile,
  type ProfileKey,
} from "../shared/types";
import { PROJECT_COLORS, PROJECT_ICONS, type FullOverview } from "../shared/contract";
import { queries, queryKeys, useApi, useCommand } from "./queries";
import type { DialogKind } from "./dialogs";
function Profiles({
  values,
  defaults,
  onSave,
}: {
  values: Partial<Record<ProfileKey, Profile>>;
  defaults: Record<ProfileKey, Profile>;
  onSave: (v: Partial<Record<ProfileKey, Profile>>) => void;
}) {
  const [editing, setEditing] = useState<ProfileKey>();
  return (
    <fieldset className="profiles">
      <legend>Execution profiles</legend>
      {PROFILE_KEYS.map((k) => {
        const profile = values[k] ?? defaults[k];
        return (
          <section key={k}>
            <button
              type="button"
              className="profile-label"
              aria-expanded={editing === k}
              onClick={() => setEditing(editing === k ? undefined : k)}
            >
              <strong>{PROFILE_ROLE_LABELS[k]}</strong>
              <small>
                {profile.model} · {profile.reasoningLevel}
                {profile.serviceTier ? " · " + profile.serviceTier : ""}
              </small>
              <span>{values[k] ? "Custom" : "Inherited"}</span>
            </button>
            {editing === k && (
              <div className="profile-editor">
                <Picker
                  value={values[k] ?? defaults[k]}
                  onChange={(v) =>
                    onSave({
                      ...values,
                      [k]: {
                        providerId: v.providerId,
                        model: v.model,
                        reasoningLevel: v.reasoningLevel,
                        ...(v.serviceTier && { serviceTier: v.serviceTier }),
                      },
                    })
                  }
                />
                {values[k] ? (
                  <button
                    type="button"
                    onClick={() => {
                      const next = { ...values };
                      delete next[k];
                      onSave(next);
                    }}
                  >
                    Reset
                  </button>
                ) : null}
              </div>
            )}
          </section>
        );
      })}
    </fieldset>
  );
}
export function SettingsTab({ data, dialog }: { data: FullOverview; dialog: (k: DialogKind) => void }) {
  const p = data.project,
    write = useCommand(p.id),
    api = useApi(),
    defaults = useQuery(queries.defaults(api)),
    inventory = useQuery(queries.inventory(api));
  return (
    <div className="initiative-settings">
      <form
        key={p.name + p.objective + p.memberProjectIds.join()}
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          write.mutate({
            action: "edit",
            name: f.get("name"),
            objective: f.get("objective"),
            memberProjectIds: f.getAll("members"),
          });
        }}
      >
        <label>
          Name
          <input required name="name" defaultValue={p.name} />
        </label>
        <label>
          Objective
          <textarea required name="objective" defaultValue={p.objective} />
        </label>
        <fieldset>
          <legend>Member projects</legend>
          {!inventory.data?.length && <small>Loading project names…</small>}
          {[
            ...(inventory.data ?? []),
            ...p.memberProjectIds
              .filter((id) => !inventory.data?.some((m) => m.id === id))
              .map((id) => ({ id, name: id })),
          ].map((m) => (
            <label key={m.id}>
              <input
                type="checkbox"
                name="members"
                value={m.id}
                defaultChecked={p.memberProjectIds.includes(m.id)}
              />
              {m.name}
            </label>
          ))}
        </fieldset>
        <button>Save details</button>
      </form>
      <fieldset>
        <legend>Appearance</legend>
        {(["icon", "color"] as const).map((field) => (
          <label key={field}>
            {field}
            <select
              value={p.appearance[field] ?? ""}
              onChange={(e) => write.mutate({ action: "appearance", [field]: e.target.value || null })}
            >
              <option value="">Default</option>
              {(field === "icon" ? PROJECT_ICONS : PROJECT_COLORS).map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
        ))}
      </fieldset>
      <Profiles
        values={p.profiles}
        defaults={{ ...DEFAULT_PROFILES, ...parseProfiles(JSON.parse(defaults.data?.executionProfiles ?? "{}")) }}
        onSave={(profiles) => write.mutate({ action: "edit", profiles })}
      />
      <fieldset>
        <legend>Initiative controls</legend>
        <div className="control-actions">
          <button onClick={() => write.mutate({ action: p.paused ? "resume" : "pause" })}>
            {p.paused ? "Resume" : "Pause"}
          </button>
          <button onClick={() => dialog("replace")}>Replace Coordinator</button>
          <button onClick={() => dialog("stop")}>Stop all work</button>
          <button onClick={() => dialog("archive")}>Archive Initiative</button>
        </div>
      </fieldset>
      {write.error?.message}
    </div>
  );
}
export function GlobalSettings() {
  const api = useApi(),
    c = useQueryClient(),
    defaults = useQuery(queries.defaults(api));
  const save = useMutation({
    mutationFn: (
      patch: Partial<Record<"coordinatorInstructions" | "workerInstructions" | "executionProfiles", string | null>>,
    ) => api.call("saveDefaults", patch),
    onSuccess: (data) => c.setQueryData(queryKeys.defaults, data),
  });
  if (!defaults.data) return <p>{defaults.error?.message ?? "Loading defaults…"}</p>;
  return (
    <div className="initiatives initiative-settings">
      {(["coordinatorInstructions", "workerInstructions"] as const).map((k) => (
        <form
          key={k + defaults.data![k]}
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate({ [k]: new FormData(e.currentTarget).get("text") as string });
          }}
        >
          <label>
            {k === "workerInstructions" ? "Worker instructions" : "Coordinator instructions"}
            <textarea name="text" defaultValue={defaults.data![k]} required />
          </label>
          <div className="control-actions">
            <button>Save instructions</button>
            <button type="button" onClick={() => save.mutate({ [k]: null })}>
              Reset
            </button>
          </div>
        </form>
      ))}
      <Profiles
        values={parseProfiles(JSON.parse(defaults.data.executionProfiles))}
        defaults={DEFAULT_PROFILES}
        onSave={(profiles) => save.mutate({ executionProfiles: JSON.stringify(profiles) })}
      />
      {save.error?.message}
    </div>
  );
}
