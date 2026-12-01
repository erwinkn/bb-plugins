import { useCallback, useEffect, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { Input } from "./ui/components/ui/input";
import { Switch } from "./ui/components/ui/switch";
import { ConfigFieldRow, SettingsSection } from "./ui/settings-layout";
import {
  advisorConfigSetInputSchema,
  type AdvisorConfigSetInput,
  type AdvisorConfigView,
} from "./src/advisor-config.js";
import type { accountPoolRpcContract } from "./src/rpc.js";
import { ACCOUNT_POOL_CONFIG_CHANGED } from "./src/realtime.js";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function issueText(error: { issues: Array<{ message: string }> }): string {
  return error.issues[0]?.message ?? "Invalid value.";
}


// A number field that saves on blur or Enter, validated by the same schema the RPC and CLI use.
// An empty draft means null where the field allows it.
function NumberField({
  label,
  value,
  nullable = false,
  disabled,
  validate,
  onSave,
}: {
  label: string;
  value: number | null;
  nullable?: boolean;
  disabled: boolean;
  validate: (value: number | null) => string | null;
  onSave: (value: number | null) => Promise<string | null>;
}) {
  const [draft, setDraft] = useState(value === null ? "" : String(value));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setDraft(value === null ? "" : String(value));
  }, [value]);
  async function commit(): Promise<void> {
    const raw = draft.trim();
    const parsed = raw === "" && nullable ? null : Number(raw === "" ? Number.NaN : raw);
    const invalid = validate(parsed);
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    setError(null);
    if (parsed === value) return;
    setError(await onSave(parsed));
  }
  return (
    <div>
      <Input
        type="number"
        aria-label={label}
        aria-invalid={error === null ? undefined : true}
        disabled={disabled}
        value={draft}
        placeholder={nullable ? "switch threshold" : undefined}
        onChange={(event) => {
          setDraft(event.target.value);
          setError(null);
        }}
        onBlur={() => void commit()}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
      {error === null ? null : (
        <p className="mt-1 text-xs text-destructive-text" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function SectionError({ message }: { message: string }) {
  return (
    <p className="py-2.5 text-xs text-destructive-text" role="alert">
      {message}
    </p>
  );
}

export function AdvisorRoutesSection() {
  const rpc = useRpc<typeof accountPoolRpcContract>();
  const [view, setView] = useState<AdvisorConfigView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const load = useCallback(async () => {
    try {
      setView(await rpc.call("advisor.get", null));
      setError(null);
    } catch (loadError) {
      setError(errorText(loadError));
    }
  }, [rpc]);
  useEffect(() => {
    void load();
  }, [load]);
  useRealtime(ACCOUNT_POOL_CONFIG_CHANGED, () => {
    void load();
  });
  async function save(input: AdvisorConfigSetInput): Promise<string | null> {
    setPending(true);
    try {
      setView(await rpc.call("advisor.set", input));
      return null;
    } catch (saveError) {
      return errorText(saveError);
    } finally {
      setPending(false);
    }
  }
  return (
    <SettingsSection
      title="Advisor routes"
      description="Let the Advisor plugin send single review requests through pooled subscription accounts: one vendor request, no retry or failover, and never an account error or hold. Off until you turn a route on."
      action={null}
    >
      <div className="divide-y divide-border">
        {error === null ? null : <SectionError message={error} />}
        {view?.error ? <SectionError message={view.error} /> : null}
        {(["claude", "codex"] as const).map((provider) => (
          <ConfigFieldRow
            key={provider}
            label={provider === "claude" ? "Claude route" : "Codex route"}
            description={
              provider === "claude"
                ? "POST /advisor/v1/messages, token auth."
                : "POST /advisor/v1/responses, token auth."
            }
            error={null}
          >
            <div className="flex justify-end">
              <Switch
                checked={view?.routes[provider] ?? false}
                disabled={view === null || pending}
                aria-label={`Advisor ${provider} route`}
                onCheckedChange={(enabled) =>
                  void save({ routes: { [provider]: enabled } }).then(
                    (message) => setError(message),
                  )
                }
              />
            </div>
          </ConfigFieldRow>
        ))}
        <ConfigFieldRow
          label="Advisor quota reserve"
          description={`Stop picking an account for advisor traffic at this quota fraction. Empty uses the switch threshold; never above it. In effect: ${view?.effectiveMaxUtilization ?? "—"}.`}
          error={null}
        >
          <NumberField
            label="Advisor quota reserve"
            nullable
            value={view?.maxUtilization ?? null}
            disabled={view === null || pending}
            validate={(value) => {
              const result = advisorConfigSetInputSchema.shape.maxUtilization.safeParse(value);
              return result.success ? null : issueText(result.error);
            }}
            onSave={(maxUtilization) => save({ maxUtilization })}
          />
        </ConfigFieldRow>
      </div>
    </SettingsSection>
  );
}
