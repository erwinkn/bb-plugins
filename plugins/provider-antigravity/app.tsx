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
import {
  definePluginApp,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type {
  AccountSummary,
  appContract,
  PoolStatus,
  SignInFlow,
  UsageWindow,
} from "./src/contract";

const INSTALL_URL = "https://antigravity.google/docs/cli";
const POOL_CHANGED_CHANNEL = "antigravity:changed";
const SIGNAL_DEBOUNCE_MS = 200;

const queryKeys = {
  status: ["antigravity-pool-status"] as const,
};

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: 1, networkMode: "always" },
    mutations: { networkMode: "always" },
  },
});

const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Coalesces realtime change signals for `queryKey` without cancelling an
 * in-flight fetch (matching `plugins/sidebar/lib/query.ts`). If a read is
 * already running, lets it finish and schedules one trailing refetch.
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
            .then(() =>
              client.invalidateQueries({ queryKey: query.queryKey, exact: true }, options),
            );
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
  const sizes = {
    sm: "h-7 px-2.5 text-xs",
    xs: "h-6 px-2 text-[11px]",
  };
  return (
    <button
      type="button"
      className={`inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 ${sizes[size]} ${tones[tone]} ${className}`}
      {...props}
    />
  );
}

function Badge({
  tone = "neutral",
  children,
}: {
  tone?: "neutral" | "muted" | "warning" | "danger";
  children: ReactNode;
}) {
  const styles = {
    neutral: "border-border bg-muted/60 text-foreground",
    muted: "border-border bg-transparent text-muted-foreground",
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

function Note({
  tone = "muted",
  children,
}: {
  tone?: "muted" | "error" | "success";
  children: ReactNode;
}) {
  const color =
    tone === "error"
      ? "text-destructive-text"
      : tone === "success"
        ? "text-foreground"
        : "text-muted-foreground";
  return <p className={`text-xs leading-snug ${color}`}>{children}</p>;
}

function formatReset(iso: string | null): string {
  if (!iso) return "unused";
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "resets soon";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `resets in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `resets in ${hours}h ${mins % 60}m`;
  return `resets in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function useApplyPoolStatus() {
  const client = useQueryClient();
  return async (next: PoolStatus) => {
    await client.cancelQueries({ queryKey: queryKeys.status });
    client.setQueryData(queryKeys.status, next);
  };
}

function FlowPanel({ flow }: { flow: SignInFlow }) {
  const api = useRpc<typeof appContract>();
  const apply = useApplyPoolStatus();
  const [response, setResponse] = useState("");
  const submit = useMutation({
    mutationFn: () => api.call("signInSubmit", { flowId: flow.id, response }),
    onSuccess: (next) => apply(next),
  });
  const cancel = useMutation({
    mutationFn: () => api.call("signInCancel", { flowId: flow.id }),
    onSuccess: (next) => apply(next),
  });

  const heading =
    flow.mode === "reauth"
      ? `Re-authenticate ${flow.label ?? flow.accountId}`
      : flow.label
        ? `Add account “${flow.label}”`
        : "Add Google account";

  if (flow.phase !== "waiting" || !flow.authorizationUrl) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/20 px-3 py-2.5">
        <div className="space-y-0.5">
          <div className="text-xs font-medium text-foreground">{heading}</div>
          <Note>{flow.message ?? "Working…"}</Note>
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
      <div className="flex items-center justify-between gap-3">
        <Note>1. Open Google&apos;s sign-in page and choose the account to add.</Note>
        <a
          href={flow.authorizationUrl}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex h-7 shrink-0 items-center rounded-md bg-foreground px-2.5 text-xs font-medium text-background hover:bg-foreground/90"
        >
          Open sign-in page ↗
        </a>
      </div>
      <form
        className="space-y-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (submit.isPending || response.trim() === "") return;
          submit.mutate();
        }}
      >
        <Note>2. Paste the authorization code (or the Antigravity callback URL).</Note>
        <div className="flex items-center gap-2">
          <input
            aria-label="Authorization code"
            autoComplete="off"
            spellCheck={false}
            value={response}
            onChange={(event) => setResponse(event.target.value)}
            placeholder="Authorization code or callback URL"
            className="h-7 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 font-mono text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          <Button tone="primary" type="submit" disabled={submit.isPending || response.trim() === ""}>
            {submit.isPending ? "Signing in…" : "Sign in"}
          </Button>
          <Button disabled={cancel.isPending} onClick={() => cancel.mutate()}>
            Cancel
          </Button>
        </div>
        {submit.isError ? <Note tone="error">{errorText(submit.error)}</Note> : null}
        {cancel.isError ? <Note tone="error">{errorText(cancel.error)}</Note> : null}
      </form>
    </div>
  );
}

