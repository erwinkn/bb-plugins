# Antigravity provider

Run Google's Antigravity CLI in BB 0.50.1 or later. The provider ID is
`acp-antigravity`. Remove any ACP custom agent that already registers that ID
before installing this plugin. Existing Antigravity threads keep their provider ID.

```sh
bb plugin install path:/home/erwin/Code/bb-plugins/plugins/provider-antigravity --yes
```

**Settings → Antigravity** handles sign-in, switching accounts and sign-out.
Sign-in runs `agy acp --login` with `AGY_ACP_FORCE_FILE_STORAGE=1`. Open the
Google OAuth link, then paste the response into Settings.

Settings and BB's Provider usage panel read quota windows from
`agy -p /usage --output-format json`. The plugin publishes one
`provider-usage.v1` resource per host with this provider. Listing machines
doesn't run the quota command. Fetching one resource uses that machine's
`provider/usage` bridge handler.

## Background work

BB's SDK bridge manages sessions, models and permissions. For thread launches,
the host bundles a small stdio adapter in front of `agy acp`. A command,
subagent or timer can outlive agy's first `end_turn`. The adapter holds that
answer, forwards the agent's updates, and prompts agy when the work reports.
BB receives the final answer in the original turn, including when a command
completes silently or its completion arrives alongside the initial answer.

A held turn ends after ten minutes without activity. The adapter sends at most
ten follow-ups. After two hours it cancels any pending follow-up and gives agy
four seconds to respond before terminating the process. A user interrupt
releases a held answer immediately.
