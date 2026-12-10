# fx account pool

Pools several personal Google AI Ultra accounts for
[fx](https://fx.sh/docs), which BB 0.51.0 ships as the built-in ACP agent
`acp-fx` (`fx acp`). The plugin doesn't register a provider. It only tells
BB which `FX_HOME` each fx thread starts with, so no `provider-acp`
`customAgents` entry is needed. An entry with id `fx` would replace the
shipped agent.

## How it works

- **One profile per account.** fx keeps its settings, credentials and
  sessions under `FX_HOME`, and `FX_DISABLE_KEYCHAIN=1` keeps credentials in
  files there. `~/.fx` becomes the `default` account, used in place. Added
  accounts get `0700` folders under the plugin's data directory, with
  `skills`, `mcp.json` and `AGENTS.md` symlinked from `~/.fx` when present.
- **Google, not Vercel.** A fresh profile checks Vercel AI Gateway auth. The
  plugin writes `{"provider":"google","credential_source":"google_subscription"}`
  into each added profile's `settings.json`. It also writes it into `~/.fx`
  when no provider is set there yet, and again after any sign-in through BB.
- **Routing.** Each thread is pinned to one account. A new thread goes to
  the least recently assigned account that is enabled, signed in and not
  cooling down, so two accounts take turns.
- **Failover.** A turn that fails with a 429 or `RESOURCE_EXHAUSTED` benches
  its account for 30 minutes, or until the reset BB reports, capped at
  6 hours. A turn that fails on a refused credential marks the account
  signed out. Either way the thread's next turn moves to another account,
  and its session goes with it: `$FX_HOME/sessions/v2/<id>/` is copied with
  a fresh `lock`, and a session that already exists in the target is never
  replaced.
- **Sign-in state.** The plugin checks whether `google-auth.json` exists
  (it never reads it). Every 5 minutes it runs
  `FX_HOME=… FX_DISABLE_KEYCHAIN=1 fx status --json` for each enabled
  account. Routing itself never starts a process.
- **7-day re-auth.** Google's third-party OAuth pilot ends a sign-in after
  7 days. Settings shows "Re-auth due in ~Nd" and flags an account from
  6.5 days on. A sign-in made outside BB is dated by the credential file
  and marked as an estimate.

## Settings → fx

Add an account with a label, and its Google sign-in opens at once. Open the
link in a browser, or copy it to the right browser profile. If Google's
redirect page at `127.0.0.1` doesn't load (BB used remotely), paste its full
address and select **Complete sign-in**. Each account card offers
Re-authenticate, Refresh, Enable/Disable, Rename and Remove. The default
account can be disabled but not removed.

## CLI

```sh
bb fx status [--json]
bb fx add "AI 2"                          # creates the profile, prints the sign-in link
bb fx login [account]                     # starts a sign-in, prints the link
bb fx login <account> --callback '<url>'  # or --callback-stdin
bb fx refresh [account]
bb fx enable|disable <account>
bb fx remove <account>
```

Or sign in from a terminal on the server:
`FX_HOME=<profile> FX_DISABLE_KEYCHAIN=1 fx login google`. The pool sees
the new credential on its own.

## Not verified

No real Google AI Ultra account was signed in while this was built (fx
0.0.20). Unknown: the exact `auth` value `fx status --json` reports for a
good Google credential (anything but `missing` or `expired` counts as signed
in), and whether it detects the 7-day expiry before a turn fails.
