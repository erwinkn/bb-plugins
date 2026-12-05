# Antigravity Pool & Usage

Pool multiple Google Antigravity accounts on BB 0.51.0+ with per-thread
quota-aware routing and Provider Usage reporting.

BB 0.51.0's built-in `provider-acp` registers `acp-antigravity` natively. This
plugin extends it without shadowing the provider:

- **Multi-account pooling**: auto-imports `~/.gemini/antigravity-cli` on first
  boot (referencing it in place without copying `conversation_summaries.db`),
  and stores additional accounts in isolated `0700` profile directories under
  the plugin data directory.
- **Per-thread quota-aware routing** (`experimental_contributeEnv` +
  `experimental_contributeEnvHealth`): runs only on the local server host,
  never blocks on subprocesses, pins each thread to its chosen account, and
  routes new threads to the enabled signed-in account with the most Gemini
  headroom (`max(weekly, 5h)`).
- **Profile isolation**: keeps `HOME` untouched so `git`, `gh`, `ssh`, and
  `~/.agents/skills` stay intact. Managed profiles use a small `agy` shim
  passing `--gemini-dir` and `--app-data-dir` to `agy acp` (verified on `agy`
  1.5.24, where `ANTIGRAVITY_APP_DATA_DIR` alone is ignored by `agy acp`).
- **Provider Usage** (`provider-usage.v1`): publishes one resource per account
  under the local host, polling `agy usage --json` via a temporary symlinked
  `HOME` and omitting `disabled: true` buckets.
- **Settings UI & CLI**: manage accounts in **Settings → Antigravity** or via
  `bb antigravity status|list|usage|enable|disable|remove|pin`.

```sh
bb plugin install path:/home/erwin/Code/bb-plugins/plugins/provider-antigravity --yes
```