/** `url` when it is an absolute http(s) URL, so a bad value never becomes a link. */
function safeHttpUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

const COPIED_FEEDBACK_MS = 1_500;

function VerificationBox({
  url,
  email,
  refreshing,
  onRefresh,
}: {
  url: string;
  email: string | null;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  // "manual" shows the link in a selectable field when the clipboard is unavailable.
  const [copy, setCopy] = useState<"idle" | "copied" | "manual">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copyLink = async () => {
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
    <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-2.5 py-2">
      <Note>
        Google needs to verify this account once before Antigravity can use it. Open the link in a
        browser signed in to{" "}
        {email ? <span className="text-foreground">{email}</span> : "this account"}, or copy it
        into that browser profile so it doesn&apos;t open under another Google login.
      </Note>
      <div className="flex flex-wrap items-center gap-1.5">
        <a
          href={url}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex h-6 items-center rounded-md bg-foreground px-2 text-[11px] font-medium text-background hover:bg-foreground/90"
        >
          Open verification ↗
        </a>
        <Button size="xs" onClick={() => void copyLink()}>
          {copy === "copied" ? "Copied" : "Copy link"}
        </Button>
        <Button size="xs" tone="ghost" disabled={refreshing} onClick={onRefresh}>
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
      {copy === "manual" ? (
        <input
          aria-label="Verification link"
          readOnly
          value={url}
          onFocus={(event) => event.currentTarget.select()}
          className="h-6 w-full rounded-md border border-input bg-transparent px-2 font-mono text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        />
      ) : null}
    </div>
  );
}

function UsageBar({ window: w }: { window: UsageWindow }) {
  const pct = Math.max(0, Math.min(100, Math.round(w.usedPercent)));
  const isFull = pct >= 99;
  const barColor = isFull ? "bg-destructive" : pct >= 80 ? "bg-amber-500" : "bg-foreground";
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-foreground">{w.label}</span>
        <span className={isFull ? "text-destructive-text" : "text-muted-foreground"}>
          {pct}% used · {formatReset(w.resetsAt)}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div className={`h-full rounded-full transition-all ${barColor}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function AccountCard({
  account,
  flowActive,
}: {
  account: AccountSummary;
  flowActive: boolean;
}) {
  const api = useRpc<typeof appContract>();
  const apply = useApplyPoolStatus();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [editingLabel, setEditingLabel] = useState(false);
  const [draftLabel, setDraftLabel] = useState(account.label);

  useEffect(() => {
    if (!editingLabel) setDraftLabel(account.label);
  }, [account.label, editingLabel]);

  const refresh = useMutation({
    mutationFn: () => api.call("refreshUsage", { accountId: account.id, force: true }),
    onSuccess: (next) => apply(next),
  });
  const toggleEnabled = useMutation({
    mutationFn: () => api.call("updateAccount", { accountId: account.id, enabled: !account.enabled }),
    onSuccess: (next) => apply(next),
  });
  const saveLabel = useMutation({
    mutationFn: () => api.call("updateAccount", { accountId: account.id, label: draftLabel }),
    onSuccess: async (next) => {
      setEditingLabel(false);
      await apply(next);
    },
  });
  const reauth = useMutation({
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

  const actionError =
    refresh.error ?? toggleEnabled.error ?? saveLabel.error ?? reauth.error ?? remove.error;

  const usage = account.usage;
  const verificationUrl = usage?.status === "error" ? safeHttpUrl(usage.verificationUrl) : null;
  const threadText =
    account.pinnedThreadCount === 1
      ? "1 thread"
      : `${account.pinnedThreadCount} threads`;

  return (
    <div
      className={`space-y-2.5 rounded-md border border-border px-3 py-3 ${
        account.enabled ? "" : "opacity-75"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          {editingLabel ? (
            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                if (saveLabel.isPending) return;
                saveLabel.mutate();
              }}
            >
              <input
                aria-label={`Rename ${account.label}`}
                value={draftLabel}
                onChange={(event) => setDraftLabel(event.target.value)}
                maxLength={80}
                className="h-6 w-44 rounded-md border border-input bg-transparent px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              <Button size="xs" tone="primary" type="submit" disabled={saveLabel.isPending}>
                Save
              </Button>
              <Button size="xs" onClick={() => setEditingLabel(false)}>
                Cancel
              </Button>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">
                {account.label || account.email || account.id}
              </span>
              {!account.managed ? <Badge tone="neutral">Default</Badge> : null}
              {!account.enabled ? <Badge tone="muted">Disabled</Badge> : null}
              {!account.signedIn ? (
                <Badge tone="danger">Signed out</Badge>
              ) : usage?.status === "expired" ? (
                <Badge tone="danger">Expired</Badge>
              ) : account.exhausted ? (
                <Badge tone="warning">Exhausted</Badge>
              ) : null}
              <Badge tone="muted">{threadText}</Badge>
            </div>
          )}
          {account.email && account.email !== account.label ? (
            <div className="truncate text-xs text-muted-foreground">{account.email}</div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs"
            disabled={refresh.isPending || !account.signedIn}
            onClick={() => refresh.mutate()}
          >
            {refresh.isPending ? "Refreshing…" : "Refresh"}
          </Button>
          <Button
            size="xs"
            disabled={toggleEnabled.isPending}
            onClick={() => toggleEnabled.mutate()}
          >
            {account.enabled ? "Disable" : "Enable"}
          </Button>
          {!editingLabel ? (
            <Button size="xs" onClick={() => setEditingLabel(true)}>
              Rename
            </Button>
          ) : null}
          <Button
            size="xs"
            disabled={flowActive || reauth.isPending}
            onClick={() => reauth.mutate()}
          >
            Re-authenticate
          </Button>
          {!confirmRemove ? (
            <Button size="xs" tone="danger" onClick={() => setConfirmRemove(true)}>
              Remove
            </Button>
          ) : null}
        </div>
      </div>

      {confirmRemove ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2">
          <Note>
            {account.managed
              ? "Remove this account and delete its isolated profile directory?"
              : "Unlink this default account from the pool? Your files in ~/.gemini/antigravity-cli on disk will be kept."}
          </Note>
          <div className="flex shrink-0 gap-1.5">
            <Button
              size="xs"
              tone="danger"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {remove.isPending ? "Removing…" : "Confirm remove"}
            </Button>
            <Button size="xs" onClick={() => setConfirmRemove(false)}>
              Keep
            </Button>
          </div>
        </div>
      ) : null}

      {actionError ? <Note tone="error">{errorText(actionError)}</Note> : null}

      <div className="border-t border-border/60 pt-2">
        {!account.signedIn ? (
          <Note tone="error">Not signed in. Click Re-authenticate to sign in with Google.</Note>
        ) : usage === null ? (
          <Note>Quota not checked yet. Click Refresh to check limits.</Note>
        ) : usage.status === "ok" ? (
          usage.windows.length > 0 ? (
            <div className="space-y-2">
              {usage.windows.map((w) => (
                <UsageBar key={w.id} window={w} />
              ))}
            </div>
          ) : (
            <Note>No active quota windows reported.</Note>
          )
        ) : usage.status === "expired" ? (
          <Note tone="error">Sign-in expired. Click Re-authenticate to sign in again.</Note>
        ) : usage.status === "error" ? (
          <div className="space-y-2">
            <Note tone="error">{usage.message}</Note>
            {verificationUrl ? (
              <VerificationBox
                url={verificationUrl}
                email={account.email}
                refreshing={refresh.isPending}
                onRefresh={() => refresh.mutate()}
              />
            ) : null}
          </div>
        ) : usage.status === "not_installed" ? (
          <Note tone="error">agy CLI is not installed on this server.</Note>
        ) : (
          <Note tone="error">Not authenticated.</Note>
        )}
      </div>
    </div>
  );
}

function AntigravitySettings() {
  const api = useRpc<typeof appContract>();
  const client = useQueryClient();
  const apply = useApplyPoolStatus();
  const connectionState = useRealtimeConnectionState();
  const previousConnection = useRef(connectionState);
  const [addingOpen, setAddingOpen] = useState(false);
  const [newLabel, setNewLabel] = useState("");

  const statusQuery = useQuery<PoolStatus>({
    queryKey: queryKeys.status,
    queryFn: () => api.call("status", {}),
  });

  useRealtime(POOL_CHANGED_CHANNEL, () => {
    refreshQuery(client, queryKeys.status);
  });

  useEffect(() => {
    const prev = previousConnection.current;
    previousConnection.current = connectionState;
    if (prev !== "connected" && connectionState === "connected") {
      refreshQuery(client, queryKeys.status);
    }
  }, [connectionState, client]);

  const refreshAll = useMutation({
    mutationFn: () => api.call("refreshUsage", { force: true }),
    onSuccess: (next) => apply(next),
  });

  const startAdd = useMutation({
    mutationFn: () =>
      api.call(
        "signInStart",
        newLabel.trim() ? { label: newLabel.trim() } : {},
      ),
    onSuccess: async (next) => {
      setAddingOpen(false);
      setNewLabel("");
      await apply(next);
    },
  });

  if (statusQuery.isPending) return <Note>Loading Antigravity accounts…</Note>;
  if (statusQuery.isError) return <Note tone="error">{errorText(statusQuery.error)}</Note>;

  const data = statusQuery.data;
  if (!data.installed) {
    return (
      <Note>
        <code>agy</code> is not installed on this server.{" "}
        <a
          href={INSTALL_URL}
          target="_blank"
          rel="noreferrer noopener"
          className="underline underline-offset-2"
        >
          Install Antigravity CLI
        </a>
      </Note>
    );
  }

  const flow = data.flow;
  const activeCount = data.accounts.filter(
    (a) =>
      a.enabled &&
      a.signedIn &&
      !a.exhausted &&
      a.usage?.status !== "expired" &&
      a.usage?.status !== "unauthenticated",
  ).length;
  const summaryText =
    data.accounts.length === 0
      ? "No accounts in pool"
      : `${data.accounts.length} ${data.accounts.length === 1 ? "account" : "accounts"} · ${activeCount} ready`;

  return (
    <div className="space-y-3 border-t border-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm text-foreground">{summaryText}</div>
        <div className="flex shrink-0 items-center gap-2">
          {data.accounts.length > 0 ? (
            <Button
              disabled={refreshAll.isPending}
              onClick={() => refreshAll.mutate()}
            >
              {refreshAll.isPending ? "Refreshing…" : "Refresh all"}
            </Button>
          ) : null}
          {!flow?.active && !addingOpen ? (
            <Button tone="primary" onClick={() => setAddingOpen(true)}>
              Add account
            </Button>
          ) : null}
        </div>
      </div>

      {addingOpen && !flow?.active ? (
        <form
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/20 px-3 py-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (startAdd.isPending) return;
            startAdd.mutate();
          }}
        >
          <input
            aria-label="Account label (optional)"
            value={newLabel}
            onChange={(event) => setNewLabel(event.target.value)}
            placeholder="Label (optional, e.g. Work or Ultra #2)"
            maxLength={80}
            className="h-7 min-w-[200px] flex-1 rounded-md border border-input bg-transparent px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          <Button tone="primary" type="submit" disabled={startAdd.isPending}>
            {startAdd.isPending ? "Starting…" : "Continue with Google"}
          </Button>
          <Button
            onClick={() => {
              setAddingOpen(false);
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
      {startAdd.isError ? <Note tone="error">{errorText(startAdd.error)}</Note> : null}
      {refreshAll.isError ? <Note tone="error">{errorText(refreshAll.error)}</Note> : null}

      {data.accounts.length === 0 ? (
        <div className="rounded-md border border-dashed border-border px-3 py-4 text-center">
          <Note>
            Add a Google account to route Antigravity threads across pooled quotas and report
            limits in Provider Usage.
          </Note>
        </div>
      ) : (
        <div className="space-y-2.5">
          {data.accounts.map((account) => (
            <AccountCard
              key={account.id}
              account={account}
              flowActive={Boolean(flow?.active)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "account",
    title: "Accounts & usage",
    description:
      "Pool multiple Google Antigravity accounts with per-thread quota-aware routing and Provider Usage reporting.",
    component: () => (
      <QueryClientProvider client={queryClient}>
        <AntigravitySettings />
      </QueryClientProvider>
    ),
  });
});
