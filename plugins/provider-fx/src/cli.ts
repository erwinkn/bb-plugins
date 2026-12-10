import { PluginCliError, cliCommand, defineCli, type PluginCliRegistration } from "@get-bb/plugin-sdk";
import { ACCOUNT_STATE_LABEL, accountState, formatClock, reauthInfo } from "./account-state.js";
import type { AccountSummary, PoolStatus, SignInFlow } from "./contract.js";
import { DEFAULT_ACCOUNT_ID, type FxPool, type StoredAccount } from "./pool.js";

const json = { type: "boolean", description: "Emit machine-readable JSON" } as const;
const ok = (stdout: string) => ({ exitCode: 0, stdout: stdout.endsWith("\n") ? stdout : `${stdout}\n` });
const okJson = (value: unknown) => ok(JSON.stringify(value, null, 2));

function resolveOrThrow(pool: FxPool, identifier: string): StoredAccount {
  let account: StoredAccount | null;
  try {
    account = pool.resolveAccount(identifier);
  } catch (error) {
    throw new PluginCliError(error instanceof Error ? error.message : String(error), {
      code: "ambiguous_account",
      hint: "Run `bb fx status` to see account ids.",
    });
  }
  if (!account) {
    throw new PluginCliError(`No fx account matches "${identifier}".`, {
      code: "account_not_found",
      hint: "Run `bb fx status` to see account ids.",
    });
  }
  return account;
}

function stateText(account: AccountSummary, now: number): string {
  const state = accountState(account, now);
  if (state === "cooldown" && account.cooldownUntil !== null) {
    return `Cooldown until ${formatClock(account.cooldownUntil)}`;
  }
  return ACCOUNT_STATE_LABEL[state];
}

export function renderStatus(status: PoolStatus, now: number): string {
  const lines: string[] = [];
  if (!status.installed) lines.push("Warning: fx is not installed on this server.", "");
  lines.push(["ID", "LABEL", "STATE", "SIGN-IN", "THREADS", "FX_HOME"].join("\t"));
  for (const account of status.accounts) {
    lines.push(
      [
        account.id,
        account.label,
        stateText(account, now),
        reauthInfo(account, now).text,
        String(account.pinnedThreadCount),
        account.fxHomeDisplay,
      ].join("\t"),
    );
    if (account.authMessage && !account.signedIn) lines.push(`\t↳ ${account.authMessage}`);
  }
  return lines.join("\n");
}

/** POSIX single-quotes a path shown in a shell command, when it needs it. */
function shellQuote(value: string): string {
  return /^[\w./~-]+$/u.test(value) ? value : `'${value.replace(/'/gu, "'\\''")}'`;
}

/** Turns a flow into CLI output; a failed sign-in becomes a non-zero exit. */
function flowResult(flow: SignInFlow | null, account: StoredAccount) {
  if (flow?.phase === "failed") {
    throw new PluginCliError(flow.message ?? "Google sign-in failed.", {
      code: "sign_in_failed",
      hint: `Start again with \`bb fx login ${account.id}\`.`,
    });
  }
  return ok(renderFlow(flow, account));
}

function renderFlow(flow: SignInFlow | null, account: StoredAccount): string {
  if (!flow) return `No sign-in is running for ${account.label}.`;
  if (!flow.active) return flow.message ?? (flow.phase === "succeeded" ? "Signed in." : "Sign-in failed.");
  if (flow.phase !== "waiting" || !flow.authorizationUrl) {
    return `${flow.message ?? "Working…"}\nRun \`bb fx status\` to see how it ended.`;
  }
  return [
    `Sign ${account.label} (${account.id}) in with Google:`,
    "",
    `  1. Open ${flow.authorizationUrl}`,
    "  2. If the browser ends on a 127.0.0.1 page that does not load, copy its full address and run:",
    `       bb fx login ${account.id} --callback '<address>'`,
    "     (or pipe it in with --callback-stdin)",
    "",
    "Or finish in Settings → fx, or in a terminal on this machine:",
    `  FX_HOME=${shellQuote(account.fxHome)} FX_DISABLE_KEYCHAIN=1 fx login google`,
  ].join("\n");
}

