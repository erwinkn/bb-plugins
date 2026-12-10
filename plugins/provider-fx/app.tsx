import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import {
  QueryClient,
  QueryClientProvider,
  hashKey,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { definePluginApp, useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { ACCOUNT_STATE_LABEL, accountState, formatClock, reauthInfo, roughDuration } from "./src/account-state";
import type { AccountSummary, appContract, PoolStatus, SignInFlow } from "./src/contract";

const INSTALL_URL = "https://fx.sh/docs";
const POOL_CHANGED_CHANNEL = "fx:changed";
const SIGNAL_DEBOUNCE_MS = 200;
const COPIED_FEEDBACK_MS = 1_500;

const queryKeys = {
  status: ["fx-pool-status"] as const,
};

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: 1, networkMode: "always" },
    mutations: { networkMode: "always" },
  },
});

const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Coalesces realtime signals for `queryKey` without cancelling a read in
 * flight (as in `plugins/sidebar/lib/query.ts`): a running read finishes, then
 * one trailing read follows.
 */
function refreshQuery(client: QueryClient, queryKey: QueryKey) {
  const hash = hashKey(queryKey);
  clearTimeout(refreshTimers.get(hash));
  refreshTimers.set(
    hash,
    setTimeout(() => {
      refreshTimers.delete(hash);
      const options = { cancelRefetch: false };
      for (const query of client.getQueryCache().findAll({ queryKey })) {
        const inFlight = query.promise;
        if (inFlight && query.state.fetchStatus === "fetching") {
          void inFlight
            .catch(() => {})
            .then(() => client.invalidateQueries({ queryKey: query.queryKey, exact: true }, options));
        }
      }
      void client.invalidateQueries({ queryKey }, options);
    }, SIGNAL_DEBOUNCE_MS),
  );
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function Button({
  tone = "outline",
  size = "sm",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  tone?: "primary" | "outline" | "danger" | "ghost";
  size?: "sm" | "xs";
}) {
  const tones = {
    primary: "bg-foreground text-background hover:bg-foreground/90",
    outline: "border border-input bg-transparent text-foreground hover:bg-state-hover",
    danger: "border border-input bg-transparent text-destructive-text hover:bg-state-hover",
    ghost: "bg-transparent text-muted-foreground hover:bg-state-hover hover:text-foreground",
  };
  const sizes = { sm: "h-7 px-2.5 text-xs", xs: "h-6 px-2 text-[11px]" };
  return (
    <button
      type="button"
      className={`inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 ${sizes[size]} ${tones[tone]} ${className}`}
      {...props}
    />
  );
}

type BadgeTone = "neutral" | "muted" | "success" | "warning" | "danger";

function Badge({ tone = "neutral", children }: { tone?: BadgeTone; children: ReactNode }) {
  const styles: Record<BadgeTone, string> = {
    neutral: "border-border bg-muted/60 text-foreground",
    muted: "border-border bg-transparent text-muted-foreground",
    success: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    warning: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    danger: "border-destructive/40 bg-destructive/10 text-destructive-text",
  };
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${styles[tone]}`}
    >
      {children}
    </span>
  );
}

function Note({ tone = "muted", children }: { tone?: "muted" | "error" | "warning" | "success"; children: ReactNode }) {
  const color = {
    muted: "text-muted-foreground",
    error: "text-destructive-text",
    warning: "text-amber-700 dark:text-amber-300",
    success: "text-foreground",
  }[tone];
  return <p className={`text-xs leading-snug ${color}`}>{children}</p>;
}

const inputClass =
  "h-7 min-w-0 rounded-md border border-input bg-transparent px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

/** `url` when it is an absolute https URL, so a bad value never becomes a link. */
function safeHttpsUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function useApplyStatus() {
  const client = useQueryClient();
  return async (next: PoolStatus) => {
    await client.cancelQueries({ queryKey: queryKeys.status });
    client.setQueryData(queryKeys.status, next);
  };
}

/** Copy-to-clipboard button that falls back to a selectable field. */
function CopyUrl({ url }: { url: string }) {
  const [copy, setCopy] = useState<"idle" | "copied" | "manual">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const run = async () => {
    clearTimeout(timer.current);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(url);
      setCopy("copied");
      timer.current = setTimeout(() => setCopy("idle"), COPIED_FEEDBACK_MS);
    } catch {
      setCopy("manual");
    }
  };
  return (
    <>
      <Button onClick={() => void run()}>{copy === "copied" ? "Copied" : "Copy URL"}</Button>
      {copy === "manual" ? (
        <input
          aria-label="Sign-in URL"
          readOnly
          value={url}
          onFocus={(event) => event.currentTarget.select()}
          className={`${inputClass} w-full basis-full font-mono`}
        />
      ) : null}
    </>
  );
}

function FlowPanel({ flow }: { flow: SignInFlow }) {
  const api = useRpc<typeof appContract>();
  const apply = useApplyStatus();
  const [callbackUrl, setCallbackUrl] = useState("");
  const submit = useMutation({
    mutationFn: () => api.call("signInSubmit", { flowId: flow.id, callbackUrl: callbackUrl.trim() }),
    onSuccess: (next) => apply(next),
  });
  const cancel = useMutation({
    mutationFn: () => api.call("signInCancel", { flowId: flow.id }),
    onSuccess: (next) => apply(next),
  });

  const heading = `Sign “${flow.label}” in with Google`;
  const url = safeHttpsUrl(flow.authorizationUrl);
  const busy = flow.phase === "verifying" || submit.isPending;

  if (!url) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/20 px-3 py-2.5">
        <div className="space-y-0.5">
          <div className="text-xs font-medium text-foreground">{heading}</div>
          <Note>{flow.message ?? "Working…"}</Note>
          {cancel.isError ? <Note tone="error">{errorText(cancel.error)}</Note> : null}
        </div>
        <Button disabled={cancel.isPending} onClick={() => cancel.mutate()}>
          Cancel
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-2.5 rounded-md border border-border bg-muted/20 px-3 py-2.5">
      <div className="text-xs font-medium text-foreground">{heading}</div>
      <div className="space-y-1.5">
        <Note>1. Open Google&apos;s page and pick the AI Ultra account for “{flow.label}”.</Note>
        <div className="flex flex-wrap items-center gap-1.5">
          <a
            href={url}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex h-7 shrink-0 items-center rounded-md bg-foreground px-2.5 text-xs font-medium text-background hover:bg-foreground/90"
          >
            Open in browser ↗
          </a>
          <CopyUrl url={url} />
        </div>
      </div>
      <form
        className="space-y-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || callbackUrl.trim() === "") return;
          submit.mutate();
        }}
      >
        <Note>
          2. Google then opens a <code>127.0.0.1</code> page. If it doesn&apos;t load, copy that page&apos;s full
          address and paste it here.
        </Note>
        <div className="flex items-center gap-2">
          <input
            aria-label="Callback URL"
            autoComplete="off"
            spellCheck={false}
            value={callbackUrl}
            onChange={(event) => setCallbackUrl(event.target.value)}
            placeholder="http://127.0.0.1:…/oauth2callback?state=…&code=…"
            className={`${inputClass} flex-1 font-mono`}
          />
          <Button tone="primary" type="submit" disabled={busy || callbackUrl.trim() === ""}>
            {busy ? "Verifying…" : "Complete sign-in"}
          </Button>
          <Button disabled={cancel.isPending} onClick={() => cancel.mutate()}>
            Cancel
          </Button>
        </div>
        {flow.message ? <Note>{flow.message}</Note> : null}
        {submit.isError ? <Note tone="error">{errorText(submit.error)}</Note> : null}
        {cancel.isError ? <Note tone="error">{errorText(cancel.error)}</Note> : null}
      </form>
    </div>
  );
}

const STATE_TONE = { ready: "success", signin: "danger", cooldown: "warning", disabled: "muted" } as const;

function AccountCard({ account, flowActive }: { account: AccountSummary; flowActive: boolean }) {
  const api = useRpc<typeof appContract>();
  const apply = useApplyStatus();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(account.label);
  useEffect(() => {
    if (!editing) setDraft(account.label);
  }, [account.label, editing]);

  const refresh = useMutation({
    mutationFn: () => api.call("refreshStatus", { accountId: account.id }),
    onSuccess: (next) => apply(next),
  });
  const toggle = useMutation({
    mutationFn: () => api.call("updateAccount", { accountId: account.id, enabled: !account.enabled }),
    onSuccess: (next) => apply(next),
  });
  const rename = useMutation({
    mutationFn: () => api.call("updateAccount", { accountId: account.id, label: draft }),
    onSuccess: async (next) => {
      setEditing(false);
      await apply(next);
    },
  });
  const signIn = useMutation({
    mutationFn: () => api.call("signInStart", { accountId: account.id }),
    onSuccess: (next) => apply(next),
  });
  const remove = useMutation({
    mutationFn: () => api.call("removeAccount", { accountId: account.id }),
    onSuccess: async (next) => {
      setConfirmRemove(false);
      await apply(next);
    },
  });
  const actionError = refresh.error ?? toggle.error ?? rename.error ?? signIn.error ?? remove.error;

  const now = Date.now();
  const state = accountState(account, now);
  const reauth = reauthInfo(account, now);
  const threads = account.pinnedThreadCount === 1 ? "1 thread" : `${account.pinnedThreadCount} threads`;

  return (
    <div className={`space-y-2 rounded-md border border-border px-3 py-3 ${account.enabled ? "" : "opacity-75"}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          {editing ? (
            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                if (!rename.isPending) rename.mutate();
              }}
            >
              <input
                aria-label={`Rename ${account.label}`}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                maxLength={80}
                className={`${inputClass} h-6 w-44`}
              />
              <Button size="xs" tone="primary" type="submit" disabled={rename.isPending}>
                Save
              </Button>
              <Button size="xs" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">{account.label}</span>
              {!account.managed ? <Badge tone="neutral">Default</Badge> : null}
              <Badge tone={STATE_TONE[state]}>{ACCOUNT_STATE_LABEL[state]}</Badge>
              <Badge tone="muted">{threads}</Badge>
            </div>
          )}
          <div className="truncate font-mono text-[11px] text-muted-foreground" title={account.fxHome}>
            {account.fxHomeDisplay}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            tone={reauth.needed ? "primary" : "outline"}
            disabled={flowActive || signIn.isPending}
            onClick={() => signIn.mutate()}
          >
            {account.signedIn ? "Re-authenticate" : "Sign in"}
          </Button>
          <Button size="xs" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
            {refresh.isPending ? "Checking…" : "Refresh"}
          </Button>
          <Button size="xs" disabled={toggle.isPending} onClick={() => toggle.mutate()}>
            {account.enabled ? "Disable" : "Enable"}
          </Button>
          {!editing ? (
            <Button size="xs" onClick={() => setEditing(true)}>
              Rename
            </Button>
          ) : null}
          {account.managed && !confirmRemove ? (
            <Button size="xs" tone="danger" onClick={() => setConfirmRemove(true)}>
              Remove
            </Button>
          ) : null}
        </div>
      </div>

      {confirmRemove ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2">
          <Note>Remove this account and delete its profile folder (sign-in and fx sessions)?</Note>
          <div className="flex shrink-0 gap-1.5">
            <Button size="xs" tone="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
              {remove.isPending ? "Removing…" : "Confirm remove"}
            </Button>
            <Button size="xs" onClick={() => setConfirmRemove(false)}>
              Keep
            </Button>
          </div>
        </div>
      ) : null}

      <div className="space-y-1 border-t border-border/60 pt-2">
        <Note tone={reauth.needed ? "warning" : "muted"}>{reauth.text}</Note>
        {state === "cooldown" && account.cooldownUntil !== null ? (
          <Note tone="warning">
            Rate-limited: new turns use other accounts until {formatClock(account.cooldownUntil)} (in{" "}
            {roughDuration(account.cooldownUntil - now)}).
          </Note>
        ) : null}
        {account.authMessage && (account.auth !== "ok" || !account.signedIn) ? (
          <Note tone={account.auth === "error" ? "muted" : "error"}>{account.authMessage}</Note>
        ) : null}
        {actionError ? <Note tone="error">{errorText(actionError)}</Note> : null}
      </div>
    </div>
  );
}

