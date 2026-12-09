import { PluginCliError, cliCommand, defineCli, type PluginCliRegistration } from "@get-bb/plugin-sdk";
import type { AccountSummary, UsageWindow } from "./contract.js";
import type { AntigravityPool } from "./pool.js";

function formatRemaining(window: UsageWindow | undefined): string {
  if (!window) return "—";
  const remaining = Math.max(0, Math.min(100, Math.round(100 - window.usedPercent)));
  return `${remaining}%`;
}

function formatResetShort(iso: string | null, now: number): string {
  if (!iso) return "unused";
  const ms = Date.parse(iso) - now;
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function accountStateLabel(account: AccountSummary): string {
  const tags: string[] = [];
  if (!account.managed) tags.push("default");
  if (!account.enabled) tags.push("disabled");
  else if (!account.signedIn) tags.push("signed-out");
  else if (account.usage?.status === "expired") tags.push("expired");
  else if (account.exhausted) tags.push("exhausted");
  else tags.push("ready");
  return tags.join(",");
}

function resolveOrThrow(pool: AntigravityPool, identifier: string) {
  let account;
  try {
    account = pool.resolveAccountByIdentifier(identifier);
  } catch (error) {
    throw new PluginCliError(error instanceof Error ? error.message : String(error), {
      code: "ambiguous_account",
      hint: "Run `bb antigravity list` to inspect account IDs.",
    });
  }
  if (!account) {
    throw new PluginCliError(`No Antigravity account matches "${identifier}".`, {
      code: "account_not_found",
      hint: "Run `bb antigravity list` to see available accounts.",
    });
  }
  return account;
}

function renderAccountsTable(accounts: readonly AccountSummary[]): string {
  if (accounts.length === 0) {
    return "No Antigravity accounts registered. Add one in Settings → Antigravity.\n";
  }
  const lines = [
    "ID\tLABEL\tEMAIL\tSTATE\tGEMINI 5H\tGEMINI 7D\tTHREADS",
  ];
  for (const account of accounts) {
    const windows = account.usage?.status === "ok" ? account.usage.windows : [];
    const g5h = windows.find((w) => w.group === "gemini" && w.kind === "five-hour");
    const g7d = windows.find((w) => w.group === "gemini" && w.kind === "weekly");
    lines.push(
      [
        account.id,
        account.label,
        account.email ?? "—",
        accountStateLabel(account),
        formatRemaining(g5h),
        formatRemaining(g7d),
        String(account.pinnedThreadCount),
      ].join("\t"),
    );
  }
  return `${lines.join("\n")}\n`;
}

function renderUsageDetails(accounts: readonly AccountSummary[], now: number): string {
  if (accounts.length === 0) {
    return "No Antigravity accounts registered.\n";
  }
  const blocks: string[] = [];
  for (const account of accounts) {
    const header = `${account.label} (${account.id}${account.email ? `, ${account.email}` : ""}) [${accountStateLabel(account)}]`;
    const usage = account.usage;
    if (!usage) {
      blocks.push(`${header}\n  usage: not checked yet (run with --refresh)`);
      continue;
    }
    if (usage.status !== "ok") {
      const detail = usage.status === "error" ? `error: ${usage.message}` : usage.status;
      const verify =
        usage.status === "error" && usage.verificationUrl
          ? `\n    verify: ${usage.verificationUrl}`
          : "";
      blocks.push(`${header}\n  usage: ${detail}${verify}`);
      continue;
    }
    const windowLines = usage.windows.map((w) => {
      const used = Math.max(0, Math.min(100, Math.round(w.usedPercent)));
      const remaining = 100 - used;
      return `  ${w.label}: ${remaining}% remaining (${used}% used, resets ${formatResetShort(w.resetsAt, now)})`;
    });
    blocks.push(
      windowLines.length > 0 ? `${header}\n${windowLines.join("\n")}` : `${header}\n  no quota windows`,
    );
  }
  return `${blocks.join("\n\n")}\n`;
}

export function createAntigravityCli(
  pool: AntigravityPool,
  now: () => number = () => Date.now(),
): PluginCliRegistration {
  return defineCli({
    name: "antigravity",
    summary: "Manage pooled Google Antigravity accounts and per-thread routing",
    commands: {
      status: cliCommand({
        summary: "List pooled Antigravity accounts, quota remaining, and pinned threads",
        aliases: ["list"],
        options: {
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input) {
          const state = await pool.status();
          if (input.options.json) {
            return { exitCode: 0, stdout: `${JSON.stringify(state, null, 2)}\n` };
          }
          const prefix = state.installed ? "" : "Warning: `agy` is not installed on this server.\n";
          return { exitCode: 0, stdout: `${prefix}${renderAccountsTable(state.accounts)}` };
        },
      }),

      usage: cliCommand({
        summary: "Show detailed usage windows across Antigravity accounts",
        options: {
          refresh: { type: "boolean", description: "Force a fresh `agy usage --json` poll for enabled accounts" },
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input, ctx) {
          const state = input.options.refresh
            ? await pool.refreshUsage({ force: true, signal: ctx.signal })
            : await pool.status();
          if (input.options.json) {
            return { exitCode: 0, stdout: `${JSON.stringify(state.accounts, null, 2)}\n` };
          }
          return { exitCode: 0, stdout: renderUsageDetails(state.accounts, now()) };
        },
      }),

      enable: cliCommand({
        summary: "Enable an Antigravity account for per-thread routing",
        positionals: [{ name: "account", description: "Account ID, email, or label", required: true }],
        options: {
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input) {
          const target = resolveOrThrow(pool, input.positionals.account);
          const next = await pool.updateAccount({ accountId: target.id, enabled: true });
          if (input.options.json) {
            return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, accountId: target.id, enabled: true, accounts: next.accounts }, null, 2)}\n` };
          }
          return { exitCode: 0, stdout: `Enabled Antigravity account ${target.label} (${target.id}).\n` };
        },
      }),

      disable: cliCommand({
        summary: "Disable an Antigravity account so new turns route elsewhere",
        positionals: [{ name: "account", description: "Account ID, email, or label", required: true }],
        options: {
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input) {
          const target = resolveOrThrow(pool, input.positionals.account);
          const next = await pool.updateAccount({ accountId: target.id, enabled: false });
          if (input.options.json) {
            return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, accountId: target.id, enabled: false, accounts: next.accounts }, null, 2)}\n` };
          }
          return { exitCode: 0, stdout: `Disabled Antigravity account ${target.label} (${target.id}).\n` };
        },
      }),

      remove: cliCommand({
        summary: "Remove an account from the pool (keeps ~/.gemini/antigravity-cli on disk for the default account)",
        positionals: [{ name: "account", description: "Account ID, email, or label", required: true }],
        options: {
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input) {
          const target = resolveOrThrow(pool, input.positionals.account);
          await pool.removeAccount(target.id);
          if (input.options.json) {
            return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, removedId: target.id, managed: target.managed }, null, 2)}\n` };
          }
          const detail = target.managed
            ? "and deleted its isolated profile directory"
            : "(~/.gemini/antigravity-cli was kept on disk)";
          return { exitCode: 0, stdout: `Removed Antigravity account ${target.label} (${target.id}) ${detail}.\n` };
        },
      }),

      pin: cliCommand({
        summary: "Inspect or override which Antigravity account a thread is pinned to",
        positionals: [
          { name: "threadId", description: "BB thread ID (e.g. thr_...)", required: true },
          { name: "account", description: "Account ID, email, or label (omit to inspect)", required: false },
        ],
        options: {
          json: { type: "boolean", description: "Emit machine-readable JSON" },
        },
        async run(input) {
          const threadId = input.positionals.threadId.trim();
          if (!threadId) {
            throw new PluginCliError("Thread ID must not be empty.", {
              code: "invalid_value",
              hint: "Pass a BB thread ID, e.g. `bb antigravity pin thr_abc123`.",
            });
          }
          const targetRef = input.positionals.account;
          if (!targetRef) {
            const pinnedId = pool.getPinnedAccountId(threadId);
            const account = pinnedId ? pool.getStoredAccount(pinnedId) ?? null : null;
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: `${JSON.stringify({ threadId, accountId: pinnedId, account: account ? { id: account.id, label: account.label, email: account.email } : null }, null, 2)}\n`,
              };
            }
            if (!pinnedId) {
              return { exitCode: 0, stdout: `Thread ${threadId} is not pinned to an Antigravity account.\n` };
            }
            const desc = account
              ? `${account.label} (${account.id}${account.email ? `, ${account.email}` : ""})`
              : `${pinnedId} (removed)`;
            return { exitCode: 0, stdout: `Thread ${threadId} is pinned to ${desc}.\n` };
          }

          const target = resolveOrThrow(pool, targetRef);
          await pool.pinThread(threadId, target.id);
          if (input.options.json) {
            return {
              exitCode: 0,
              stdout: `${JSON.stringify({ ok: true, threadId, accountId: target.id, label: target.label, email: target.email }, null, 2)}\n`,
            };
          }
          return {
            exitCode: 0,
            stdout: `Pinned thread ${threadId} to ${target.label} (${target.id}).\n`,
          };
        },
      }),
    },
  });
}
