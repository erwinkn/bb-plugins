import { parseProfiles } from "../shared/types";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { experimental_ProviderModelPicker as Picker } from "@get-bb/plugin-sdk/app";
import { DEFAULT_PROFILES, profileSchema, type Profile } from "../shared/types";
import type { FullOverview } from "../shared/contract";
import { queries, useApi, useCommand } from "./queries";
export type DialogKind = "create" | "replace" | "stop" | "archive";
const titles = {
  create: "Create Initiative",
  replace: "Replace Coordinator",
  stop: "Confirm Stop All Work",
  archive: "Confirm Archive",
};
export function Dialog({
  kind,
  data,
  thread,
  onClose,
  onCreated,
}: {
  kind: DialogKind;
  data?: FullOverview;
  thread?: string;
  onClose: () => void;
  onCreated?: (id: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    api = useApi(),
    id = data?.project.id;
  const [text, setText] = useState(""),
    [name, setName] = useState(""),
    [members, setMembers] = useState<string[]>([]),
    [picked, setPicked] = useState<Profile>();
  const inventory = useQuery({ ...queries.inventory(api), enabled: kind === "create" });
  const defaults = useQuery({ ...queries.defaults(api), enabled: kind === "replace" });
  const inherited =
    data?.project.profiles.coordinator ??
    parseProfiles(JSON.parse(defaults.data?.executionProfiles ?? "{}")).coordinator ??
    DEFAULT_PROFILES.coordinator;
  const [draft, setDraft] = useState<string>();
  const writer = useMutation({
    mutationFn: () => api.call("draft", { projectId: id! }),
    onSuccess: (r) => setDraft(r.threadId),
  });
  const result = useQuery({
    queryKey: ["draft", id, draft],
    enabled: !!draft,
    queryFn: () => api.call("draftResult", { projectId: id!, threadId: draft! }),
    refetchInterval: (q) => (draft && !q.state.data ? 5000 : false),
  });
  useEffect(() => {
    if (result.data) {
      setText(result.data);
      setDraft(undefined);
    }
  }, [result.data]);
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  const write = useCommand(id);
  function confirm() {
    const command =
      kind === "create"
        ? {
            action: "create",
            name,
            objective: text,
            memberProjectIds: members,
            coordinator: thread ? { kind: "adopt", threadId: thread } : { kind: "new" },
          }
        : kind === "replace"
          ? { action: "handover", note: text || undefined, profile: picked }
          : { action: kind === "stop" ? "stop-work" : "archive" };
    write.mutate(command, {
      onSuccess: (value) => {
        if (kind === "create") onCreated?.((value as { project: { id: string } }).project.id);
        onClose();
      },
    });
  }
  return (
    <dialog ref={ref} aria-label={titles[kind]} onCancel={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          confirm();
        }}
      >
        <h2>{titles[kind]}</h2>
        {kind === "create" && (
          <>
            <label>
              Name
              <input autoFocus required value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label>
              Objective
              <textarea required value={text} onChange={(e) => setText(e.target.value)} />
            </label>
            <fieldset>
              <legend>Member projects</legend>
              {!inventory.data?.length && <small>Loading projects…</small>}
              {inventory.data?.map((p) => (
                <label key={p.id}>
                  <input
                    type="checkbox"
                    checked={members.includes(p.id)}
                    onChange={(e) =>
                      setMembers(e.target.checked ? [...members, p.id] : members.filter((m) => m !== p.id))
                    }
                  />
                  {p.name}
                </label>
              ))}
            </fieldset>
          </>
        )}
        {kind === "replace" && (
          <>
            <Picker
              value={picked ?? inherited}
              onChange={(v) =>
                setPicked(
                  profileSchema.parse({
                    providerId: v.providerId,
                    model: v.model,
                    reasoningLevel: v.reasoningLevel,
                    ...(v.serviceTier && { serviceTier: v.serviceTier }),
                  }),
                )
              }
            />
            <label>
              Handover
              <textarea value={text} onChange={(e) => setText(e.target.value)} />
            </label>
            <button type="button" disabled={writer.isPending || !!draft} onClick={() => writer.mutate()}>
              {draft ? "Drafting…" : "Draft handover"}
            </button>
          </>
        )}
        {kind === "archive" && <p>Archive {data?.project.name}? Its threads will remain in BB.</p>}
        {kind === "stop" && (
          <p>
            Stop work for {data?.workers.current.length} current workers in {data?.project.name}?
          </p>
        )}
        <footer>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button disabled={write.isPending || (kind === "create" && !members.length)}>
            {kind === "archive" ? "Archive" : kind === "stop" ? "Stop all work" : titles[kind]}
          </button>
        </footer>
        {(write.error ?? writer.error ?? result.error ?? inventory.error)?.message}
      </form>
    </dialog>
  );
}