function FxSettings() {
  const api = useRpc<typeof appContract>();
  const client = useQueryClient();
  const apply = useApplyStatus();
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  const [adding, setAdding] = useState(false);
  const [newLabel, setNewLabel] = useState("");

  const statusQuery = useQuery<PoolStatus>({
    queryKey: queryKeys.status,
    queryFn: () => api.call("status", {}),
  });

  useRealtime(POOL_CHANGED_CHANNEL, () => refreshQuery(client, queryKeys.status));
  useEffect(() => {
    const previous = previousConnection.current;
    previousConnection.current = connection;
    if (previous !== "connected" && connection === "connected") refreshQuery(client, queryKeys.status);
  }, [connection, client]);

  const refreshAll = useMutation({
    mutationFn: () => api.call("refreshStatus", {}),
    onSuccess: (next) => apply(next),
  });
  const add = useMutation({
    mutationFn: () => api.call("addAccount", { label: newLabel.trim(), signIn: true }),
    onSuccess: async (next) => {
      setAdding(false);
      setNewLabel("");
      await apply(next);
    },
  });

  if (statusQuery.isPending) return <Note>Loading fx accounts…</Note>;
  if (statusQuery.isError) return <Note tone="error">{errorText(statusQuery.error)}</Note>;
  const data = statusQuery.data;
  if (!data.installed) {
    return (
      <Note>
        <code>fx</code> is not installed on this server.{" "}
        <a href={INSTALL_URL} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2">
          Install fx
        </a>
      </Note>
    );
  }

  const flow = data.flow;
  const now = Date.now();
  const ready = data.accounts.filter((a) => accountState(a, now) === "ready").length;
  const noun = data.accounts.length === 1 ? "account" : "accounts";

  return (
    <div className="space-y-3 border-t border-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm text-foreground">
          {data.accounts.length} {noun} · {ready} ready
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button disabled={refreshAll.isPending} onClick={() => refreshAll.mutate()}>
            {refreshAll.isPending ? "Checking…" : "Refresh all"}
          </Button>
          {!adding ? (
            <Button tone="primary" disabled={Boolean(flow?.active)} onClick={() => setAdding(true)}>
              Add account
            </Button>
          ) : null}
        </div>
      </div>

      {adding && !flow?.active ? (
        <form
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/20 px-3 py-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!add.isPending) add.mutate();
          }}
        >
          <input
            aria-label="Account label"
            value={newLabel}
            onChange={(event) => setNewLabel(event.target.value)}
            placeholder="Label, e.g. AI 2"
            maxLength={80}
            className={`${inputClass} min-w-[200px] flex-1`}
          />
          <Button tone="primary" type="submit" disabled={add.isPending}>
            {add.isPending ? "Starting…" : "Add & sign in"}
          </Button>
          <Button
            onClick={() => {
              setAdding(false);
              setNewLabel("");
            }}
          >
            Cancel
          </Button>
        </form>
      ) : null}

      {flow?.active ? <FlowPanel key={flow.id} flow={flow} /> : null}
      {flow && !flow.active && flow.message ? (
        <Note tone={flow.phase === "failed" ? "error" : "success"}>{flow.message}</Note>
      ) : null}
      {add.isError ? <Note tone="error">{errorText(add.error)}</Note> : null}
      {refreshAll.isError ? <Note tone="error">{errorText(refreshAll.error)}</Note> : null}

      <div className="space-y-2">
        {data.accounts.map((account) => (
          <AccountCard key={account.id} account={account} flowActive={Boolean(flow?.active)} />
        ))}
      </div>

      <Note>
        Routes BB&apos;s built-in fx agent (<code>acp-fx</code>): each thread sticks to one account, new threads
        alternate, and a rate-limited account is skipped until it recovers. No <code>customAgents</code> entry is
        needed. Google&apos;s sign-in lasts 7 days, so re-authenticate when an account asks.
      </Note>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "accounts",
    title: "Accounts",
    description: "Pool Google AI Ultra accounts for fx, with per-thread routing and rate-limit failover.",
    component: () => (
      <QueryClientProvider client={queryClient}>
        <FxSettings />
      </QueryClientProvider>
    ),
  });
});