export function createFxCli(pool: FxPool, now: () => number = () => Date.now()): PluginCliRegistration {
  return defineCli({
    name: "fx",
    summary: "Pool Google AI Ultra accounts for the fx agent (acp-fx)",
    commands: {
      status: cliCommand({
        summary: "List fx accounts, their sign-in age, cooldowns and pinned threads",
        aliases: ["list"],
        options: { json },
        async run(input) {
          const status = await pool.status();
          return input.options.json ? okJson(status) : ok(renderStatus(status, now()));
        },
      }),

      add: cliCommand({
        summary: "Add an account with its own isolated FX_HOME, then start its Google sign-in",
        positionals: [{ name: "label", description: "Label, e.g. \"AI 2\"", required: false }],
        options: { json },
        async run(input) {
          const added = await pool.createAccount(input.positionals.label ?? "");
          let status: PoolStatus;
          try {
            status = await pool.signInStart({ accountId: added.id });
          } catch (error) {
            throw new PluginCliError(error instanceof Error ? error.message : String(error), {
              code: "sign_in_failed",
              hint: `${added.label} (${added.id}) was added; sign it in with \`bb fx login ${added.id}\`.`,
            });
          }
          if (input.options.json) {
            return { ...okJson({ accountId: added.id, ...status }), exitCode: status.flow?.phase === "failed" ? 1 : 0 };
          }
          if (status.flow?.phase === "failed") return flowResult(status.flow, added);
          return ok(`Added ${added.label} (${added.id}).\n\n${renderFlow(status.flow, added)}`);
        },
      }),

      login: cliCommand({
        summary: "Start (or finish, with --callback) the Google sign-in of an account",
        positionals: [
          { name: "account", description: `Account id or label (default: ${DEFAULT_ACCOUNT_ID})`, required: false },
        ],
        options: {
          callback: {
            type: "string",
            description: "The http://127.0.0.1:…/oauth2callback?… address the browser ended on",
            stdin: true,
          },
          json,
        },
        async run(input) {
          const account = resolveOrThrow(pool, input.positionals.account ?? DEFAULT_ACCOUNT_ID);
          const callback = input.options.callback;
          let status: PoolStatus;
          if (callback !== undefined) {
            const current = (await pool.status()).flow;
            if (!current?.active || current.accountId !== account.id) {
              throw new PluginCliError(`No sign-in is running for ${account.label}.`, {
                code: "no_sign_in",
                hint: `Start one with \`bb fx login ${account.id}\`.`,
              });
            }
            try {
              status = await pool.signInSubmit(current.id, callback);
            } catch (error) {
              throw new PluginCliError(error instanceof Error ? error.message : String(error), {
                code: "invalid_value",
              });
            }
          } else {
            status = await pool.signInStart({ accountId: account.id });
          }
          if (input.options.json) {
            return { ...okJson(status), exitCode: status.flow?.phase === "failed" ? 1 : 0 };
          }
          return flowResult(status.flow, account);
        },
      }),

      refresh: cliCommand({
        summary: "Re-check sign-in state with `fx status --json` (one account, or all enabled)",
        positionals: [{ name: "account", description: "Account id or label", required: false }],
        options: { json },
        async run(input, ctx) {
          const ref = input.positionals.account;
          const status = await pool.refreshStatus({
            accountId: ref ? resolveOrThrow(pool, ref).id : undefined,
            signal: ctx.signal,
          });
          return input.options.json ? okJson(status) : ok(renderStatus(status, now()));
        },
      }),

      enable: cliCommand({
        summary: "Route new threads to an account again",
        positionals: [{ name: "account", description: "Account id or label", required: true }],
        async run(input) {
          const account = resolveOrThrow(pool, input.positionals.account);
          await pool.updateAccount({ accountId: account.id, enabled: true });
          return ok(`Enabled ${account.label} (${account.id}).`);
        },
      }),

      disable: cliCommand({
        summary: "Stop routing threads to an account; its threads move on their next turn",
        positionals: [{ name: "account", description: "Account id or label", required: true }],
        async run(input) {
          const account = resolveOrThrow(pool, input.positionals.account);
          await pool.updateAccount({ accountId: account.id, enabled: false });
          return ok(`Disabled ${account.label} (${account.id}).`);
        },
      }),

      remove: cliCommand({
        summary: "Remove an added account and delete its profile (the default ~/.fx account can only be disabled)",
        positionals: [{ name: "account", description: "Account id or label", required: true }],
        options: { json },
        async run(input) {
          const account = resolveOrThrow(pool, input.positionals.account);
          try {
            await pool.removeAccount(account.id);
          } catch (error) {
            throw new PluginCliError(error instanceof Error ? error.message : String(error), {
              code: "invalid_value",
              hint: `Run \`bb fx disable ${account.id}\` instead.`,
            });
          }
          if (input.options.json) return okJson({ ok: true, removedId: account.id });
          return ok(`Removed ${account.label} (${account.id}) and deleted ${account.fxHome}.`);
        },
      }),
    },
  });
}
