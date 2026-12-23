# BB plugins

- [Account Pooler](plugins/account-pool) routes Claude and Codex requests across accounts.
- [Drive](plugins/drive) owns cross-repo Projects and exposes both root-thread storage and shared Project Drives in a full-height thread tab with syntax highlighting, Markdown preview, and editing, plus Settings UI and `bb drive projects` CLI.
- [Machine load](plugins/machine-load) shows CPU, memory, and disk usage for enrolled machines.
- [MCP servers](plugins/mcp-servers) connects remote MCP servers and makes their tools available to agents.
- [Muse](plugins/muse) runs Meta's Muse Code as a BB provider.
- [Plans](plugins/plans) lets users review, annotate, and approve agent plans.
- [PR Watch](plugins/pr-watch) watches GitHub pull requests and wakes any BB thread on CI, review, comment, conflict, or merge changes.
- [Antigravity](plugins/provider-antigravity) runs Google's Antigravity CLI as a BB provider.
- [fx](plugins/provider-fx) pools Google AI Ultra accounts for the fx agent, with per-thread routing and rate-limit failover.
- [Questions](plugins/questions) collects structured answers inline, in a thread panel, or in a global Inbox, and forwards child-thread questions to parent threads.
- [Sidebar](plugins/sidebar) renders a unified Projects sidebar (grouped by Drive's cross-repo Projects) with colored pinned coordinator threads leading each Project, aligned status indicators aggregated across collapsed children, one-off threads below, snooze, and archived views.
- [Theme](plugins/theme) pairs BB interface palettes with code themes.
- [Usage stats](plugins/usage-stats) breaks down token usage, cost, cache hits, and quota history from the Account Pooler's ledger.

Voice mode is archived in [archive/voice-mode](archive/voice-mode).

## Install

Run `npm install` at the repository root to install the plugin workspaces. Run checks in an individual plugin directory or with `npm test -w plugins/sidebar`.

Use BB 0.50.1 or later. The bb server needs Git, npm, and GitHub access to this
private repository. Configure Git authentication on that machine; do not put a
token in the repository URL.

For this development instance, install an active plugin from the main checkout:

```sh
bb plugin install path:/home/erwin/Code/bb-plugins/plugins/PLUGIN --yes
```

The collection index is `.bb/plugins.json`; active packages live in `plugins/`.
Generated bundles are not committed. See the daily loop below before replacing
an existing installation.

### Retired local plugins and recovery

Scratchpad, Devin, and Initiatives are retired from this instance and the collection index.
Their source is available in Git history. Before removing a live registration, back up plugin data, settings, secrets and schedules
and keep saved notes and browser
drafts, native conversations and external Devin credentials. Initiatives' active coordinators, Drives, and open PR watches were migrated to pinned threads, [Drive](plugins/drive) cross-repo Projects, and [PR Watch](plugins/pr-watch).

The `github` fork (plugin id `github-prs`) is retired and its source deleted;
it is in Git history before the commit that removed `plugins/github`. BB's
bundled `github` plugin replaces it. Its thread-to-PR links, PR side panel and
PR-link interception are gone; the Initiative dashboard's merge queue lists
Erwin's open PRs instead.

The untracked Assistant experiment is also retired. Its recoverable source
archive and file manifest are in W66's thread storage at
`/home/exedev/.bb/thread-storage/thr_eftuwm82fs/a118/assistant-source.tar.gz` and
`assistant-manifest.json`. The orchestrator must confirm its disabled registration
is removed before retiring its source; that removal is complete. The experiment
directory, including its generated files, is retained at
`/home/exedev/.bb/thread-storage/thr_eftuwm82fs/a118/retired-assistant`.

## Develop

Use the local BB CLI, Node.js 22 or later, and npm:

```sh
npm ci --include=dev
cd plugins/PLUGIN
npm run typecheck
npm test
npm run build
```

Plugins that store thread plugin metadata (sidebar, questions, plans,
voice-mode, bb-mcp) require BB 0.43.1; the others work on BB 0.43.0. This
instance runs BB from a global npm install under the user systemd unit
`bb-app.service`; upgrade with `npm install -g bb-app@latest` and
`systemctl --user restart bb-app`, never with `npx bb-app@latest` while the
unit is enabled.

The earlier Hello proof plugin and general branding experiment have been
removed from the current collection. Their prior commits and release tags stay
in Git history.

### Development topology

This repository is developed from the **main checkout** at `~/Code/bb-plugins`
by one **orchestrator thread** (Claude Code) plus short-lived child threads.
There are no permanent per-plugin PM threads, no managed worktrees, and no
feature branches or pull requests for routine work.

- The orchestrator is the only agent that runs Git commands: pull, add,
  commit, push, stash, checkout. Child threads never touch Git.
- The user talks to the orchestrator. For a change to a plugin, the
  orchestrator spawns a child thread on the main checkout with the full task,
  the child investigates, implements, verifies, and reports back, and the
  orchestrator reloads and commits. The orchestrator does not diagnose or look
  for the solution itself before delegating: the child owns the whole
  problem, from finding the cause to verifying the fix.
- When a child has reported and its work is committed or reverted, the
  orchestrator archives the child thread.
- The orchestrator stays available while a child works, so it can relay
  questions to the user or discuss design points, but by default quick changes
  are hand-off, implement, reload, commit.
- One child per plugin at a time. Parallel children are fine when they touch
  different plugins; the orchestrator sequences commits so each commit is one
  coherent change.

### The daily loop

Every plugin installs from the main checkout's path —
`path:~/Code/bb-plugins/plugins/<name>` — never a `git:` ref. The running plugin
tracks whatever the checkout contains. The checkout stays on `main` at all
times; never check out another branch there, and never run `git rebase` or
`git reset --hard` in it.

1. The user describes the change to the orchestrator.
2. The orchestrator confirms the checkout is clean and on `main`
   (`git status`, `git pull --ff-only`), then spawns a child thread with the
   brief: plugin directory, expected behavior, and verification commands. The
   child works directly in `~/Code/bb-plugins/plugins/<name>` and may run
   `npm run typecheck`, `npm test`, and `npm run build` there. Spawn children
   with `--permission-mode full`: with `accept-edits`, the child's first file
   edits still stop for approval, and permission mode can only be raised
   afterwards through a follow-up message, which queues behind that approval.
   Spawn every child on the Linux checkout environment `env_kdfdhsjp6x`
   (path `/home/erwin/Code/bb-plugins`), not on `env_pepnyn24rr`, whose
   registered path is the Mac checkout.
   BB clamps a child's permission mode to its parent's current mode; a later
   message cannot raise a child beyond that ceiling.
   Keep the orchestrator thread itself in `full` before spawning, or spawn
   without `--parent-thread` (losing the parent link). Approvals granted with
   `bb thread interactions approve` are allow-once.
   Use the explicit provider, model, reasoning and service-tier profile from
   the current Initiative assignment, always with `--permission-mode full`.
   These profiles take precedence over older README or AGENTS fallback wording.
   Devin is retired from this instance; do not reinstall it to satisfy an old
   spawn example.
3. The child reports back with the files changed and what it verified. It does
   not commit.
4. The orchestrator runs `bb plugin build
   ~/Code/bb-plugins/plugins/<name>` and `bb plugin reload <name>` (or keeps
   `bb plugin dev <path>` running for live rebuild+reload), and the user checks
   the live behavior — desktop and mobile when the UI changes. Testing, diff
   review and browser checks stay delegated to children; for a substantial
   change, spawn a review child rather than re-verifying in the orchestrator.
5. If it is good, the orchestrator commits on `main` and pushes to `origin`
   directly. If not, the orchestrator sends follow-up instructions to the same
   child, or reverts the working tree with `git checkout -- <paths>` when the
   change is abandoned.

Keeping the Git state healthy is the orchestrator's job:

- Commit only files that belong to the change; leave unrelated working-tree
  changes alone and ask the user about anything unexpected.
- Never leave a half-applied change in the checkout across sessions: either
  commit it or revert it before ending the turn.
- Run `git pull --ff-only` before each new piece of work. If the pull is not a
  fast-forward, stop and report; do not rebase or reset.
- Do not use `git stash` as long-term storage. Stash only to pull and pop
  immediately.
- Trivial doc and comment fixes may be made by the orchestrator itself without
  a child thread, under the same commit rules.

Larger or riskier changes (cross-plugin refactors, anything the user wants
reviewed before it runs in the daily instance) may still use a feature branch
and a draft PR, but only when the user asks for it. In that case the branch is
created in a separate clone or worktree, never in the main checkout, and the
install stays on the main checkout path until merge.

For a plugin that is not installed yet:

```sh
bb plugin install path:/home/erwin/Code/bb-plugins/plugins/PLUGIN --yes
bb plugin dev /home/erwin/Code/bb-plugins/plugins/PLUGIN
```

Why not `git:`: a `git:` source cannot move in place — switching between
`git:` and `path:` needs a remove/install cycle, which deletes settings and
secrets (`data.db` survives only by courtesy; back it up). Tracking the
checkout path keeps `bb plugin dev` available and makes reload the only step
between an edit and the running plugin.

### Durable worker evidence

Keep reports, screenshots, replay inputs and verification evidence in the
thread's `BB_THREAD_STORAGE` or appropriate repository paths. Use `/tmp` only
for disposable probes. A system cleanup age is not a retention guarantee.
Clean only scratch directories owned by that run; never use a broad shared
`/tmp` glob to remove other agents' work.

### Source switches and data preservation

Use `bb plugin source <id> --json` to inspect the installed source and
`bb plugin update <id>` to fetch updates from its current ref — `update` does
not fetch path installations. Check the current CLI help when changing refs.
Preserve settings and data; `bb plugin remove` deletes plugin settings,
secrets, and schedules and is not a source-switch command. Coordinate with
the orchestrator before replacing an installation a child thread is testing.

BB 0.42.1 has no in-place Git-ref switch in its CLI or plugin API, and
installing the same plugin ID from a different ref is refused. Path installs
avoid this entirely: `bb plugin install path:<directory> --yes` moves an
existing `path:` installation in place while retaining its plugin ID and
server-side state.

A remove/install cycle is the fallback for sources that cannot move in
place. It is allowed only for a plugin with no server-side settings,
secrets, schedules, or stored data — verify those stores are empty first,
preserve the plugin ID and browser storage (never clear client preferences),
record the previous source so failure can be rolled back, and check the
resulting source and enabled state. For a plugin with data, back up its data
directory, settings, and secrets beforehand and verify them afterward;
`data.db` surviving removal is a courtesy, not a guarantee.

For example, after confirming that a plugin has no server-side data:

```sh
bb plugin source PLUGIN --json
bb plugin remove PLUGIN
bb plugin install git:https://github.com/erwinkn/bb-plugins.git@BRANCH --plugin PLUGIN --yes
bb plugin source PLUGIN --json
```

After a new push to an installed Git branch, use `bb plugin update <id> --yes`.
After the user merges, switch back with `@main`, then check the resolved
commit and plugin behavior. Recheck the data stores before each
remove/install cycle; a later plugin version may start storing data.

For a branch preview of a plugin with settings that must stay on a `git:`
source, use a stable Git clone checked out at the pushed feature branch,
build there, and move only that plugin to the clone. Do not use a temporary
worktree. Record the clone's branch and full commit hash beside
`bb plugin source`, since BB reports a path source without a resolved Git
commit. Update that clone explicitly for each preview. After merge, return it
to `main` and rebuild, or move it back to its recorded normal path. A managed
Git source switch still needs the upstream API described below.

`sidebar` stores its snoozes, snooze presets and Initiative order in
`bb.storage.kv` (table `plugin_kv` in `bb.db`), together with the unused space
catalog and library list of its removed Spaces and Library. It has no export
command, so prefer a `path:` source switch, which keeps that data. Observed on
BB 0.42.1: `bb plugin remove` left `plugin_kv` rows and
`~/.bb/plugins/<id>/data.db` of removed plugins in place, matching its
documented scope (settings, secrets, schedules). Treat that as a courtesy, not
a guarantee.


## Desired upstream changes

- Give plugins a per-thread way to route provider questions to a coordinator before BB opens a prompt. In 0.51.0, a native question that requires a fixed choice cannot be dismissed through the SDK.

Custom thread lists need a public way to warm BB's thread detail and timeline
cache on hover or focus. SDK 0.6.157 exposes thread navigation and row
metadata. The fork's cancellable hover prefetch has no public equivalent.

BB 0.50.1 should resolve each dependency’s `bb.pluginTailwindContent` from the plugin directory using normal Node package lookup. The builder currently checks only the plugin’s own `node_modules`. A hoisted UI package bundles successfully, but Tailwind omits its classes from the generated CSS.

Record potential BB issues here for later review and filing. Never open
issues, PRs, or comments on the BB repository or any other repo without the
user's explicit request or approval in the current conversation — see
AGENTS.md.

### ACP: register `acp-antigravity` and `acp-fx` in `bb updates` (2026-12-13)

In BB 0.52.0, `provider-acp` sets `providerInstallation: true` for `acp-grok`
(so Grok Build shows up in `bb updates status` / Settings → Updates), while
`acp-antigravity` (`agy`) and `acp-fx` (`fx`) omit it. Companion plugins
(`provider-antigravity`, `provider-fx`) cannot shadow a built-in provider ID or
contribute a `maintenance.installation` handler through `@get-bb/plugin-sdk`.
Proposed upstream change in `get-bb/bb`: wire `providerInstallation` for
`acp-antigravity` and `acp-fx` in `provider-acp` (or expose a plugin
contribution hook for provider CLI updates). Status: recorded here; no upstream
issue filed.

### ACP: serve OptChat's per-turn context in the published ACP kit (2026-11-22)

The fork's per-turn context hook (`turnContext`, FORK.md "per-turn context from
a hidden tool") is served only by the Claude Code bridge, so ACP agents need
this repository's port of the ACP bridge (`lib/acp-bridge`, W633) to run
UniiChat turns. Proposed change in the BB fork: the same `turnContext` support
in `packages/provider-bridge-acp` (it is a few hundred lines on top of the kit:
see `lib/acp-bridge/src/bridge/turn-context.ts` and `prepareTurn`,
`fetchTurnContext`, `startFreshSession` in its `bridge.ts`), so the built-in
`provider-acp` and the SDK's `experimental_acpProviderBridge` serve it and the
fork here can go. Upstream proper would first need the hidden tool itself.
Status: recorded here; nothing filed.

Related, in the fork's Claude Code bridge: it answers `turn/start` only once
the turn's context has come and its session is ready, but the runtime waits 30 s
for that answer (`sendJsonRpcRequest`'s default; `runtime.ts` passes no
`timeoutMs` for `turn/start`) while the context may take 120 s. A context that
arrives after 30 s then runs a turn BB has already reported failed, and a resend
runs it twice. Steers sent meanwhile have the same problem: the bridge holds
their `turn/steer` answer until the context comes, and `steerTurn` waits 30 s
too. The ACP port answers both at once (`turn/start` once the input is
accepted, a steer as it is queued behind it) and reports a failed preparation
as the turn's provider error. Proposed fix in the fork: the same in the Claude
Code bridge, or `turn/start` and `turn/steer` deadlines covering the context
budget for threads whose tools hold the hook. Status: recorded here;
nothing filed.

### ACP: ship Google's Antigravity CLI as a known agent (2026-11-19)

Google's official Antigravity CLI (`agy`, 1.5 and later) serves ACP itself
through `agy acp`, and T3 Code ships it as a provider. In BB it runs today as a
`provider-acp` custom agent (W628: `command` set to the binary, `args: ["acp"]`,
`permissionCli.full: ["--dangerously-skip-permissions"]` after `acp`). BB's
generic bridge already lists its models with per-model thinking levels (the
`thought_level` config option), applies the model and level, and answers its
`default`-mode permission requests from BB's own policy. The CLI rejects
T3's `yolo` and `auto_edit` mode IDs; it offers only `default`, `accept-edits`
and `plan`. Sign-in is a terminal flow (`agy acp --login`: open the Google
link, paste the code from `antigravity.google/oauth-callback`), so it works
from a remote browser.

Proposed core change: a `KNOWN_ACP_AGENTS` entry `acp-antigravity` (command
`agy`, visibility `installed`, `signInCommand: "agy acp --login"`, install URL
`https://antigravity.google/docs/getting-started`, an icon, and skill roots
`.gemini/skills`, `.agents/skills`, `.agent/skills` per project and
`~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills` per user). Custom agents can't set `signInCommand`, `installUrl` or an icon today.
Two dialect quirks to confirm on a signed-in session first: T3 stops
advertising `fs.writeTextFile` because agy then swaps its diff edits for
whole-file client writes, and agy advertises
`_meta.antigravity.systemPrompt.append` on `session/new`, a better channel for
BB's instructions than the `<system_instructions>` block in the first prompt.
Status: recorded here; no upstream issue filed. `provider-antigravity` now
covers the icon, sign-in, and usage limits in Settings without a core change
(BB's global usage popup still requires a bridge-level `provider/usage`
handler, which a core built-in entry would cover).

### Plugin notifications (2026-11-14)

A plugin server has no way to notify a person: the SDK exposes no
`notifications` area, and the built-in Push notifications plugin sends only
core's own events. The Account Pooler needs one when a gateway refuses requests
for a reason only a person can fix (terms to accept, billing): on 2026-11-14 it
held the Equisafe gateway for hours with nobody told. It now publishes a
realtime event that its app overlay shows as a toast, which only reaches an
open BB window and is lost otherwise. Proposed core change: a server-side
`bb.notifications.send({ title, body, severity, dedupeKey? })` that goes through
the push channels (web, desktop, mobile) and the notifications list. Status:
recorded here; no upstream issue filed.

### Parent system notices bypass message admission (2026-11-02)

W566 confirmed that core child-completed notices start turns without running
`message.dispatch`. In `apps/server/src/services/threads/parent-system-messages.ts`,
`queueParentSystemMessage` calls `deliverParentSystemMessage`, whose idle path
prepares and submits a turn directly. The queue drain also bypasses admission:
`sendClaimedSystemNotice` in `queued-messages.ts` explicitly skips the checkpoint
and consumes the queued row after delivery. Chat memory cannot hold input on a
hook core never calls. On 2026-11-02, five such notices were accepted, waited
about 90 seconds for memory, and failed. Their rendered text remains in the
parent thread's `client/turn/requested` event, under `data.input`; the full
review result can be read from the originating child thread.

Proposed core change: route direct and queued system notices through the common
message admission checkpoint, preserving system initiator, notice kind/subject,
input, and claim identity. A plugin wait must retain the queued row and avoid
appending a turn request or submitting a host command until recheck proceeds.
Keep active-turn steering semantics. Cover idle direct delivery and queue drains
with wait/recheck tests, including exactly-once delivery and taxonomy retention.
No fork edits or external issue filed; authorization for a core fix is pending.

### Thread sends: "changed twice under one dispatch attempt" is a 500 though nothing was sent (2026-11-01)

Candidate from W563's PR-watch audit; not filed. Low priority. When a
thread's status moves twice while a message is dispatched, BB answers
`500 internal_error` "Thread … changed twice under one dispatch attempt"
(`reattemptDispatchForThreadChange` in
`apps/server/src/services/threads/dispatch-attempt.ts`). Every path to it gives
up before appending anything, so the send had no effect, but a 5xx tells the
caller it may have. Example: on 2026-11-01 at 03:55 a PR-watch wake to a busy
worker, whose reviewer thread was being replaced, got this answer. The
Adventures plugin marked it failed and never sent it again, until W563 matched
the message text.

- **Smallest change:** answer 409 (`thread_changed`, retryable), or try once
  more before giving up.
- **Suggested issue title:** `threads.send: "changed twice under one dispatch attempt" returns 500 although nothing was dispatched`.

### Turn failures: `turn.failed.rateLimits` is the thread's latest snapshot, not the failed turn's (2026-11-01)

Candidate from W561's Pooler 429 analysis (A764); not filed. Low priority.
`latestRateLimits` (`apps/server/src/services/threads/turn-failed.ts:222-232`
at 0.46.1) reads the newest `provider/rateLimits/updated` event on the thread
with no lower bound. Example: Monday's turn records "blocked until 14:00";
on Tuesday a turn fails with a rate-limit error that carries no snapshot of
its own. `turn.failed` reports Monday's snapshot, provider-retry schedules
for `max(14:00 Monday, now) + 15–45 s`, the retry hits the same limit, and
five quick attempts are gone.

- **Smallest change:** read the snapshot only from events after the failed
  request's first sequence, or attach none when the newest one's reset has
  already passed.
- **Suggested issue title:** `turn.failed: rateLimits comes from the thread's latest snapshot, which can predate the failed turn`.

### Agent tools: change a plugin's tool list without a reload, and reach live sessions (2026-10-29)

Candidate from the MCP servers plugin (W552); not filed. A plugin that
mirrors tools it learns at runtime (an MCP server's `tools/list`) can add a
tool after activation, but cannot remove one or change its description or
instructions; the only way is to reload itself (`bb.sdk.plugins.reload`),
which drops in-flight calls. And no bridge tells a running session about new
tools: the Claude bridge's `bb-bridge` server and the ACP relay advertise no
`listChanged`, Codex and Pi fix tools at construction, so a change waits for
the session's next build (30 min idle, Stop, restart).

- **Smallest change:** `bb.agents.experimental_replaceTools(records)` (atomic
  set of the plugin's tools, same validation as `registerTool`), plus
  `notifications/tools/list_changed` from the Claude and ACP bridges' MCP
  servers when a turn's resolved tools differ from the session's (the fork
  already sends them on `turn/start`).
- **Suggested issue title:** `Agent tools: replace a plugin's tools at runtime and notify live sessions (tools/list_changed)`.

### Inline visuals: four ideas from T3 Code (2026-10-28)

Candidates from W547's comparison with T3 Code's visual replies and MCP Apps
(T3 #15968, #16196, #16236, #17561); not filed. BB 0.47's `inline-vis` fence
already ports T3's renderer (`406c009502`), so these assume 0.47 or later.

- **inline-vis full screen with zoom.** A dense diagram can only show in the
  chat column or move to the side viewer. T3 adds an "Open full screen" dialog
  with 50–200% zoom on hover (#17561, one PR). Small, low risk.
  Suggested issue title: `inline-vis: full-screen view with zoom`.
- **Show plugin tool image results to the user.** A plugin tool that returns
  `{ type: "image" }` reaches the model only; the thread shows nothing
  (`apps/server/src/services/plugins/plugin-service.ts:489-512` at 0.45).
  Example: a `vis_preview` tool screenshots the page it checked, and you never
  see what the agent saw. Suggested issue title:
  `Plugin tools: render image results in the thread, not only for the model`.
- **inline-vis frame → composer messages.** Click a bar in an inline chart
  and the composer gets a chip naming the element ("drill into this
  release"). An MCP Apps–style `ui/message` from the frame would carry it.
  A page script could forge the user's words, so each message needs the
  user's approval, as in T3. Medium effort, low priority.
  Suggested issue title: `inline-vis: let a visual post a chip to the composer (with approval)`.
- **MCP Apps host for tool `_meta.ui` resources.** When an MCP tool ships an
  interactive `ui://` app, render it in place of the tool row; app-initiated
  tool calls and messages go through approval. This would show Executor
  artifacts inline instead of as a link. Needs provider adapters to read
  `ui://` resources (Codex app-server can; Claude's SDK could not when T3
  checked), a core app-frame renderer and approval UI: large. Suggested issue
  title: `Host MCP Apps (ui:// resources) in thread tool rows`.

### Provider bridges: a `provider.error` delta's bare `category` is dropped (2026-10-28)

Candidate from W545; not filed. The bridge delta schema accepts both
`category` and `errorInfo` on `provider.error`, but the assembler stores only
`errorInfo`, so a bridge that sends `category` (Muse did until W545) loses
its classification without an error: `turn.failed` reports
`errorInfo: null`, provider-retry declines as "not-retryable", and every
Muse quota failure on 2026-10-27/28 reached BB unclassified. The Muse plugin
now sends `errorInfo`.

- **Smallest change:** fold a bare `category` into `errorInfo`
  (`{ category, httpStatusCode: null, providerCode: null }`) in the
  assembler, or reject it in the schema so the mistake shows up.
- **Related gap:** a plugin can't hold back BB's "child failed" notice to the
  parent while it handles the failure itself. Adventures' reviewer fallback
  steers a "don't start one yourself" note in before it acts and starts no
  fallback when the worker already did, but a worker that acts on the notice
  first can still put a second reviewer on the round. An opt-in hold on that
  notice, per failure, would close it.
- **Suggested issue title:** `provider.error: category is accepted but dropped; only errorInfo reaches turn.failed`.

### GitHub plugin sync: stop forking `git` on the server loop (2026-10-26)

Candidate from W540's freeze analysis; not filed. BB's built-in GitHub plugin
syncs about every 15 minutes and starts `git`/`gh` about 80 times per sync
from inside the server process. With the server at ~3.7 GB, each spawn blocks
the event loop for 64–109 ms, so one sync adds up to ~7 s of blocking over
~40 s: 24% of all frozen time in 46 hours of logs. Most of those spawns are
`git remote get-url` for paths whose remotes rarely change.

- **Smallest change:** cache `git remote get-url` per checkout path
  (invalidate on the checkout's `.git/config` mtime), and run the remaining
  spawns from a worker or child process rather than the server's main thread.
- **Suggested issue title:** `GitHub sync: cache remote lookups; ~80 git spawns per sync block the server loop`.

### Provider bridges: publish the dynamic-tool MCP server (2026-10-19)

Candidate from the Muse provider (W524); not filed. bb hands a bridge its
injected tools as `dynamicTools`, but only the Claude bridge (in-process SDK
server) and the ACP bridge (a private `--mcp-stdio` relay over a local
socket) can expose them to an agent. A plugin bridge for any other agent
rebuilds that relay: the Muse plugin serves its own streamable-HTTP MCP
endpoint (`plugins/muse/src/mcp-http.ts`).

- **Smallest change:** export the ACP bridge's relay from
  `@get-bb/plugin-sdk/provider-bridge` as one helper that takes
  `dynamicTools` and a forwarder and returns an MCP server config (stdio and
  streamable HTTP), with the keep-alive a person-waiting tool needs.
- **Suggested issue title:** `Provider bridge SDK: public MCP server for dynamicTools`.

### Provider bridges: withdraw a pending interaction (2026-10-19)

Candidate from the Muse provider (W524); not filed. A bridge raises an
approval with `interaction/request` and waits for the answer, but cannot take
it back. Muse resolves some approvals on its own (its AI reviewer in Auto, a
timeout, a stage resolved by policy), and the bb prompt then stays open until
someone answers it, after which the bridge ignores the answer.

- **Smallest change:** a bridge→runtime `interaction/cancel { requestId,
  reason }` (or cancelling the JSON-RPC request) that closes the prompt with
  the reason.
- **Suggested issue title:** `Provider bridge protocol: let a bridge withdraw a pending interaction`.

### Background commands: show command, Stop, reconcile stale tasks (2026-10-15)

Candidate from Erwin's screenshot of the promptbox background-commands card;
not filed. Being built in our fork first (W472). The card
(`ThreadBackgroundCommandsCard.tsx`) only displays rows: there is no way to
stop a task, a row shows the agent's description instead of the command, and a
task whose finish event never arrived (session restart, turn ended) keeps a
live timer forever (seen: two rows at "14h 18m" with no process on the host).

- **Smallest change:** a per-row Stop that asks the provider to stop the task
  (when the provider supports it), click a row for the full command and
  output, and mark leftover rows lost when the provider session restarts or
  reports its live tasks without them.
- **Suggested issue title:** `Background commands: show command, Stop, reconcile stale tasks`.

### Plugin RPCs: tell handlers who called (2026-10-08)

Candidate from the memory switch (D452: only the user changes a memory's mode);
not filed. Since 0.45 a plugin RPC handler learns whether another plugin called
(`experimental_caller: {kind: "plugin", pluginId}`), but every other caller is
`client`, so it cannot tell the plugin's own UI from `bb plugin rpc call`, an
agent, or any other local client. Chat memory's `configure` RPC refuses plugin
callers, and no CLI command or agent tool writes, but a local caller who knows
the method can still call it.

- **Smallest change:** pass the caller's origin to the handler as context
  (`ui`, `cli` or `agent`, plus the thread ID for the last), the way agent
  tool handlers already get `threadId`.
- **Suggested issue title:** `Expose caller origin (UI, CLI, agent) to plugin RPC handlers`.

### Agent tools: say whether a registration took its name (2026-10-09)

Candidate from T145's hook handover (A469); not filed. `bb.agents.registerTool`
skips a name another loaded plugin holds with only a warning and returns
nothing, so a plugin cannot tell whether it serves the name. Chat memory finds
out by registering again (a name it holds throws "already registered") and so
takes the turn hook the moment the Initiatives plugin before T145 lets it go.
That works because BB accepts registrations after activation, which is not
documented. A related trap: BB lists a plugin's tools before calling its
`configure`, so a tool registered inside `configure` cannot be selected in the
same resolution.

- **Smallest change:** return `{ registered: boolean, heldBy?: pluginId }` from
  `registerTool`, and document whether late registration is supported.
- **Suggested issue title:** `registerTool: report whether the name was taken, and support late registration`.

### Parent-system notices skip `message.dispatch` (2026-10-09)

Candidate from T145 (A469, A471); not filed. A notice BB sends a parent thread
when a child finishes (`deliverParentSystemMessage`) goes straight to
`prepareTurnSubmitCommandPayload`, without the `message.dispatch` pass, and so
does Send now (by design). A plugin's dispatch hook is therefore no place to
enforce anything about a turn. Chat memory no longer relies on it: Erwin's fork
makes each turn carry its resolved tools (next entry), and the turn enforces
the mode. A plugin that only wants to explain or hold such a notice still
cannot.

- **Smallest change:** run the dispatch pass for parent-system notices too
  (`initiator: "system"`), or give hooks a read-only `notice` attempt kind.
- **Suggested issue title:** `Run message.dispatch hooks for parent-system notices`.

### Send each turn the tools BB resolved for it (2026-10-09)

Candidate from T145 (A471); not filed. BB resolves a thread's tools (plugin
`configure`) for every turn it starts, and sends them in `turn.submit`'s
`resumeContext`, but the runtime passes them to the provider only when it
builds a session. A provider therefore runs every later turn with the tools of
the session's construction, however a plugin's selection changed since. Erwin's
fork passes them in `turn/start` (`dynamicTools`), which is what lets the Chat
memory plugin's turn hook reach sessions built before it was selected, on every
path that starts a turn.

- **Smallest change:** add optional `dynamicTools` to `turn/start` params and
  pass `resumeContext.dynamicTools` through `runTurn`; providers that build
  tools into a session can ignore it or rebuild.
- **Suggested issue title:** `Pass a turn's resolved dynamic tools to the provider on turn/start`.

### Give `agents.configure` the origin plugin's metadata (2026-10-09)

Candidate from T145 (A473); not filed. A plugin's `configure` sees only its own
metadata on a thread, and configure is synchronous, so it cannot read what the
plugin that spawned the thread recorded there. Chat memory needs that for a
coordinator Initiatives spawned and has not registered yet: its first turns,
Send now included, must carry the mode of the memory it is about to join.
Erwin's fork adds `origin.pluginMetadata` (the origin plugin's metadata,
deep-frozen, `{}` when none).

- **Smallest change:** add `origin.pluginMetadata` to
  `PluginAgentConfigurationContext`, read in the same query as the configuring
  plugins' metadata.
- **Suggested issue title:** `agents.configure: expose the origin plugin's thread metadata`.

### Thread timeline: no forced layout per collapsible group on mount (2026-10-06)

Candidate from T118's switch measurement (local BB 0.43.1, headless Chromium);
not filed. Opening a thread mounts every visible "Worked for N s" group. Each
one reads `offsetHeight` in a layout effect and then writes `style.height`
(function `HV` in `assets/workspace-checkout-display-*.js`, about line 201).
The read after the previous group's write forces a full-page layout every
time: 166–331 ms of forced layout per Initiative switch, about half of the
blocking work. `TimelineWindowedItems` adds 50–85 ms of
`getBoundingClientRect` layouts on long threads.

- **Smallest change:** skip the measurement on first mount (it is only needed
  to animate a toggle), or read every height before writing any, or rely on
  the ResizeObserver path alone.
- **Suggested issue title:** `Timeline collapsible groups force a layout each on mount`.
- **Status (2026-10-07, T127):** fixed upstream in 0.45.0, where the groups
  measure through a shared ResizeObserver: 2–7 ms of `offsetHeight` forcing
  per switch instead of 166–331 ms. A switch still pays one first layout of
  the new rows (about 50 ms in headless Chromium on this server), now forced
  by whichever layout effect reads first. Nothing left to file.

### Thread switch: paint the header and latest rows before the full commit (2026-10-06)

Candidate from T118; not filed. Clicking another thread runs one synchronous
React commit of 275–500 ms locally (up to about 1.2 s under profiling) before
anything paints. The URL, header and first message appear together when it
ends, and nothing responds while it runs. A transition, or an incremental
mount (header and the last few rows first, the rest after a frame), would
make a switch feel immediate. The same measurement found work repeated on
every switch:

- `/api/v1/threads/<id>` is fetched twice.
- `/api/v1/environments/<id>/status` is fetched twice, at 190–250 ms and
  32 KB each.
- Worker environments' `/pull-request` lookups take 1.5–6.5 s on Equisafe.

Suggested issue title: `Thread switches block on one long commit; paint the
header and latest rows first`.

**Status (2026-10-07, T127), measured on 0.45.0 with the T118 harness on a
copy of live data:** a warm switch's longest task is now 134–161 ms (was
275–500 ms on 0.43.1).

- Patched in fork `4f6627576`: a windowed timeline mounts the visible rows with
  an overscan of 1 and widens it to 8 after the first paint. First row
  151/185/180 → 132/154/149 ms, longest task 134/158/161 → 123/135/139 ms
  (Coffre, Equisafe, bb-plugins).
- Patched in fork `9606ade0b`: the plugin SDK's `navigate.toThread` fetched
  `/threads/<id>` before navigating, outside React Query, so every switch from
  a plugin (the Sidebar's Initiative rows) waited a round trip, and the view
  fetched the thread again. It now takes the project from cached thread data
  and navigates at once. One `/threads/<id>` per switch, no round trip before
  the switch.
- `/environments/<id>/status` is fetched once per switch in 0.45.0.
- `/pull-request` still refetches on every mount (`refetchOnMount: "always"`,
  on purpose: a closed PR must refresh after a missed realtime update). It is
  served from a 10 s server cache and does not block the paint. Left as is.
- Still open: one 120–140 ms commit (React render about 60–75 ms, first layout
  about 50 ms). React time-slicing does not apply because router state is read
  through `useSyncExternalStore`, which makes the transition blocking; a
  `useDeferredValue` at the thread view measured no gain. The next lever is
  keeping recently viewed thread views mounted (React `<Activity>`), which
  needs care with `document.querySelector` users and focus.

### Timeline ordering context rebuilt on every new turn (2026-10-07)

Candidate from T127; not filed. Patched in fork `abab3f35b`. Each new turn
invalidates the timeline's cached ordering context, and the next build
re-read every ordering row of the thread (`json_extract` over 3.4k rows and
1.7 MB on Coffre PM's coordinator). Live 0.43.1 logged 117 slow builds of
that thread in one day at about 250 ms. The fork keeps the rows per thread
and reads only the new ones: 25–35 → 9–14 ms warm per new turn, and about
300 ms → a few ms with a cold page cache. Suggested issue title: `Extend the
timeline ordering context incrementally`.

### Event-loop stall attribution (2026-10-07)

Candidate from T127; not filed. Patched in fork `45661e3d7`. On live 0.43.1,
"Event loop stalled" named the culprit in none of 261 stalls in a day (154
over 1 s). The fork adds, per stall:

- database time by work label (routes, `plugin:<id> <rpc>`, sweeps), the
  slowest statement, and GC pauses;
- a CPU profile of the stalled main thread, taken from a worker through
  `inspector.Session.connectToMainThread()` only while the stall lasts, with
  the heaviest functions and stack.

Suggested issue title: `Attribute event-loop stalls to queries, GC and code`.

### Run the server on Node 24.16 or later (2026-10-07)

Fork task (Erwin, 2026-10-07: fix in our fork first). Candidate from W193; not
filed. On Node 22, `AbortSignal.any` records each
composite on every source signal. Each time a composite is garbage-collected,
a finalizer walks every composite still recorded on that source
(`internal/abort_controller` lines 89–94, where the fork's stall sampler put
almost all of the hetzner server's 390 stalls). Code that builds one
composite per operation from a long-lived signal therefore pays
collected × live per GC. Benchmark
(`plugins/account-pool/scripts/bench-abort-signal-any.mjs`) on Node 22.23.2,
one long-lived source, 20,000 composites collected by one full GC; longest
stall including the GC itself, median of three runs:

| Still live | 100 | 1,000 | 5,000 | 10,000 |
| --- | --- | --- | --- | --- |
| `AbortSignal.any` | 59 ms | 586 ms | 3.1 s | 7.9 s |
| per-request controller + listeners | 9 ms | 8 ms | 14 ms | 14 ms |

Node 24.16.0 deletes one entry per finalization instead
([nodejs/node#62367](https://github.com/nodejs/node/pull/62367), fixing
[#62363](https://github.com/nodejs/node/issues/62363)), and Node 24.21.0
shows no stall on the same benchmark. No v22 backport is known. The Pooler
and Advisor no longer compose their lifetime signals (W193), but BB only
requires `node >=22.19.0`, so core code and other plugins can still hit
this. Suggested issue title: `Require Node 24.16+ for the server:
AbortSignal.any finalization is quadratic on Node 22`.

### SDK request timeouts pin a composite signal for 75 s (2026-10-07)

Fork task (Erwin, 2026-10-07: fix in our fork first). Candidate from W193; not
filed. `createRequestTimeoutFetch`
(`packages/sdk/src/response.ts:104`) turns every `bb.sdk` call that passes a
signal into `AbortSignal.any([callerSignal, 75 s timeout])`. The timeout keeps
that composite recorded on the caller's signal for 75 s even when the call
takes 5 ms. A plugin passing its service lifetime signal to a frequent call
(the Initiatives sweep, `concurrency-limit`'s `hosts.list`) therefore keeps
hundreds of composites on one long-lived signal, which the Node 22 issue
above makes expensive. Fix in the fork, then upstream: link the caller's
signal with a listener and clear the timer when the response finishes.
Suggested issue title: `SDK request timeout keeps AbortSignal.any composites
alive for 75 s after each call`.

### Desktop app leaves no crash evidence (2026-10-07)

Fork task (Erwin, 2026-10-07: fix in our fork first), then an upstream
candidate; not filed. The macOS desktop app
showed a crash diagnostic around 02:27, then relaunched itself. It left no
Crashpad dump, no `.ips` report and no log file: `~/Library/Application
Support/bb` has neither `Crashpad` nor `logs`, so a renderer error screen
cannot be diagnosed after the fact. Enable Electron's `crashReporter` (local
dumps only) and a rotating main-process log, and log renderer errors that
reach the error screen. Suggested issue title: `Desktop: keep crash dumps and
a main/renderer log for post-mortem diagnosis`.

### Reconnect revives threads without a turn (2026-10-07)

Candidate from T134; not filed. Patched in fork `329ac507a`. In 0.43.1 a
daemon socket closed for over 30 s interrupted every running turn on the
host, and the same daemon's reconnect revived the threads to `active` with
their turn still closed. In the last week this happened to 71 turns in 11
incidents, lasting 18 min on average and 70 min at most; 50 of those agents
finished normally. Upstream #4271 (0.45.0) removed the timer.
`reconcileDaemonReportedThreads` still revives any `error` thread the daemon
reports, open turn or not. The fork re-adopts a turn BB itself closed
(retracting its interruption rows) and otherwise revives only threads with a
turn or a pending request.

Related gap: the lifecycle table has no `active + stop.settled` transition,
so a provider that reports `interrupted` by itself leaves the thread
`active`. This is rare. Suggested issue title: `Do not revive a thread
without an open turn on reconnect`.

### Re-attribute thread origin when a plugin changes ID (2026-10-06)

Candidate from the Projects -> Initiatives move (T100); not filed. A plugin's ID
comes from its package name and BB refuses to change it on update, so a rename
is a new install. Settings, data, per-thread metadata and thread tabs move
through public APIs, but `threads.origin_plugin_id` does not: core writes it
only in `createThread`, and `UpdateThreadRequest` (SDK 0.4.87 d.ts L13484) has
no such field. About 400 threads keep `originPluginId: "projects"`, so the
plugin must accept both IDs in every origin check, and `threads.list({
originPluginId })` scans miss old threads.

- **Smallest operation:** an owner-only `bb plugin reattribute-threads <fromId>
  <toId> [--dry-run]` (or the API equivalent). Preconditions: `toId` installed
  and enabled, `fromId` disabled or removed. One transaction updates
  `origin_plugin_id` on archived and live threads, skips deleted ones, returns
  the exact thread IDs (so it can be reversed with `--thread-ids`), emits
  `thread:changed`, and is idempotent.
- **Better:** a `bb plugin rename <from> <to>` that also moves settings,
  secrets, kv, the data directory, metadata namespaces and plugin-panel tabs;
  core's plugin state snapshot/restore already covers most per-ID state.
- **Suggested issue title:** `Re-attribute thread origin when a plugin changes ID`.

### CLI aliases for plugin commands (2026-10-06)

Candidate from T100; not filed. A plugin registers exactly one top-level CLI
name (`PluginCliRegistration.name`; a second `bb.cli.register` is rejected),
and the `bb` CLI matches it exactly. The Initiatives plugin keeps `bb
initiative`, singular like `bb thread` and `bb project`, because coordinators,
workers, skills and an automation already call it; `bb initiatives` cannot also
exist without a second plugin. An optional `aliases: string[]` on the
registration, listed in help and checked against core names like `name`, would
let a plugin rename its command without breaking retained sessions.
Suggested issue title: `Allow aliases for plugin CLI commands`.

### Automations status and thread link from the same run (2026-10-04)

Builtin Automations showed `auto_nn4rn8yenp8` with `lastRunStatus: running`
for `arun_nwwqp-rbmzs` / `thr_zc8i477pv8`, while `lastRunThreadId` still linked
to the prior succeeded run's `thr_h7w8vwn5iy`. The fields matched after the
current run finished. BB should expose current status and thread link from
the same run, or identify current and completed runs separately. This belongs
in builtin Automations. No issue filed. Suggested title: `Keep Automations
run status and thread link consistent`.

### Plugin shutdown and reload recovery (2026-10-04)

An Initiatives reload exposed a plugin bug: its background sweep kept scanning
after the shutdown signal. A151 reproduced this with deferred native reads and
provided a plugin-side cancellation patch, now being implemented. BB 0.43.1
also has lifecycle limits worth addressing upstream:

- `stopServices` defaults to a five-second wait. If a service exceeds it,
  reload disposes the old instance without activating the candidate. Even
  after the service eventually settles, another reload is required to restore
  the plugin. Recover the pending reload automatically once the old instance
  is confirmed stopped, without running two instances together.
- `drainInvocations` also proceeds after its timeout; disposal then closes
  databases and invalidates SDK access while work may still be running.
  Preserve resources needed to settle already-issued operations and record
  their receipts, with an explicit shutdown/drain contract.
- Thread events can still reach the instance during disposal. Stop admitting
  new handlers, and expose shutdown cancellation to handlers already running,
  while allowing required receipt bookkeeping to finish.

The plugin fix stops new sweep work and cancels supported reads. A mutation
already sent to BB must still settle, so it cannot guarantee every shutdown
finishes within five seconds. The host should distinguish cancellable reads
from operations whose results still need recording.

Verified in BB 0.43.1's installed `start-server.js`: `stopServices`,
`onHungServiceSettled`, `disposePluginInstance`, `drainInvocations` and
`emitThreadEvent`. No issue filed. Suggested title: `Preserve in-flight plugin
receipts and recover reloads after delayed shutdown`.

### Bounded model inference for plugin advisors (2026-10-04)

A universal advisor can observe persisted thread activity in a plugin, but
automatic reviews using BB's configured provider accounts need a bounded
inference API for plugin callers. In BB 0.43.1 / SDK 0.4.87,
`experimental_aiServices` lets plugins provide helper inference; it does not
let them call the configured providers. An ordinary native agent session has
built-in and other plugins' tools. A different workspace and `accept-edits`
do not enforce a tools-less review, and hidden sessions still consume normal
dispatch capacity. Detaching them to suppress notices also loses native
parent ownership.

Expose structured inference with an explicit provider/model/effort, bounded
input and output, cancellation/deadline, usage receipts and ordinary resource
accounting. The host should enforce the allowed capabilities and authenticate
the calling plugin; plugins should not copy provider credentials, impersonate
workers or implement their own delivery/retry system. This would let an
advisor submit a compact evidence packet without running a full coding agent.
No issue filed. Suggested title: `Expose bounded tools-less inference to plugins`.

Observation can proceed independently. An explicitly configured external API
is another possible inference transport; it requires its own credentials and
does not reuse BB subscriptions. Additional candidates from the independently
reviewed Advisor study:

- **Enforced tool permissions.** A session tool allowlist and a true read-only
  mode should cover native tools and other plugins' tools. Current audit
  instructions describe permitted work; they are not a filesystem sandbox.
- **Owned helper lifecycles.** Plugin-created helpers need explicit ownership,
  cancellation on owner Stop or disable, notice routing and visible resource
  accounting. Keep ordinary capacity limits; hidden threads need no exemption.
- **Complete change attribution.** Include shell edits and exact before/after
  state in per-thread evidence. Shared-checkout diffs describe repository state
  and cannot establish which worker made an edit.
- **Stable history notifications and usage.** Stabilize event notifications and
  provide per-turn usage across providers. Add bounded history/file reads with
  explicit truncation: compacting a full response in a plugin does not reduce
  native IO or peak memory.
- **Authenticated action provenance.** Expose the caller of plugin RPCs and
  authoritative user responses so plugins can distinguish user approval from
  an agent's acknowledgement. Gate settings actions where supported. This does
  not prevent a full-permission agent from editing local plugin source or data;
  such changes can only be made visible at this layer.

No related issues filed. These are capability candidates, not implemented
Advisor features; the revised proposal is still under review.

### Compact plugin interaction prompts

Verified in BB 0.43.1 / SDK 0.4.87 and the installed frontend bundles (which
omit source maps; the symbols below identify the shipped components):

- `workspace-checkout-display-BY4OfVwL.js`, `F0`, the plugin request renderer
  (`plugin-interaction-shell`): always inserts a paragraph before the renderer.
  It says “Requested by <pluginId>” for cancellable plugin requests, or “The agent
  asks through <pluginId>” for provider requests. The plugin ID comes from the
  interaction origin, not a description or title field.
- The same bundle's `A$`, the shared interaction shell: renders “From <title>”
  when expanded and given `sourceThread`. Its origin link takes up to 40% of the
  header while the expanded heading uses `whitespace-normal`.
- `SplitWorkspaceRoute-DkpKauH2.js`, `Wd`, the propagated-child interaction
  renderer: supplies `sourceThread: {href, title: childTitle}` and the child's
  thread ID. Direct-thread rendering omits `sourceThread`. Changing the plan's
  request title cannot remove either attribution; changing its thread ID would
  change routing and ownership.

On Erwin's phone, that origin link squeezed a shortened heading into five lines,
then “Requested by Plans” repeated attribution below. Plans now hides both rows
with a disposable content-script stylesheet scoped to
`data-request-kind="plans/plan-review"` and the shell's DOM markers, while keeping
the real interaction origin and thread ID. It also ellipsizes the host heading.
This is a tested DOM fallback, not an SDK presentation contract; changed host
markup can bring the labels back. An unstyled host `fieldset` additionally uses
`min-width: min-content`; Plans contains its body's intrinsic width to avoid
mobile overflow.

Requested host change: add compact/provenance presentation options to
`PluginPendingInteractionRegistration`, pass them to the plugin request renderer
and shared shell to omit both attribution elements, and allow an ellipsized
heading with responsive actions. Set `min-width: 0` on the renderer fieldset.
The current request/registration typings expose none of those options.

Status: plugin cleanup implemented here; no upstream issue filed.
Suggested issue title: `Add a compact layout for plugin interaction prompts`.
File in [BB issues](https://github.com/get-bb/bb/issues).

### Provider-independent thread handoffs

Expose a native handoff operation that atomically reuses the source environment,
records the source thread and context boundary, and permits selecting a new
provider/model with a bounded context seed. The source should keep running unless
stopping it is requested separately. Validate project, host, permissions, and
source availability at creation time.

Verified against BB 0.42.1 / SDK 0.4.47: `threads.update` supports same-provider
model/reasoning overrides, but `threads.spawn.sourceThreadId` requires an
`originKind`, whose only supported value is `fork`. Forks require a cloneable
session on the same provider. Voice Mode therefore stores handoff provenance in
its operation receipts and seeds a new root thread with recent messages; the
native sidebar cannot display that relationship.

Status: plugin fallback implemented here; no upstream issue filed.
Suggested issue title: `Add provider-independent thread handoffs with source provenance`.
File in [BB issues](https://github.com/get-bb/bb/issues).

### Update thread permissions and service tier without dispatch

BB 0.42.1 / SDK 0.4.47 accepts model and reasoning overrides in
`threads.update`, but permission mode and service tier only on create/send.
Expose sticky next-turn updates for both, with provider validation and native
host/parent ceilings, without sending a dummy message or restarting work.
The MCP supports those fields on create/send and reports the standalone gap.
Filed automatically as [BB #3401](https://github.com/get-bb/bb/issues/3401)
and closed by the owner on 2026-09-10 as not planned, because the auto-filed
text had not been reviewed. Rechecked 2026-09-12: BB 0.43.1 / SDK 0.4.87 still
has no `permissionMode` or `serviceTier` on `threads.update`. Candidate for
refiling after review.

### MCP code-mode boundary

bb-mcp 0.4 replaced scoped thread-management tools with full-SDK code mode:
the sandbox runs caller JavaScript with the token's owner-level access (files,
terminals, plugin administration — all of `bb.sdk`). Both tools require a trusted caller. Remaining
native boundaries are the standalone permission/service-tier update and atomic
idempotency requests noted above and below. No new upstream issue is needed.

### Follow-ups before a scheduled thread's first run

BB 0.42.1 accepts a scheduled first instruction but rejects a follow-up without
an explicit model before that first turn initializes: `no stored execution
model`. Specifying the creation model on the follow-up succeeds (verified in
`pulse-ui`). Core should resolve the model from the queued initial execution
options or normal defaults. The MCP documents the explicit-model workaround.
No upstream issue filed yet; suggested title: `Resolve execution defaults for
follow-ups before a scheduled thread starts` in
[BB issues](https://github.com/get-bb/bb/issues).

### Durable idempotency for thread creation and messaging

BB 0.42.1 / SDK 0.4.47 does not accept caller idempotency keys on public
`threads.spawn` or `threads.send`. BB can commit before a plugin records the
response, leaving an ambiguous crash/reload boundary. Core should atomically
deduplicate requests and expose durable request lookup. The MCP plugin retains
`outcome_unknown` records and requires reconciliation instead of redispatch.
Filed automatically as [BB #3396](https://github.com/get-bb/bb/issues/3396)
and closed by the owner on 2026-09-10 as not planned, because the auto-filed
text had not been reviewed. Rechecked 2026-09-12: BB 0.43.1 / SDK 0.4.87 still
has no idempotency key on `threads.spawn` or `threads.send`. Candidate for
refiling after review.

MCP monitoring also reconciles pending plugin prompts through the interactions
API; [BB #3397](https://github.com/get-bb/bb/issues/3397) was fixed in BB 0.43.0
by [PR #3398](https://github.com/get-bb/bb/pull/3398).
Data-preserving source changes remain necessary for this populated plugin;
the related source-rebind request is
[BB #2297](https://github.com/get-bb/bb/issues/2297). Follow the stable-clone
fallback above until a managed Git/path switch exists.

### Thread- or environment-scoped plugin install sources

BB 0.42.1 maps one plugin ID to one installed source globally, so two threads
cannot live-test the same plugin concurrently — a `path:` move during one
thread's verification affects every client. This is the structural limit the
one-child-per-plugin rule in this repository works around by serializing
verification per plugin. Expose an install-source scope (per environment or
per thread) or a dedicated test channel so parallel work on one plugin is
possible. Related: the source-rebind request in
[BB #2297](https://github.com/get-bb/bb/issues/2297). No upstream issue filed
yet; suggested title: `Scope plugin install sources per environment or
thread`.

### Hide the options button on plugin sidebar rows

BB 0.42 always shows a hover ellipsis on plugin nav rows. The menu is only
Hide from sidebar and Customize sidebar. Those actions stay available from
right-click and More > Customize sidebar. There is no per-row or global
visibility option.

The theme hides the button with CSS on
`data-sidebar-navigation-item` / `.bb-sidebar-hover-actions`. Automations is
special-cased by BB to `__bb__/automations` but still uses the plugin row.
Thread rows and built-in New thread / Search / Extensions use different
markup and stay unchanged.

This belongs in BB's sidebar nav. A plugin CSS override will break if those
selectors change.

Status: implemented here. No upstream issue filed.
Suggested issue title: `Allow hiding the plugin sidebar options button`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).

### Recursive thread archiving

BB's native archive action archives a thread and its direct children, but not
all descendants. Make this recursive across sidebar actions, other menus, and
keyboard shortcuts. The Threads plugin currently collects the descendant tree
and archives deepest first through public SDK calls. A server-owned operation
should handle concurrent child creation and reparenting consistently, preserve
BB's lifecycle cleanup, and report partial failures.

### Editable plugin diff renderers and Git targets

Allow a plugin to edit a live working file inside BB's native diff viewer.
`experimental_diffRenderer` (BB 0.42.1) passes only patch text, path, display
options, optional complete sides and `Original`: no environment or host
identity, revision target, file hash, or save/refresh actions, so a
replacement can only render. Extend the contract with source and revision
identity and optional live-file read/save/refresh; keep historical and
patch-only callers read-only and `Original` as the fallback. Two smaller gaps:
`commandPaletteAction` has no shortcut field, so ⌘D cannot be pointed at a
plugin's Changes tab, and the diff panel's frame (scope picker, file list) has
no replacement slot.

Add explicit staged and unstaged diff targets and index-content reads. The
current targets are `uncommitted`, `branch_committed`, `all` and `commit`;
`uncommitted` combines index and unstaged changes, and `diffPatch` only reads
patches. Any stage, unstage or revert API should check disk/index generations
and report a stale patch as a conflict.

Expose raw porcelain status or an `unmerged` flag on
`environments.status().workspace.workingTree.files`. SDK 0.4.47 folds `AA`
(both added) into `A`, so a markerless both-added conflict looks like a normal
addition; the editor blocks `U` conflicts and conflict markers but cannot
detect this case.

Pierre 1.4.1 exposes search, replace and find-again only through editor key
commands; the plugin uses a reserved key binding for toolbar search. A public
command method would remove that DOM dependency.

For editor lifecycle support, add plugin tab dirty state, close negotiation,
retitle and line-location delivery to file openers. File removal needs an
expected-hash precondition, and revision reads need file mode metadata so a
restored file can keep its executable bit.

Status: recorded locally on 2026-09-07; no upstream issue filed.
Suggested issue titles: `Pass semantic edit context to plugin diff renderers`,
`Expose staged and unstaged Git targets with guarded patch actions`, and
`Add dirty state and lifecycle controls for plugin editor tabs`.
File separate requests in [BB issues](https://github.com/get-bb/bb/issues).

### Correct default-branch metadata for project checkouts

BB 0.43.1 reports the currently checked-out branch as both `branchName` and
`defaultBranch` for a `project-checkout` environment, even when the checkout is
on a feature branch. `environments.status().workspace.branch.defaultBranch`
repeats the same value. This makes consumers compare the feature branch with
itself and hide its committed changes. Observed on 2026-09-18 in environment
`env_95ub9djwfn`: `cherry/native-extensions` was reported as the default even
though the repository default is `main`.

Core should resolve the project source's Git default branch on its owning host
and expose it consistently in both environment responses. The editor plugin
works around this by resolving `refs/remotes/origin/HEAD` through its host
entry and comparing against its remote-qualified ref. Status: workaround
implemented locally; no upstream issue filed.
Suggested issue title: `Project checkouts report the current branch as the default branch`.
File in [BB issues](https://github.com/get-bb/bb/issues).

### Share individual threads with guests

Add sharing for individual BB threads, with read-only access as the first
priority. Recipients should be able to open a shared conversation in a browser
without access to other threads, projects, files, or instance settings.

Let the owner preview the shared content, choose whether future messages are
included, and revoke access. Tool output and attachments should require explicit
selection before sharing.

As a later extension, allow guests to log in and send messages to threads for
which the owner grants permission. Identify each sender and keep agent approval
decisions with the owner. Sending messages can trigger agent actions in the
owner's environment, so read and send permissions must be separate and enforced
by the server.

This belongs upstream in BB's authentication, thread permissions, and Connect
support. Verified against BB 0.42.1: `bb connect` describes shared ports as
owner-session-only. The [BB configuration documentation](https://github.com/get-bb/bb/blob/main/docs/configuration.md)
also requires the owner's account session; these URLs are not guest links.

Status: recorded here; no upstream issue filed.
Suggested issue title: `Thread-scoped guest sharing with read-only links and optional messaging`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).

### Favorite models across providers in one selector tab

Add a Favorites tab to the model selector. Users should be able to star models
from different providers and select them from one list without changing provider
tabs first.

Requested behavior:

- Add a star control to each model row. Store favorites by provider ID and model
  ID, since the same model can be available through more than one provider.
- Show saved models together in a Favorites tab, with each model's provider
  name or icon. Selecting a favorite must select both its provider and model.
- Save favorites between sessions and remember the selected tab. Keep reasoning
  level and service tier valid for the selected model.
- Keep unavailable favorites visible with a clear reason and an unstar action.
  Do not silently select a different provider or model.
- Support keyboard navigation and mobile touch controls in both new-thread and
  existing-thread selectors.

Verified on 2026-09-07 against installed BB 0.42.1. The bundled SDK's
`packages/plugin-sdk/src/app-contract.ts` exposes
`experimental_ProviderModelPicker` with a controlled selection, routing,
`allowProviderChange`, alignment, disabled state, and class name. It exposes no
custom tab or favorites option. The frontend registration contract has no
model-selector replacement slot. The installed picker renders provider tabs
and the selected provider's model options.

This belongs in BB's shared model picker and preference storage. A plugin can
render its own picker or modify the DOM through a trusted content script, but
adding a tab to the built-in selector would depend on internal UI details.
If BB wants plugins to supply these lists, add a model-picker tab API that
passes provider/model selections through the host's normal selection logic.

Status: recorded here; no upstream issue filed and no plugin installed.
Suggested issue title: `Add a Favorites tab for models across providers`.
File the request in [BB issues](https://github.com/get-bb/bb/issues), with the
requested behavior above. Check new and existing threads, duplicate model names
across providers, unavailable models, persisted preferences, keyboard use, and
mobile layout.

### Name continuation threads after the issue or feature

Continuing from another thread should produce a task name, not a title such as
`Continue from @thread:thr_esipgqyceh`.

Verified on 2026-09-07 against installed BB 0.42.1. In
`src/services/threads/title-generation.ts`, `shouldGenerateThreadTitle` requires
at least five words. `Continue from @thread:...` has three words, so metadata
generation returns `too-short`. The fallback copies up to 80 characters from
the prompt. Even when generation runs, its input is that shortened prompt,
without resolving the source thread's task. The live continuation
`thr_eqch4zryft` has no generated title and displays its raw continuation
prompt, although its source thread is named `Edit files in sidebar`.

Requested behavior:

- Resolve continuation references before generating the title. Use the source
  task context and the new instructions to name the issue or feature.
- For a continuation with no new task instructions, use the source thread's
  meaningful title as the fallback. Do not apply the five-word threshold to
  this case or expose a raw thread ID as the task name.
- If the new instructions change the task, generate a title for that task
  instead of copying the old title. Preserve names explicitly set by the user.
- Handle unavailable source threads without failing thread creation. Keep the
  fallback useful, and avoid copying another unresolved continuation prompt.

This belongs in BB's thread metadata generation, which also supplies branch
names. The Threads plugin displays BB's stored title and fallback. A sidebar
label override would leave other BB views with the unclear name. The public
SDK has a rename action but no dedicated title-generation hook.

Status: recorded here; no upstream issue filed. Manual sidebar renaming is
available through PR #11, but does not correct automatic naming.
Suggested issue title: `Name continuation threads from the referenced task context`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).

### Change an installed plugin's Git ref without removing its data

Add a source-change operation to BB's CLI and plugin API. It should support
switching between Git and local paths, as well as changing a Git ref. Validate
and build the target before activation, preserve settings, secrets, schedules,
and stored data, and retain a rollback source. This supports local development,
PR-branch verification, and returning to `main` after merge.

Verified against BB 0.42.1: `plugin source` is read-only, `plugin update` keeps
the current ref, and install refuses an existing managed plugin ID from a
different ref. Removal deletes settings, secrets, and schedules.

Rechecked on 2026-09-09 for `editor`: installing the HTML-preview
worktree over its Git `main` installation returned HTTP 422, with
`plugin id "editor" is already installed ...; remove it first`.
The Editor has saved settings, so this command could not activate the change.
The user then explicitly authorized removal and reinstallation. After backing
up the plugin directory and exporting its settings, installation from the
worktree succeeded with the same `editor` ID. All seven settings were
restored and verified. This was an explicit exception, not an in-place switch.

Status: no upstream issue filed. Suggested issue title:
`Allow changing a plugin Git ref while preserving plugin data`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).


### Share Pierre's editing API with plugins

Expose `@pierre/diffs/edit` through BB's shared frontend runtime, alongside
`@pierre/diffs` and `@pierre/diffs/react`. The Editor plugin needs Pierre's
editing API, which the current runtime mapping does not expose. Until that
API is available, the plugin ships its own prebuilt Pierre assets in Git.

Sharing the editing API, with a compatible worker/highlighter integration,
would let the plugin use BB's Pierre copy. This would remove the separate
asset bundle and avoid competing custom-element definitions and theme
registries. Verify the editor and worker APIs together before removing the
plugin's bundle.

Status: no upstream issue filed. Suggested issue title:
`Expose @pierre/diffs/edit to plugin frontends`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).

### Pierre caret reveal uses the wrong scroll coordinates

Pierre 1.4.1's `Editor.#scrollToLine` places its fallback reveal probe at a
document offset inside a container positioned at the rendered window. Native
`scrollIntoView` adds that window offset again; repeated reveal attempts can
pin Editor at the bottom and make line 1 unreachable. A39 reproduced this,
and A44 verified that large files also require CodeView's logical scrolling
API because physical `scrollTop` excludes `scrollPageOffset`.

Pierre should route caret reveals through CodeView's logical scroll API or
position the probe in the correct coordinate space, covering paged files too.
The local workaround is built, reloaded and verified under T26 against the
actual shipped bundle, including an 800,001-line file with a nonzero page offset.

Status: no upstream issue filed. Suggested issue title for Pierre's maintainers:
`Correct Editor caret reveal coordinates in virtualized and paged files`.
BB can consume the corrected Pierre version when available.

### Usage popup: compact header and visible provider tabs

The original popup belongs to BB's built-in `provider-usage` plugin. This
collection now provides `provider-usage-compact` as a local replacement through
BB's footer API. The same layout changes can still go upstream in BB's
`plugins/provider-usage` source.

The original built-in frontend has an `overflow-x-auto` provider tab list. Each tab is
`h-10 w-8`, while the machine selector and action buttons are `h-7` or `size-7`.
The machine selector shows a name up to `max-w-32` wide. This leaves too little
room for the tabs. The extra bar below the active-tab underline is the horizontal
scrollbar. Devin is the fourth provider, after Codex, Claude Code, and Cursor,
and is hidden in that overflow in the reported screenshot.

Requested changes:

- Replace the machine-name trigger with a machine icon. Keep the current machine
  name in a tooltip and accessible label, and keep full names and connection
  states in the selection menu.
- Align provider tabs, machine selection, and refresh on one row with consistent
  control heights, icon alignment, and spacing. Keep one clear active-tab marker.
- Fit all four current provider tabs at the reported popup width without a
  horizontal scrollbar. At narrower widths or with more providers, keep every
  provider reachable through an explicit overflow control or another accessible
  layout. Do not just hide the scrollbar and leave tabs clipped.
- Remove the `Collapse provider usage` button. Verify that clicking outside and
  pressing Escape dismiss the popup, and that the machine menu remains usable.
- Keep provider discovery based on `capability: "usage"`; do not hard-code a
  provider list or add a separate Devin usage request.

Verified on 2026-09-06 against the running app: `bb provider list` reports
`acp-devin`, owned by `devin`, with `maintenance.usage: true`. A forced
`provider-usage` `getUsage` RPC for the connected machine returned all four
providers and valid Devin usage with `status: "ok"`, a plan label, and a weekly
window. The backend already loads usage-capable providers through
`bb.sdk.providers.list` and `bb.sdk.system.usageLimits`. The frontend renders
that list without a provider allowlist. Devin needs a layout fix, not another
provider implementation.

Acceptance checks: long machine names, all four current providers, additional
providers, narrow popup widths, keyboard tab selection, machine switching,
refresh, outside-click dismissal, Escape, and visible focus indicators. Verify
that Devin's existing usage window renders when its tab is selected.

Status: implemented in [Provider usage compact](plugins/provider-usage-compact/README.md).
No upstream issue filed. The built-in plugin can be enabled again to roll back.
Live checking also found that BB handles Escape but does not handle outside
clicks for footer disclosures. Our plugin adds a scoped listener for that action;
the same behavior should be added to the upstream footer.
Suggested issue title: `Usage popup: compact machine selector, align controls, and expose overflowing provider tabs`.
File the request in [BB issues](https://github.com/get-bb/bb/issues), with the
reported screenshot and the evidence above.

### Hide unused providers from selection menus

Add a per-provider visibility setting to BB's provider and model selection menus.
Users should be able to hide providers such as Pi or Hermes without disabling
other providers or preventing existing threads from using them.

Verified on 2026-09-06: Pi has its own `provider-pi` plugin and can be disabled
separately. Hermes is `acp-hermes-agent`, registered by `provider-acp` alongside
Cursor, Grok Build, and OpenCode. The installed ACP plugin exposes `customAgents`
but no per-provider disable setting. BB's general settings expose provider order
and a default provider, but no visibility list.

This belongs in BB's core provider selection settings. Hiding a provider should
remove it from new selections while preserving existing threads and its stored
configuration. Keep visibility distinct from provider registration and plugin
activation.

Status: Pi disabled locally at the user's request; Hermes remains available.
No upstream issue filed.
Suggested issue title: `Allow hiding individual providers from selection menus`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).

### Plugin SDK: map the call owner's client to an enrolled machine

Voice Mode exposes machine discovery and optional host selection for hidden
workers. The existing `bb.sdk.system.config().primaryHostId` supplies the default
machine; this replaces the earlier project-count heuristic and resolves the
previous request to expose the primary host.

The remaining gap is caller identity: the frontend SDK does not identify which
enrolled machine, if any, owns a browser or desktop client. Platform and browser
information cannot distinguish two Macs, and the viewed thread's environment
may be on another machine. Expose a host-resolved client identity with an optional
enrolled host ID and documented behavior for remote browsers and unbound devices.
Keep this distinct from authorization to control that machine.

Voice currently supplies a bounded client-reported device descriptor and leaves
its host ID unknown. For computer use, the assistant uses the machine named by
the user or asks which machine to target. This belongs upstream in BB's client
identity and plugin context APIs.

Status: verified against BB 0.42.1 / SDK 0.4.47; no upstream issue filed.
Suggested issue title: `Plugin SDK: expose caller client identity and optional enrolled host`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).

### Mobile: keep an active voice call alive when the screen locks

The plugin no longer hangs up when the phone screen locks: it holds the call,
marks the microphone suspended, and revives it when the app returns to the
foreground. A screen wake lock keeps the phone awake while the call runs. But the
plugin cannot capture or play audio while the BB app is in the background, because
the iOS webview pauses media capture and playback when it hides. A held call
therefore goes quiet under a lock and only resumes on unlock.

For true hands-free use while walking, the BB iOS app should let an active voice
call keep audio in the background, for example with a `voip` or `audio` background
mode and an audio session that stays active. Then a locked phone can still hear
and answer.

Status: recorded here; no upstream issue filed.
Suggested issue title: `Mobile: allow background audio for an active voice call`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).

### Mobile: choose Steer or Queue from the Send button

When Steer is the default send action, desktop users can press Command+Enter
to queue a message. Mobile users need a touch control for the same choice.

Allow a long press on Send to open a menu with **Steer now** and **Queue next**.
A normal tap should keep the configured default. Opening or dismissing the
menu must not send the message. A visible menu arrow could also expose the choice.

This belongs in BB's core composer. Both actions already exist, but the plugin
API has no dedicated way to change the built-in Send button's behavior.

Status: recorded here; no upstream issue filed.
Suggested issue title: `Mobile: long-press Send to choose Steer or Queue`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).

### Dictation: choose Stop and insert or Stop and send

Currently, stopping dictation inserts the transcript into the message draft.
Sending requires waiting for transcription to finish, then pressing Send.

Provide two actions while recording:

- Secondary: **Stop and insert** transcribes into the draft for review.
- Primary: **Stop and send** transcribes, then sends the completed draft with
  its attachments automatically, without a second click.

Show transcription progress and allow cancellation. Send only after successful
transcription; a cancelled or failed transcription must not send the message.

This belongs in BB's core composer. The plugin API does not expose recording
controls or transcription completion, and its composer submission API supports
scheduled sending only.

Status: recorded here; no upstream issue filed.
Suggested issue title: `Add Stop and send to voice dictation`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).

### Voice questions and approvals

Voice workers use native BB questions and approvals. Ada reads their IDs, subjects,
and reasons, then uses `threads.interactions.respond` or `resolve` after a later
spoken answer. Archive also requires a spoken preview and later confirmation.
The earlier plugin-waiter workaround and proposed requestInput ID API are no longer
needed for this path.

### Voice background updates

Voice records native worker events in its inbox and groups updates by watched root.
The live model receives them at a quiet boundary. Critical questions, approvals,
and failures stay pending until resolved. There is no hidden coordinator receiving
background messages, so the earlier consume-and-coalesce dispatch proposal is no
longer needed by Voice.

### Native UI command results for plugins

Voice Mode now uses local SDK navigation, composer bindings, and file previews.
In SDK 0.4.47, `toThread`, `toProject`, and sidebar `open` return no result.
Sidebar `open` ignores unknown IDs and may fall back from a split to ordinary
navigation. File preview returns an acceptance boolean, not rendering status.
It also depends on the calling surface: BB 0.42.1 gives the app overlay a
default handler that returns false, while page-level surfaces supply a preview
handler. Voice binds the active page capability instead.
Voice can observe route and composer state, but cannot derive every native
placement or preview outcome from these return values.

A request-scoped result from native UI methods could report the resolved target,
actual placement, and an unavailable or cancelled outcome. File preview could
separately report accepted and loaded. This would remove plugin-specific waits
and avoid claims based only on dispatch. It should remain local to the calling
client and preserve BB's native permission and navigation rules.

Status: recorded here; no upstream issue filed.
Suggested issue title: `Return scoped outcomes from native plugin UI actions`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).

### Long-running plugin tool calls: heartbeat Cursor and abort orphaned calls

The Plans plugin blocks `plans_submit` on `bb.ui.requestInput` so a review
works like a native user question. With Codex the call held for 95 s and 63 s
and returned the decision in-turn. With the Cursor ACP provider the call failed
after 60 s with `MCP error -32001: Request timed out`, while the plugin's
`execute` kept running: its `signal` was not aborted, so the interaction stayed
pending and the wait counted as attended. BB fixed the same client timeout for
opencode with progress heartbeats in
[PR #1945](https://github.com/get-bb/bb/pull/1945).

Requested behavior:

- Send MCP progress heartbeats to Cursor's client while a plugin tool call is
  pending, as for opencode.
- Abort the tool call's `signal` when the provider abandons the request
  (timeout, turn end), so plugins can release held interactions.
- Expose a provider capability such as `supportsLongRunningToolCalls` in
  `PluginAgentConfigurationContext`, so plugins can withhold blocking tools
  without a provider id list. The plugin currently keeps a
  `nonBlockingProviders` setting defaulting to `acp-cursor`. On those
  providers it holds the review prompt server-side without blocking and
  delivers the decision as a thread message, because a finished background
  shell command does not wake an idle Cursor agent; only a message does.

Also observed: a thread spawned right after `bb plugin update` still resolved
the previous global-skills snapshot (`/Users/erwin/.bb/runtime/global-skills/
<old hash>/skills/plan-review/SKILL.md`), so the agent read the stale skill.

Verified on 2026-09-07. No upstream issue filed. Suggested issue title:
`Plugin tool calls: heartbeat Cursor's MCP client and abort orphaned calls`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).

### Mobile panel shell: scope `select-none` to the drag handle

On phones BB renders the secondary panel inside
`div.fixed.inset-y-0.right-0 … touch-pan-y select-none`. Every plugin panel
inherits `-webkit-user-select: none` from it. In WebKit (iOS Safari and the
mobile app) that blocks two things inside a plugin: long-press text selection,
and painting of CSS Custom Highlight API ranges, which WebKit treats like
selection and skips under `user-select: none`. Chromium paints them regardless,
so desktop hid the problem. The Plans plugin now sets `select-text` on its
document; a plugin that renders selectable content should not have to know
about the shell's rule.

Requested behavior: keep `select-none` on the drag handle and header chrome
only, or add `select-text` to the panel content slot.

Reproduced on 2026-09-08 in Playwright WebKit 26.6 with the iPhone 15 profile
against BB 0.42.1: `plugins/plans/scripts/mobile-probe.mjs` reports the
blocking ancestor and `--engine-only` shows the same `Highlight` painting
outside a `select-none` subtree and not inside it. No upstream issue filed.
Suggested issue title: `Mobile panel shell applies select-none to plugin
content, blocking selection and CSS highlights in WebKit`. File the request in
[BB issues](https://github.com/get-bb/bb/issues).

### Detect dev-server ports and offer one-click Connect sharing

BB Connect can already share an HTTP port: `bb connect expose <port>` from a
thread on any enrolled host returns an owner-session URL such as
`https://<host-label>--<port>.<base-domain>` through the getbb.app tunnel, and
`unexpose`/`shares` manage it. Discovery is the gap: nothing notices that a dev
server bound a port, so the user or agent must know the port and run the
command. Agents currently rely on the `share-server-links` skill to expose the
port and hand back a link.

Requested behavior:

- Detect newly listening HTTP ports on enrolled hosts and surface them in the
  UI — for example a share affordance on the terminal that started the server,
  a shares panel, or a notification with a one-click expose action.
- Optionally auto-expose ports bound by processes BB launched, behind a
  per-project or per-host opt-in with an allowlist/denylist.
- Unexpose automatically when the process exits or the port closes, or mark the
  share stale.
- Keep shares owner-session-only by default; any wider audience stays explicit.

Verified on 2026-09-12 against installed BB: `bb connect expose` works and the
instance is paired (`https://erwin.getbb.app`), but there is no port detection
or UI affordance. A plugin could poll `ss`/`lsof` and call the CLI, but native
detection has better process and lifecycle context than port-scanning
heuristics.

Status: recorded here; no upstream issue filed.
Suggested issue title: `Connect: detect listening dev-server ports and offer one-click or automatic sharing`.
File the request in [BB issues](https://github.com/get-bb/bb/issues).

### Thread plugin metadata: change events and frontend access

BB 0.43.1 adds per-thread plugin metadata (`threads.getPluginMetadata` and
`updatePluginMetadata`, seedable on spawn and fork). A metadata update emits
no plugin lifecycle event and no realtime notification, and plugin frontends
cannot read it: thread panel props, sidebar thread rows, and plugin realtime
omit it, so a plugin needs its own RPC plus its own realtime signal. Add a
`thread.pluginMetadata.updated` event and a frontend read path.

Status: recorded 2026-09-12; no upstream issue filed. Suggested issue title:
`Emit an event and expose a frontend read path for thread plugin metadata`.
File in [BB issues](https://github.com/get-bb/bb/issues).

### Synced UI preferences: frontend access for plugins

BB 0.43.0 syncs sidebar preferences through `system.uiPreferences` with
compare-and-swap revisions and a `ui-preferences-changed` realtime message.
Only the backend SDK can read or write them. A plugin frontend has no hook and
no core realtime feed, so a thread-list replacement that wants to honour the
user's grouping and sort must proxy through plugin RPC and poll on focus.

Status: recorded 2026-09-12; no upstream issue filed. Suggested issue title:
`Expose synced UI preferences to plugin frontends`.
File in [BB issues](https://github.com/get-bb/bb/issues).

### Plugin thread lists: nesting primitive and keyboard nesting

BB 0.43.0 adds drag-to-nest in the native sidebar (dnd-kit, `threads.update`
with `parentThreadId`). Plugin thread lists inherit none of it: the plugin
sidebar action API has open, pin, read, rename, archive, and delete, but no
reparent or section move, and there is no shared row DnD primitive. Native
also has no keyboard or mobile "make child of" action.

Status: recorded 2026-09-12; the Threads plugin ports the native behaviour
instead. Suggested issue title: `Expose thread nesting to plugin thread lists
and add a keyboard nest action`.
File in [BB issues](https://github.com/get-bb/bb/issues).

### Live badges on sidebar footer items (2026-10-06)

Sidebar footer items (`experimental_sidebarFooter`) are static icon buttons
with a fixed label. A plugin cannot show a value, badge, or warning dot on
one. `machine-load` gets a live gauge by registering an app icon
(`experimental_icons.register`) whose component reads its own store, then
naming that icon in the footer item. This works because BB 0.43.1 resolves
footer icons through the app icon registry. That behavior is undocumented, the
component renders outside the plugin's style scope and React context, and the
tooltip cannot carry current values. A supported `badge`, or a small
`component` for the button face plus a dynamic label, would make it
deliberate. No issue filed. Suggested title: `Plugin sidebar footer items:
live badge or icon component with a dynamic label`.

### Plugin thread lists: the current route (2026-10-06)

`experimental_threadList` components receive `activeThreadId` and
`activeProjectId`, which are null on every other page. The Sidebar's Advisor
entry needs to know when the Advisor's plugin page is open to show itself as
selected, so it reads `window.location.pathname` and listens to the Navigation
API's `currententrychange` (falling back to `popstate`) in
`plugins/sidebar/lib/use-pathname.ts`. A `pathname` (or active nav panel) prop
would make this supported. No issue filed. Suggested title: `Plugin thread
lists: pass the current route path`.

### Enumerable host icon names

`experimental_Icon` renders host icons by name with a fallback, but the SDK
exports no list or literal union of valid names. This collection generates one
from bb source with `scripts/host-icon-names.mjs`. Already reported upstream
as [BB #1859](https://github.com/get-bb/bb/issues/1859), open.

### Heading IDs on host Markdown

BB's `Markdown` renderer emits headings without `id` attributes, and a
same-document anchor link routes to the app root rather than scrolling. The
Editor plugin's preview intercepts the click and matches the anchor to a
heading by a GitHub-style slug of its text; duplicate heading texts collapse
to the first match, and any change to bb's slug rules would silently diverge.
Emitting heading ids (and letting same-document anchors scroll to them) would
let plugins drop the shim.

Status: recorded 2026-09-13; no upstream issue filed. Suggested issue title:
`Markdown: emit heading ids so anchor links can scroll`.
File in [BB issues](https://github.com/get-bb/bb/issues).

### Account Pooler coverage for ACP providers

The bundled Account Pooler proxies only Claude and Codex. Checked 2026-09-12
against bb 0.43.0 and the vendors' documentation: bb can inject environment
into any ACP agent, so a pooler could reach Cursor (documented endpoint and
auth-token overrides; API keys feasible, OAuth refresh undocumented), Grok
Build (API-key mode only), and OpenCode (per underlying provider; ChatGPT
through the existing Codex adapter). Devin has no base-URL or token override,
but Cognition permits copying its credentials file between the user's own
machines, so only credential distribution would work there. Hermes needs an
auth override it does not offer.

Status: recorded 2026-09-12; no upstream issue filed. Suggested issue title:
`Account Pooler: adapters for Cursor, OpenCode, and Grok Build`.
File in [BB issues](https://github.com/get-bb/bb/issues).

### Theming and color hooks

The Theme plugin (`plugins/theme`) colors BB's tool glyphs, chat code blocks,
mention pills, Markdown headings and provider marks through a `bb.themes`
stylesheet and an `experimental_providerIcon` registration. Verified against
BB 0.43.1 / SDK 0.4.87: none of those surfaces has a token or attribute meant
for theming, so `themes/color.css` keys on DOM contracts (`data-icon` glyph
names, `data-timeline-row-id`, `data-plan-step-status`,
`data-markdown-preview`, `.bb-code-highlight`) and
`plugins/theme/host-contract.test.ts` greps the installed bundle for each
string after every BB upgrade. Six host changes would replace those rules:

- **Row kind and status attributes.** In
  `apps/app/src/components/thread/timeline/ThreadTimelineRows.tsx`, on the
  element that already carries `data-timeline-row-id`, add
  `data-timeline-row-kind`, `data-timeline-work-kind` and
  `data-timeline-row-status`. Makes every `[data-timeline-row-id]
  [data-icon="…"]` selector in `color.css` unnecessary and lets a palette tint
  failed rows and turn rows without knowing icon names.
- **Chat code tokens in the documented palette.** Move the sugar-high `--sh-*`
  tokens from `apps/app/src/components/ui/markdown-code-highlight.css` into
  `apps/app/src/components/ui/theme.css` so built-in, custom and plugin
  palettes all carry chat code colors, and ship a vivid variant. Our
  `.bb-code-highlight` override block becomes a plain token block, or goes
  away if the vivid variant is adopted.
- **Per-kind glyph and pill tokens.** Have `TimelineLeadingIcon` in
  `apps/app/src/components/thread/timeline/TimelineRowHeader.tsx` read
  `--glyph-command`, `--glyph-file`, `--glyph-edit`, `--glyph-web`,
  `--glyph-agent`, `--glyph-attention` and `--glyph-error`, and split the
  `--pill-*` tokens in `theme.css` into `--pill-thread-*` and `--pill-file-*`.
  Replaces every glyph rule and the pill block, and closes the gap that file
  pills currently share the purple thread tint because there is one pill
  token set.
- **Role surface tokens.** For the user bubble in
  `apps/app/src/components/ui/ConversationMessageContent.tsx` (`rounded-xl
  border-border-seam bg-surface-recessed`), add `--surface-user-message` and a
  `data-message-role` attribute; `data-message-column` sits on both roles, so
  it cannot distinguish them. We ship no rule for this today because there is
  no hook.
- **Brand tints for bundled providers.** `plugins/provider-pi` declares
  `strings.iconTint`; `plugins/provider-claude-code`, `plugins/provider-codex`
  and the ACP presets in `plugins/provider-acp` do not. Declaring one per
  provider would make the inline marks in `plugins/theme/app.tsx` optional
  rather than the only way to get a colored provider chip.
- **Presentation tint for core rows.** `experimental_timelineRenderer`
  (`packages/plugin-sdk/src/app-contract.ts`) reaches only a provider plugin's
  own row kinds. A `timelineDecorator` slot, or a settings-level tool-row tint
  map, would let a plugin tint claude-code and codex rows without a palette
  pick, replacing the glyph rules for users who keep BB's default palette.

Known gaps that stay until then: glyph names are a code contract, so a BB
redesign that renames a row icon drops that tint silently in the app (only the
contract test notices); settled rows keep BB's `opacity-40`, which mutes the
reasoning tint along with the row; and several surfaces have no hook at all:
timeline row header text and status badges, the user and assistant bubble
roles, the composer model and permission chips, right-panel thread info rows,
the host tab strip, and "Worked for" turn rows.

Status: recorded 2026-09-13; no upstream issues filed. Suggested issue titles:
`Timeline rows: expose kind and status data attributes`,
`Promote the sugar-high --sh-* tokens into theme.css`,
`Per-kind glyph and pill color tokens`,
`User message surface token and data-message-role`,
`Declare iconTint for bundled providers`, and
`Let plugins decorate core timeline rows`.
File in [BB issues](https://github.com/get-bb/bb/issues).

### App-level "workspace mode" switch

For a general-assistant plugin alongside coding work, there is no SDK surface
that swaps the top-level app chrome — the sidebar shell, thread list
container, and route layout are host-owned. The closest composition today is a
`navPanel` page (full route + sidebar entry) plus `experimental_threadList`
(exclusive sidebar list replacement) plus an `experimental_sidebarFooter`
toggle, which approximates a "coding view / assistant view" switch but cannot
hide or restructure the surrounding chrome.

Requested host change: a first-class app-mode or workspace concept — e.g. a
slot that lets one plugin own a named top-level mode (sidebar + main region +
nav state) that the user switches between, or a supported way for a nav panel
to replace the thread list while active.

Status: recorded 2026-09-20; no upstream issue filed. Suggested issue title:
`Plugin-owned app modes (switchable top-level workspaces)`.
File in [BB issues](https://github.com/get-bb/bb/issues).

## Upstream issues

Problems found while building these plugins whose fix belongs outside this
repository. Each entry records the evidence so it can be filed or re-verified
later. Remove an entry when the upstream fix ships.

### Mobile dictation is unavailable with attachments or active runs

- **Where:** BB 0.42.1 core composer, in the mobile compact layout.
- **Symptom:** dictation is unavailable when the current draft has text or an
  attachment, including an image. While a thread is running, the compact
  submit slot shows **Stop run** or **Steer current run** instead.
- **Cause:** the compact composer renders the microphone only when the draft
  has no text or attachments. A running thread also gives that submit slot to
  its run control. The recorder itself has no text, attachment, or running-turn
  guard.
- **Reproduction:** at a 390x844 viewport, a running thread rendered the
  compact composer without a microphone. The microphone appeared after the
  composer expanded. Clicking it reached microphone permission handling in
  the headless browser, which produced the expected permission error.
- **Fix:** keep dictation as an independent action in the compact composer.
  Dictation should insert the transcript into the current draft. It should not
  steer or submit unless the user selects that action.
- **Status:** not filed yet. Suggested issue title: `Mobile: keep dictation
  available with attachments and active runs`. File the request in [BB
  issues](https://github.com/get-bb/bb/issues).

### bb SDK answers `fs/write_text_file` with `result: null`

- **Where:** `@get-bb/plugin-sdk` 0.4.47, `provider-bridge-acp`,
  `handleFsWriteTextFile` calls `responder.result(null)` after a successful
  write. bb 0.42.1.
- **Symptom:** in Devin threads (CLI 3000.6.14), every `write` and `edit` tool
  result reads `Failed to write file '<path>': Parse error`, although the file
  is written with the full intended content. `read` results are unaffected.
- **Cause:** the ACP schema (`schema.json` v1.21.0) defines
  `WriteTextFileResponse` as `type: object` with one optional `_meta`
  property; `null` is not allowed. Devin's Rust ACP decoder (public
  `agent-client-protocol` `util.rs`, `json_cast`) maps a typed decode failure
  to `Error::parse_error()`, JSON-RPC `-32700` "Parse error". The message is
  produced locally in the agent; no `-32700` error appears on the wire. The
  ACP prose page "File System" shows `"result": null` in its example, which
  contradicts the schema and is the likely origin of the SDK behavior.
- **Fix:** in the SDK, return `{}` (`responder.result({})`). A strict local
  test failed with `null` and passed with `{}`. The plugin's supported hooks
  cannot reach the agent wire — its wrappers see only runtime-to-bridge lines,
  and the SDK's `fs` client capabilities are fixed to `true` — so the `devin`
  plugin instead rewrites the launch spec's `acpLaunchSpec` to spawn
  `devin acp` through a small stdio proxy that repairs that one response
  (`plugins/devin/write-shim.ts`). Optionally report the docs example to the
  ACP project.
- **Status:** filed as [BB #3453](https://github.com/get-bb/bb/issues/3453) on
  2026-09-11, including live confirmation from Devin threads. The earlier
  reproduction used the SDK bridge with a scripted ACP peer. Rechecked
  2026-09-12: SDK 0.4.87 (BB 0.43.1) still answers with `null`. Worked around
  2026-09-13 in the `devin` plugin with a launch-spec stdio shim; the built-in
  ACP provider and other plugins still have the bug.


### Voice operator isolation and managed workspace primitives

Ada uses one live model and hidden root workers. It supports direct messaging,
worker creation, named profiles, and a Tasks view. SDK 0.4.47 can create a managed
worktree through `threads.spawn`, but
has no standalone environment/worktree creation API or hard read-only spawn
mode. Plugin tool selection also does not revoke native coding-agent tools.

Desired upstream additions: standalone managed-workspace creation with typed
results; capability-scoped agent execution (including enforced read-only roles);
and cancellation/idempotency support for thread sends and creation. Until these
exist, role instructions are not a sandbox, unknown sends/creates are not
automatically retried, and worktree creation is coupled to a worker thread.
See [Voice architecture](plugins/voice-mode/docs/architecture.md).

Status: recorded here; no upstream issue filed. Suggested issue title:
`Expose scoped worker capabilities and durable managed-workspace operations`.
File in [BB issues](https://github.com/get-bb/bb/issues).

### `bb plugin dev` does not rebuild on source changes

- **Where:** `bb plugin dev .` in `plugins/plans`, bb 0.42.1, plugin installed
  from a worktree path (`source: path:...`). Plugin declares a frontend
  (`app.tsx`, `app.css`) and a server bundle.
- **Symptom:** the command prints `Watching <path> for plugin "plans"
  (frontend rebuild + reload on change)` and stays running, but editing or
  touching `app.tsx` / `app.css` produces no further output, `dist/` keeps its
  old mtime, and BB keeps serving the previous bundle. Observed twice: once
  when started from a subshell that was reaped, once under `nohup` where the
  process stayed alive (confirmed with `pgrep`) for over a minute.
- **Workaround:** `npm run build` (`bb plugin build`) followed by
  `bb plugin reload plans`. Both work immediately.
- **Status:** not filed yet; not yet reproduced in isolation. Open questions
  for the repro: whether the watcher follows the path under `~/.bb/worktrees`
  (symlink or FSEvents scope), whether it only reacts to files listed in the
  manifest, and whether it needs the plugin's `package.json` scripts. Suggested
  issue title: `bb plugin dev: watcher starts but never rebuilds or reloads`.

### Plugin interactions never emit `interaction.pending`

- **Where:** bb 0.42.1, `server/dist/start-server.js`. `registerProviderInteraction`
  (provider-origin approvals and questions) calls
  `emitPluginInteractionPending` after creating the row. `requestPluginInteraction`,
  the path behind `bb.ui.requestInput`, appends the timeline event and notifies
  `interactions-changed` but never emits the event.
- **Symptom:** the built-in `push-notifications` plugin subscribes to
  `bb.events.on("interaction.pending")`, so no desktop, web, or mobile
  "Waiting for your input" notification is sent for plugin-origin interactions.
  Verified with the Plans plugin's review prompt (`pint_qb9gre97qw`, pending for
  two minutes, no notification), and by reading the built-in `ask-user-question`
  plugin, which uses the same `bb.ui.requestInput` call
  (`ask-user-question/dist/server.js:14098`) and is therefore affected too.
  The sidebar indicator is unaffected: `hasPendingInteraction` is computed from
  the table, and `/api/v1/sidebar-bootstrap` returned `true` with the
  "Needs Attention" icon shown while the prompt was pending.
- **Related:** `latestAttentionAt` only advances on active→idle and →error
  transitions (`statusTransitionNeedsAttention`), so a pending plugin
  interaction does not mark the thread unread either.
- **Fix:** call `emitPluginInteractionPending(thread, interaction)` in
  `requestPluginInteraction` after the row is created, and consider bumping
  `latestAttentionAt` when a pending interaction is created on an idle thread.
- **Status:** the missing event was fixed in BB 0.43.0 by
  [PR #3398](https://github.com/get-bb/bb/pull/3398) for
  [BB #3397](https://github.com/get-bb/bb/issues/3397); verified 2026-09-12 in
  the 0.43.0 server bundle, where `requestPluginInteraction` now emits it. Not
  fixed: the **Related** item above. `latestAttentionAt` still does not advance
  when a plugin prompt becomes pending on an idle thread, so the thread is not
  marked unread. Kept for that half; suggested issue title: `Mark a thread
  unread when a plugin prompt becomes pending`.


### `threads.interactions.resolve` rejects valid decisions (2026-09-11)

- **Where:** BB SDK `threads.interactions.resolve` via bb-mcp codemode (`bb_execute`) on 0.42.x.
- **Symptom:** For pending approval interactions (`payload.kind: approval`, subjects `tool_use` / `command`), every tried body fails with `HTTP 400: Invalid discriminator value. Expected 'allow_once' | 'allow_for_session' | 'deny'`, including `resolution: 'allow_for_session'` / `'allow_once'` / `'deny'` copied from `payload.availableDecisions`, and object shapes `{ decision }`, `{ kind }`, `{ type }`.
- **Contrast:** CLI `bb thread interactions approve <interactionId> <threadId> --json` succeeds and returns `resolution: { decision: "allow_once", grantedPermissions: null }`.
- **Related CLI mismatch:** `grant --scope session` errors with `Interaction … is tool-use|command and cannot be granted with this command`. `approve` has no `--scope` flag, so `allow_for_session` is advertised in `availableDecisions` but not reachable from the documented CLI for these subject kinds.
- **`respond`:** correctly rejects approvals (`Plugin interaction expected` when `value` is set) — approvals are not plugin forms.
- **Root cause found (bb-mcp 0.4.0):** `grantedPermissions` is a required-but-nullable key on the allow_* resolution variants — sending `{ decision }` without it fails as "Invalid discriminator value" instead of a missing-key error. bb-mcp now ships `bb.approve` which builds the correct shape. Upstream ask remains: a useful error message, plus CLI `grant --scope session` support for tool_use/command subjects.
- **Status:** not filed. Suggested title: `threads.interactions.resolve rejects allow_once/allow_for_session/deny for approval interactions`.

### Terminals SDK input/create arg gaps (2026-09-11)

- **`terminals.input`:** CLI documents `bb terminal send --text … [--enter]`. SDK rejects `text` / `enter` / `data` with `HTTP 400: Required`. Works with `{ terminalId, dataBase64 }` (raw PTY bytes, include trailing newline).
- **`terminals.create`:** `{ scope: { kind: "thread", threadId }, command }` alone returns `HTTP 400: Required`. Succeeds when `cols` and `rows` are also set. Initial `command` did not appear to run (shell MOTD/prompt only); needed a follow-up `input`.
- **Status:** not filed. Suggested titles: `terminals.input should accept text/enter like the CLI`; `terminals.create should not require cols/rows when omitted`.

### `threads.send` permissionMode bump fails without stored execution model (2026-09-11)

- **Symptom:** Follow-up `threads.send` with `permissionMode: "full"` failed on some Pulse review threads (shell-TTL pair) with `no stored execution model` (later also saw HTTP 502 on retry). Other threads in the same batch accepted the mode bump.
- **Status:** not filed. Suggested title: `threads.send permissionMode update fails when execution model is missing`.

### `bb.files.write` via bb_execute fails with Unrecognized key signal (2026-09-11)

- **Where:** BB SDK `files.write` invoked from bb-mcp codemode (`bb_execute`) on 0.42.x.
- **Symptom:** Calls with `{ path, content }` fail with `Unrecognized key: "signal"` because the sandbox injects an `AbortSignal` into SDK args.
- **Resolution (bb-mcp 0.4.0):** this was a bb-mcp bug, not BB — the sandbox injected `signal` into every object arg. Injection is now restricted to SDK methods that declare `signal?: AbortSignal`, so `bb.files.write({ path, content })` works. No upstream issue needed.

### `threads.spawn` silently drops explicit execution fields without `executionInputSources` (2026-09-11)

- **Symptom:** `threads.spawn({ providerId: "claude-code", model: "claude-fable-5-1", reasoningLevel: "high", permissionMode: "full", ... })` accepted the call but ran on the project default (acp-devin / swe-2) — the fields were silently ignored. They only take effect when `executionInputSources` marks each one `"explicit"` (e.g. `{ providerId: "explicit", model: "explicit", reasoningLevel: "explicit", permissionMode: "explicit" }`).
- **Ask:** reject explicit fields without a source marker, or default supplied fields to explicit — silently running the wrong provider is a costly footgun for automation.
- **Status:** not filed. Suggested title: `threads.spawn ignores providerId/model unless executionInputSources marks them explicit`.

### Plugins cannot observe undeclared stored settings (2026-09-12)

- **Symptom:** bb-mcp 0.4 removed the legacy scope/ceiling settings (`projectIds`, `hostIds`, `providerIds`, `permissionMode`, rate limits). Upgraded installs silently gain owner-level access, and there is no API to detect it: `bb.settings.define` only serves declared keys and `plugins.getSettings` filters values to the current schema.
- **Ask:** let a plugin read its own stored-but-undeclared setting keys (or a `storedKeys` list) so migrations can warn or adapt.
- **Status:** not filed. Suggested title: `Expose stored-but-undeclared plugin setting keys for migration checks`.

### Host directory listings and file reads do not report symbolic links (2026-09-13)

- **Where:** `bb.sdk.hosts.directory` (host daemon listing) and `bb.sdk.files.read` on BB 0.42.x.
- **Symptom:** The daemon lists a symlink under its target's kind (`file` or `directory`) with no link flag or target, and a file read follows the link without saying so. The editor plugin can mark links only for workspaces on the local host, where it reads the directory itself; on a remote host they show as plain entries.
- **Ask:** add `isSymbolicLink` (and ideally the link target, plus a broken marker for a dangling link) to directory entries, and a `symlinkTarget`/`realPath` to file read results, the way VS Code's file stat carries a `SymbolicLink` type bit alongside `File`/`Directory`.
- **Status:** not filed. Suggested title: `Report symbolic links in host directory listings and file reads`.

### `threads.send` racing a queue-drain turn start returns HTTP 500 (2026-09-13)

- **Where:** BB 0.43.1, plugin SDK `threads.send` (`mode: "queue-if-active"`)
  issued while a queued message was draining onto the same thread.
- **Symptom:** the send fails `HTTP 500` with
  `ThreadLifecycleEventNotAppliedError: no transition for run.started from status active`.
  The dispatch resolved as a turn start while the drain's `run.started` had
  already flipped the thread to `active` inside the same window.
- **Ask:** queue or re-resolve the send instead of 500ing — the caller cannot
  distinguish "permanently refused" from "lost a sub-second race", so every
  queued-mode sender needs its own uncertain-state handling.
- **Observed by:** the questions plugin's outbox marked the submission
  `uncertain` and kept the frozen snapshot, so no data was lost.
- **Status:** not filed. Suggested title: `Queue a send that loses the race
  with a queue-drain turn start instead of returning 500`.

### Codex `thread/resume` does not apply updated `developerInstructions` (2026-09-13)

- **Where:** BB 0.43.1 `provider-codex` → codex app-server `thread/resume`.
- **Symptom:** BB recomposes per-turn instructions (including
  `bb.agents.configure` dynamic contributions backed by
  `thread_plugin_metadata`) and the bridge sends them as
  `developerInstructions` on `thread/resume`, but the resumed codex session
  keeps its original context — the rollout gains no new developer item and the
  model cannot see post-start instruction updates.
- **Impact:** per-thread plugin instructions (via `bb.agents.configure`) only
  reach Codex at `thread/start`; updates set later never surface.
- **Status:** not filed. Suggested title: `Apply updated developerInstructions
  on thread/resume (or document that resume keeps the original context)`.

### Thread-header menu action slot for plugins (2026-09-13)

- **Where:** BB 0.43.1 / SDK 0.4.87, the thread header's ellipsis menu
  (`ThreadActionsMenu`), built from host state only.
- **Ask:** a `threadHeaderMenuAction` (or `threadActions`) slot with the same
  `{ threadId, projectId }` context as `commandPaletteAction`, rendered as
  items before the separator and reused by BB's own sidebar row menu, so the
  Threads plugin can add "Snooze…" and "Unsnooze" where users look first.
- **Workaround:** the sidebar plugin offers snooze in its own row menu and
  hover control; `experimental_threadHeaderAction` would add a separate
  header button, not a menu entry.
- **Status:** not filed. Suggested title: `Add a plugin slot for thread
  header menu actions`.

### Plugin panel fallback hides why a tab is unavailable (2026-09-18)

- **Where:** BB 0.43.1 `PluginPanelActions` — a thread panel slot renders
  "This plugin tab is not available. The plugin may still be loading, or it
  has been disabled or removed." whenever the action is absent from the
  client's `threadPanelActions` registry.
- **Symptom:** the message conflates at least three distinct states —
  the app bundle still loading, the app failing to load or register (bundle
  or registration error), and the plugin being gone. A host disconnect at
  the same moment produces a misleading "not available" even though the
  plugin is healthy. Nothing in the panel says which state it is, and the
  plugin has no way to render its own placeholder in that window.
- **Ask:** distinguish the states in the fallback (loading vs. load/register
  failure vs. removed), and surface the plugin's last registration error so
  a failed bundle is diagnosable without log diving.
- **Workaround (editor):** once the action does register, the Files panel
  now renders its own "Host <name> is not connected" state and retries the
  listing until the host answers, so a dead host never presents as a
  generic failure.
- **Status:** not filed. Suggested title: `Distinguish loading, load
  failure, and removal in the plugin panel fallback`.

### Markdown breakout reads the scroll container's clientWidth (2026-09-18)

- **Where:** BB's `Markdown` table breakout observes the nearest ancestor
  with non-visible overflow-x and writes CSS variables from its
  `clientWidth`.
- **Symptom:** on classic-scrollbar platforms, asynchronously loading
  images grow the document across the scrollbar threshold; the appearing
  scrollbar shrinks `clientWidth`, the breakout rewrites its variables,
  layout shifts, the scrollbar disappears — a ResizeObserver loop
  ("loop completed with undelivered notifications"). Reported against
  `apps/gpuix/docs/native-parts-lab.md` (three large intrinsic-size images
  plus wide tables) in the editor plugin's preview.
- **Workaround (editor):** `scrollbar-gutter: stable` on the scroller and
  `contain: inline-size` on the measured root, so neither observed width
  can derive from content or scrollbar state.
- **Ask:** measure the breakout limit from a layout-stable reference
  (e.g. reserve the scrollbar gutter in BB's own scroll containers) so
  host UIs that embed `Markdown` do not each need the workaround.
- **Status:** not filed. Suggested title: `Markdown table breakout
  observes a scrollbar-sensitive clientWidth`.

### Slot crashes are invisible to the plugin that owns them (2026-09-19)

- **Where:** BB's slot error boundary (`componentDidCatch` → "slot
  `<key>` crashed and is disabled for this session") catches a render
  error in a plugin component, disables the slot, and only warns to the
  browser console.
- **Symptom:** a recurring "editor plugin crashed" report carried no
  diagnosable trace. Boundary-caught render errors never reach
  `window.onerror`, so a plugin's own crash telemetry sees nothing, the
  server log sees nothing, and the slot stays disabled for the session —
  the error message and component stack exist only in the user's browser
  console.
- **Workaround (editor):** every slot body now sits behind the plugin's
  own `SurfaceBoundary`, which reports the crash through `clientLog`
  (message + component stack) and offers Retry, so the failure is both
  recoverable and visible in `bb plugin logs editor`.
- **Ask:** forward the caught error to the owning plugin (a crash hook
  or an event on the slot registration), or at least mirror it to the
  server log, so a plugin can observe and diagnose its own slot crashes
  without wrapping every component.
- **Status:** not filed. Suggested title: `Let plugins observe their own
  slot crashes (error hook or server-side report)`.

### Ambient ResizeObserver notices leak into plugin crash telemetry (2026-09-19)

- **Where:** BB frontend surfaces emit a `window` `error` event whenever any
  observer in the page needs more delivery passes than one frame allows
  (`ResizeObserver loop completed with undelivered notifications`). The
  editor-plugin audit traced the volume to BB's own observers, most
  concretely the windowed thread timeline (`TimelineWindowedItems` builds a
  `ResizeObserver` callback that calls `setHasHeight`/`setScrollMargin` while
  observing the scroll element **and** `container.parentElement`, and the
  virtualizer's per-item measure target mutates measurements), plus the
  Markdown table-breakout observer writing width CSS variables.
- **Symptom:** any plugin that installs a `window` `error` listener while its
  surface is mounted captures these host-UI notices and reports them as its
  own. The editor plugin logged 8,438 of them (7,454 from
  `component-inventory.html`, which opens in BB's preview iframe with no
  editor surface mounted at all) — roughly 700 warns/day, each one a
  `clientLog` RPC to the server. The notice is a spec-mandated browser
  heuristic, not a plugin crash.
- **Workaround (editor):** the window-level `error`/`unhandledrejection`
  handlers now drop the notice before reporting; a notice that a plugin's own
  React boundary catches still reports as `warn`.
- **Ask:** mark or filter this notice in BB's own reporting path, or remove
  the observer anti-patterns (the timeline virtualizer observing
  `parentElement` with setState callbacks) so plugin telemetry is not
  polluted by host layout churn.
- **Status:** not filed. Suggested title: `Ambient ResizeObserver notices
  leak into plugin crash telemetry`.

### Thread timeline builds block the event loop on large threads (2026-09-19)

- **Where:** BB server timeline endpoint
  (`GET /api/v1/threads/<id>/timeline`), which decodes the thread's `events`
  JSON into a projection.
- **Symptom:** an overload episode (before an 18:04 restart) produced 916
  `Slow DB query` warnings (vs. 82 the previous day), 346 `Event loop
  stalled` warnings, and 149 `Thread timeline build blocked the event loop`
  warnings in ~18 h. One 756-event / 1.6 MB thread took 366 ms to project
  with a 207 ms group-context query and a single events query up to 7.6 s;
  the event loop stalled up to 1.08 s. A UI opening several large threads
  concurrently compounds it.
- **Ask:** bound the event decode/projection work (incremental or paged
  projection, a cached summary, or streaming), and add the missing indexes
  so a timeline build cannot block the loop for hundreds of milliseconds.
- **Status:** not filed. Suggested title: `Thread timeline build blocks the
  event loop on large threads`.

### Event-loop stall reports cannot name what blocked (2026-10-06)

- **Where:** BB server's `Event loop stalled` monitor (`currentWork`,
  `lastWork`, `slowestWork`).
- **Symptom:** on 2026-10-06, `~/.bb/logs/server.1.log` held 168 stalls over
  ~9.5 h, 60 of them over 2 s, worst 18.2 s. Every large one has a tracked
  `slowestWork` of at most ~1 ms (timeline builds aside, at most 255 ms), so
  the blocking code was untracked. `currentWork` lists what was in flight, and
  long-lived work is always in flight: Account Pooler HTTP requests stream for
  minutes, and each `completed-event-output-migration` sweep advance measures
  0.1 ms. Neither can be confirmed as the cause. The Pooler's own request path
  measured at most ~120 ms of synchronous work per 8 MB request before
  2026-10-06, and about 1 ms per MB since.
- **Ask:** time the synchronous part of plugin HTTP, RPC and tool handlers per
  plugin, record GC pauses (`perf_hooks` `gc` entries), and on a stall over a
  few seconds capture a stack or CPU-profile sample, so a report names what
  held the loop.
- **Status:** not filed. Suggested title: `Event-loop stall reports: attribute
  synchronous time to plugins, GC and stacks`.

### Account Pooler reconnect storm on transport timeout (2026-09-19)

- **Where:** the builtin `account-pool` plugin's Codex/Claude transports.
- **Symptom:** during the same overload episode the plugin log held 2,082
  identical `Account Pooler Codex transport: WebSocket downstream, HTTPS SSE
  upstream.` debug lines and a burst of `transport failed: ETIMEDOUT`
  warnings across codex and claude, each failure driving a reconnect. The
  duplicate per-connect debug line and the retry cadence both add load exactly
  when the server is already struggling.
- **Ask:** apply bounded/backoff reconnect attempts and drop or demote the
  per-connect debug line (trace level, or once per account/transport change).
- **Status:** not filed. Suggested title: `Account Pooler transport
  reconnect storm and log spam on ETIMEDOUT`.

### Initiatives (then Projects): native notifications, receipts, navigation and cache evidence (2026-10-01)

These are upstream candidates; no issues have been filed.

- **Child notification control:** expose a per-thread policy that can suppress
  routine turn-completion wakes while retaining native parenting, execution
  inheritance, permission ceilings, replacement/archive/Stop behavior and
  failure/blocker attention. BB 0.43.1 and SDK 0.4.87 expose no such control;
  hidden children still notify their parent, while genuine source-derived forks
  are documented silent. Make effective notification eligibility inspectable to
  plugins so canonical Initiative reports use native sends when required,
  including silent forks. Standalone workers avoid parent notices but lose the
  native parent ceiling and automatic error/attention fan-in, so they are not an
  equivalent quiet-child mode. A111's 2026-10-04 audit records the contracts and
  tradeoffs. Suggested title: `Allow explicit worker outcomes without per-turn
  parent wakes`. No issue filed.
  A197's Marbre #79 trace found 11 progress-only parent notices after a reviewer
  added a per-test Monitor beside a command's existing completion notification.
  Consider a native policy that labels or coalesces progress completions while
  background work remains, preserving final results, blockers, errors, decision
  requests and Stop notices. Initiative guidance can explain when a turn ending
  wakes its parent; the plugin cannot suppress those native notices. The Monitor
  wake payload is not logged, so its role is inferred from the event order,
  filter and turn text. Evidence: `thr_4y757tsgix/T90-review-chatter-report.md`
  in BB thread storage. This extends the same unfiled candidate.
- **Idempotent native sends and creation:** accept a caller operation ID, return a
  durable delivery receipt, and offer lookup by that ID. Initiatives journals intents
  and reconciles positive receipts; it never retries an uncertain operation merely
  because a thread or prompt was not found.
- **Idle thread creation or composer association:** `threads.spawn` requires a
  non-empty `input` and always starts a turn — there is no way to create an idle
  thread, and the root composer (the one lazy path) carries no plugin metadata or
  project-association field. Either an idle-capable spawn or a metadata/association
  slot on the new-thread pipeline would let Initiatives open a user-owned linked
  thread without consuming a first message.
- **Cross-plugin navigation:** expose navigation to another plugin's panel.
  SDK 0.4.87's `toPluginPanel` targets the calling plugin. Sidebar therefore uses
  SDK `UrlLink` to open `/plugins/initiatives/initiatives/<initiative-id>/compose` in
  BB's internal navigation and closes the mobile drawer through `onNavigate`.
  This works, but requires knowing another plugin's route structure.
  The Initiative dashboard also needs to open Editor Files or Changes in the
  coordinator's panel with a selected worker as its file source. SDK 0.4.87's
  `openThreadPanel` targets an action owned by the calling plugin, so an
  Editor-owned workspace picker can ship locally, while a dashboard button
  needs a supported cross-plugin panel target and parameters. Source/SDK
  inspection is recorded in A37 and A98; no issue filed. Suggested title:
  `Allow plugins to open another plugin's thread panel with parameters`.
- **Per-message sender attribution:** distinguish a human CLI send from an agent's
  native CLI send in message.dispatch. Thread creation attribution cannot establish
  who sent a later message. This would support diagnostics and native safeguards
  around interrupted work; the minimal Initiatives plugin leaves Stop semantics to BB.
  SDK 0.4.87 supports `senderThreadId` on sends. Its types also expose
  `startedOnBehalfOf`, but BB 0.43.1 rejects that field on an ordinary spawn
  with `startedOnBehalfOf requires an originKind`. A123's real reviewer start
  reproduced this on 2026-10-04 before any native thread was created. The only
  non-null origin kind is `fork`; ordinary workers and coordinator replacements
  must never impersonate forks to supply attribution. This corrects A111's
  fresh-creation capability claim. Keep native parenting and plugin attribution,
  omit the unsupported actor field, and use the supported sender field on
  messages. Upstream should permit trusted agent attribution on ordinary
  plugin-created threads without changing their origin kind or lifecycle.
  Suggested title: `Allow agent attribution on ordinary plugin thread creation`.
  No issue filed.
  A160's Advisor audit found a separate provenance gap: plugin sends and spawn
  briefs without a sender are recorded as `initiator: "user"` with a null
  sender, just like human input. Record the issuing plugin on those requests,
  independently of agent attribution, so observers can distinguish a plugin
  brief or notice from a human instruction. Until then, the Advisor labels
  these requests `UNATTRIBUTED: user or plugin`. Suggested title:
  `Record the issuing plugin on plugin-sent turn requests`. No issue filed.
  Fork input also needs supported sender attribution: SDK 0.4.87 has no
  `senderThreadId` on `threads.fork`, and BB 0.43.1 sets its actor only for
  seed-only idle forks. Suggested title: `Allow sender attribution on plugin
  forks with visible input`. No issue filed.
- **Preserve agent-tool argument schemas:** BB 0.43.1's Claude bridge
  replaces a tool schema whose root is not `type: "object"` with an empty
  object. The SDK accepts the Initiatives command unions, but Claude then sees
  no argument definitions. A172 traced 62 Claude coordinator decision-call
  failures in 48 hours and reproduced the schema loss. Plugins can publish
  explicit object roots and validate each action internally. BB should
  preserve supported union constraints or reject an unsupported schema at
  registration with an actionable error, rather than silently erase fields.
  Suggested title: `Preserve or validate plugin tool schemas in the Claude
  bridge`. No issue filed.
- **Bounded native-child discovery:** support listing children of several
  parent thread IDs in one bounded request, and emit a native event when a
  thread's parent changes. SDK 0.4.87 currently accepts one parent per list
  call; BB 0.43.1 has created/unarchived events but no parent-change event.
  A167's isolated graph reproduced 302 list calls in a quiet sweep, including
  a plugin deduplication bug. Its plugin-only candidate uses earlier archive
  observations and bounded rechecks, with 53 steady-state list calls in the
  same graph. These are fixture counts, not measured live latency. Batching
  and parent-change events would reduce the remaining discovery work without
  replacing fresh ownership checks. Suggested titles: `Batch bounded child
  listings by parent thread IDs` and `Emit an event for thread parent
  changes`. No issues filed.
- **Event-history paging contract:** SDK 0.4.87 types `events.list.limit` as a
  string, but BB 0.43.1 rejects values above 100. Its result is a bare array
  without a continuation cursor. A160's native-schema probe reproduces the
  rejection of `limit: "500"`, which typechecking alone had accepted. Expose
  or document the page bound and return a continuation cursor. Plugins can
  currently use bounded pages and strict `beforeSeq`/`afterSeq` cursors, with
  visible gaps when a read cannot finish. Suggested title: `Expose the
  events.list page bound and a next cursor in the plugin SDK`. No issue filed.
- **Typed ownership history:** BB 0.43.1 records parent changes on the child
  as `system/operation` events with `operation: "ownership_change"` and
  previous/next parent IDs in metadata. SDK 0.4.87 leaves that metadata as an
  open record. Publish the ownership-change shape as a typed event contract
  so an observer can prove who was a thread's parent when an instruction was
  accepted. Missing, malformed or truncated history must remain unknown.
  Suggested title: `Type thread ownership-change events in the plugin SDK`.
  No issue filed.
- **Usage accounting epoch and request identity:** include a runtime accounting ID,
  turn/attempt IDs, provider/model attribution and raw cache-read/cache-create usage.
  A true cache hit rate also requires provider-defined lookup hit/miss counts;
  separate read/write token counts alone would only support a token-share metric.
  A Claude runtime counter can restart while its provider conversation ID survives,
  even with a larger new
  cumulative count. Initiatives preserves observed epochs conservatively, but cannot
  guarantee lifetime totals, cache hits, subscription quota savings or cost.
- **Scoped failure cause:** `thread.failed.error` currently carries the latest
  system error, which may belong to an older turn. Include the failed turn ID and
  its provider error directly so consumers can distinguish the provider cause
  from lifecycle or transport errors.
- **Native cache control:** `promptCacheTtl: "1h"` is already configurable per
  user or checkout through Claude settings sources (verified 2026-10-02: provider
  query loads user/project/local settings). The remaining gap is plugin-scoped:
  no per-thread TTL override exists in BB, and the Claude bridge's
  `cachedInputTokens` normalization loses the read/write split. Initiatives keeps
  combined cached-input telemetry only and builds no provider plumbing.
- **Cancellable cache maintenance and request-gap evidence:** expose a supported
  provider request lease for warming an unchanged cached prefix without adding a
  conversation turn. The lease must identify the exact request, model, account
  and runtime generation, and end immediately on Stop, retirement,
  replacement or cancellation. A plugin must not send dummy worker messages,
  infer warmth from thread retention, or replay on a different routed account.
  Include request-start timestamps and raw cache-read/cache-create usage so a
  policy can compare actual request gaps and refresh costs. The accepted T83
  study replaces A114's small bb-plugins sample with 120 threads and 3,219
  finished turns from Solera, Coffre and Marbre & Craie. A171's corrected
  findings, verified by A174, support provisional windows around 20 minutes
  for coordinators and 15–20 minutes for Opus workers on open assignments.
  Reported workers have only four observed review/fix returns, supporting
  at most a rough 13–15 minute window. Acceptance alone is not terminal:
  five of eight accepted-first Opus report turns returned. These are next-turn
  horizons, not upstream request gaps, cache hits or measured savings.
  Refreshing four minutes after BB's turn end can miss the five-minute cache
  if the last request started a minute earlier. Keep warming off and current
  settings intact until exact request/account/prefix timing, lifecycle
  cancellation and usage accounting are supported and verified.
  Suggested title: `Expose cancellable provider cache-maintenance leases and
  per-request cache usage`. No issue filed.
- **Turn-start timeout lifecycle settling:** when `provider_turn_start_timeout`
  fires, the thread can stay `active` indefinitely — observed on three separate
  coordinators (two hours after the timeout, no later `turn/started`), with
  queued user messages stuck behind "waiting for the current turn". Emit a
  terminal turn/lifecycle event or settle the thread to a non-active status so
  status reads and queue draining reflect that the turn never started.
- **Per-thread activity surface:** `threads.get` and the `thread.idle` /
  `thread.failed` event DTOs expose `activeBackgroundAgentCount` but not
  `activeBackgroundCommandCount` or `activeWorkflowCount`; only `threads.list`
  rows carry the full `activity` object (verified on SDK 0.4.87). To prove a
  cancelled worker's turn can no longer execute, Initiatives must scan the global
  list (bounded paging) for the thread's row — and an unreadable or absent row
  must conservatively hold the reservation. The SDK also returns parsed JSON
  without runtime DTO validation, so absent or malformed lifecycle/activity
  fields must read as unknown at every boundary — never as positive quiet.
  A `threads.get` include or the same activity object on the GET/event DTO
  would make single-thread quiescence checks direct instead of a filtered
  global scan. No upstream issue filed.
- **Positive stop confirmation:** the installed `threads.stop` route can
  return `{ ok: true }` even when the host interrupt command fails, because
  the handler swallows the failure unless `requireStopped` is requested — and
  the public route never requests it. Initiatives therefore treats every Stop
  response as an observation, releasing cancelled reservations only on the
  positive quiet/gone evidence above. An SDK-level `requireStopped` option or
  an execution-ended receipt would let cancellation settle directly. No
  upstream issue filed.
- **Logical worker branch names at creation:** accept a validated branch name
  when creating a managed worktree, with native collision handling. The
  installed SDK accepts a base branch but exposes no managed-worktree branch
  naming or renaming argument, according to A37's SDK inspection. Initiative
  delegation can name the native thread and environment, but cannot give its
  Git branch the same logical worker name through that contract. Keep branch
  creation in BB's environment provider rather than adding plugin Git
  operations. Verification of current native options is part of T25; no issue
  filed. Suggested title: `Support explicit branch names for managed worktree creation`.
- **CLI event filters:** expose the SDK's existing event-type, descending-order
  and before-sequence filters in `bb thread log`. A103's 2026-10-04 Solera,
  Marbre and Craie audit found the CLI exposes limit/after-sequence for raw
  events, forcing larger reads to inspect a recent bounded exchange. This
  belongs in BB's CLI; Initiative's separate ignored-ref/oversized-overview
  behavior belongs in the plugin. No issue filed. Suggested title:
  `Expose SDK event filters in thread log`.
- **Completion and dispatch receipts:** parent notices should identify the
  completed turn and distinguish a preparatory/background turn from a final
  report or failure. A103 found Marbre received "No final output was recorded"
  while the reviewer had already started its next turn, followed later by the
  real findings (`thr_krmkh8zwky:3918/3991`). Also evaluate discoverable native
  dispatch history after queue rows disappear, so uncertain 504/409 outcomes
  can be inspected without blind resends. Existing native batching and sender
  fields remain the first tools to use; no additional plugin transport is
  proposed. No issue filed. Suggested title:
  `Expose turn-specific completion and dispatch outcomes`.
- **Synchronous timeline reconstruction:** BB 0.43.1 logs show thread opening
  can block the shared server event loop while querying and decoding a timeline
  window. A105's 2026-10-04 navigation audit measured W52 reading 1,364 events
  and 2,214,024 bytes for 20 segments in 447 ms; a Coffre build took 1,281 ms.
  Across the captured period, 55 event-loop windows crossed 500 ms, with a
  maximum reported delay of 2,284 ms. Profile/index event and group-context
  queries, bound work before decoding, and avoid unnecessary reconstruction
  while preserving native sequence-aware caching and complete evidence.
  This belongs in BB's timeline/data path. Initiative and Sidebar also have
  independently measured duplicate/global-read costs, tracked as T63 here.
  No issue filed. Suggested title: `Reduce synchronous timeline build work
  when opening threads`.

### Session-preserving provider environment inspection (2026-10-03)

- **Where:** native BB provider-runtime lifecycle and contributed environment
  resolution. This belongs in BB because a plugin cannot replace a resident
  Claude or Codex process's environment.
- **Current path:** BB 0.43.1 supports `bb thread stop <id> --json` to release an
  idle resident runtime while retaining its stored provider session. The next
  authorized turn resolves plugin environment contributions again and resumes
  that session. A Stop response alone does not prove release on an unavailable
  host. A92 traced this path in the installed runtime; no live cutover was run.
- **Gap:** there is no standalone resume or dry-start CLI phase before submitting
  that next turn. The native `provider.env-resolved` diagnostic is emitted after
  successful provider construction, so an Account Pool source change can be
  verified during the first authorized turn, but not before any inference.
- **Ask:** expose a session-preserving dry-resume or inspection operation that
  refreshes contributed environment settings without submitting a model turn.
  Return safe route, cache-TTL, host and session metadata with a positive runtime
  receipt, excluding credentials and the full environment. This would make pool
  cutover and rollback verifiable before admitting work.
- **Status:** not filed. Suggested title: `Add session-preserving provider
  dry-resume and safe environment inspection`.


### Parent-aware native draft thread creation and composer navigation

Initiative New thread needs to open a user-owned blank native composer under its
current coordinator, without starting inference. Verified against BB 0.43.1 /
SDK 0.4.87: ordinary CreateThreadRequest rejects empty input, ThreadSpawnArgs
requires input or prompt, and native create dispatches the accepted first
message. `BbNavigate.toCompose` accepts prompt/focus options but no parent or
plugin metadata; Sidebar's openNewThread likewise cannot carry those fields.

Requested host change: expose draft/blank thread creation or parent-aware native
composer navigation carrying project, parentThreadId and plugin association
metadata, with native ownership/permission validation and an acknowledged
creation/navigation receipt. Submitting a message should remain the action that
starts inference. This belongs in BB's thread and navigation APIs.

Initiative currently opens the exported `experimental_NewThreadComposer` on a
plugin page immediately. It forwards the user's structured request on Submit
through the guarded native create path. Opening the composer performs no spawn
or send. The existing Sidebar form caller has a narrow compatibility adapter
until its separate migration. No issue filed. Suggested title: `Support
parent-aware blank thread creation and composer navigation`.

### Tell plugins when a stored setting value was replaced (2026-10-05)

BB 0.43.1 (`start-server.js` 2265fa22, `coerceStoredPluginSettingValue`)
replaces a stored plugin setting value of the wrong type, or a `select` value
no longer among its options, with the descriptor default before
`bb.settings.get()` returns. It does not apply `experimental_schema` on read,
so an out-of-range number arrives unchanged. The SDK fake host does the same.

Effect: a plugin cannot tell a coerced default from a value the user chose.
The Advisor (T95) found that a renamed model or effort option would silently
run as the default, which its design treats as a forbidden fallback. Out-of-range
numbers are caught in the plugin, which substitutes the default, turns reviews
off with a visible error and pauses pruning; a coerced type or option cannot be
detected at all.

Ask: when a stored value is replaced on read, or fails the descriptor's schema,
report it to the plugin, for example through `settings.get({ withIssues: true })`
returning `{ values, issues: [{ key, stored, reason }] }`, or a settings-issues
event. Apply the same schema on read as on save, and keep the effective default.
Show the issue in the Settings form too. No issue filed. Suggested title:
`Expose replaced or invalid stored plugin setting values to plugins`.

### Antigravity (`agy acp`) executor errors end turns as completed text (2026-12-09)

On `agy` 1.5.21 and 1.5.24 (`acp-antigravity`), executor errors from Google
Cloud Code PA (`INVALID_ARGUMENT (code 400)` mid-stream on `gemini-4-neon-high`
during `call_mcp_tool` calls, `RESOURCE_EXHAUSTED (code 429)` / `Individual
quota reached`, and `UNAVAILABLE (code 503)`) are caught inside `agy acp`,
streamed as a plain `agent_message_chunk` (`\n⚠ <error>\n`), and completed with
`stopReason: "end_turn"`.

Effect: BB records `turn/completed` with `status: "completed"` and moves the
thread to `idle`. Neither `provider/error` nor `turn.failed` nor `thread.failed`
fires, so BB's built-in retry, Initiatives failure handling, and
`provider-antigravity`'s live quota cooldown never trigger natively. On Dec 8-9,
20 of 107 `initiative_report` calls on `gemini-4-neon-high` aborted mid-stream
with `INVALID_ARGUMENT (code 400)` and left worker threads silently idle.

Ask: upstream in `agy` / Google Cloud Code, fix the mid-stream `INVALID_ARGUMENT
(code 400)` during `call_mcp_tool` generation on `gemini-4-neon-high` and return
proper ACP turn errors instead of `⚠ ...` assistant text with `end_turn`. In BB
(`provider-acp`), optionally classify trailing `⚠ ...` `agy` executor-error
banners as `turn.failed` / `provider/error` with structured error info so core
retries and plugins see them uniformly. No issue filed. Suggested title:
`Surface agy acp ⚠ executor error banners as turn failures in provider-acp`.

### Native cross-repo Projects and multi-repo threads (2026-12-13)

BB's `Project` (`proj_*`) is currently 1:1 with a local repository path, and every
thread binds to a single `projectId`. Multi-repo efforts (for example Equisafe
spanning `equisafe-market`, `infra`, `coffre`, `equisafe-project-v1`, and
`equisafe.dev`) must layer a manual cross-repo Project registry on top in
`plugins/drive` and `plugins/sidebar`.

Ask: decouple first-class Projects/Workspaces (name, color, shared context,
member repositories) from Repositories in BB core, and allow threads to belong
to a Project spanning multiple repositories. No issue filed. Suggested title:
`Support cross-repo Projects / Workspaces above individual repositories`.

### Editable source code component in `@get-bb/plugin-sdk/app` (2026-12-13)

`experimental_SourceCode` is read-only, so `plugins/drive` bundles `@pierre/diffs`'s
`File` + `EditProvider` directly to offer in-place syntax-highlighted editing
inside the Drive tab.

Ask: expose an editable mode on `experimental_SourceCode` (or a host-owned
`experimental_CodeEditor` backed by BB's shared `@pierre/diffs` `EditProvider`
runtime) so plugins can offer in-place code editing without bundling a separate
copy of `@pierre/diffs`. No issue filed. Suggested title:
`Expose host-owned editable source editor (EditProvider) in plugin SDK`.

### Pending steers stranded when target turn is interrupted (2026-12-17)

When user messages are sent as `target: { kind: "steer", expectedTurnId }` while
a turn is stuck inside a hung tool/command call (observed on `acp-antigravity`
in `thr_hkc2dagkgj`, seqs 3582–3584 targeting `da2ac79e68-t7`), and the user
manually stops the turn (`system/thread/interrupted` → `turn/completed` with
`status: "interrupted"`), those steer `client/turn/requested` events never
receive `turn/input/accepted` and are neither converted into queued/next-turn
inputs nor marked cancelled/dropped.

Effect: `queuedMessageCount` drops to `0` and later turns run normally, but the
agent never saw the three steered messages while BB's timeline UI continues to
render them permanently as pending steers.

Ask: when a turn completes or is interrupted with unaccepted steers targeting
that `expectedTurnId`, either promote them into the thread's pending queue /
next turn or emit a terminal cancelled/not-delivered status with a one-click
resend action so steers are never silently dropped or stuck pending in the UI.
No issue filed. Suggested title:
`Resolve unaccepted pending steers when their target turn is interrupted`.

### Non-interactive CLI defaults for PTY-backed ACP providers (2026-12-17)

`agy acp` runs shell commands inside an interactive PTY (`/dev/pts/XX`) with
open stdin. When `git push` fails a pre-push hook or `gh pr create` wants to
confirm a branch target, `gh` / `git` detect `isatty(0)` and block forever on
an arrow-key TUI prompt, hanging the entire turn indefinitely (`thr_89pk3krh5q`
and `thr_hkc2dagkgj`).

`plugins/provider-antigravity` and `plugins/provider-fx` now inject
`GH_PROMPT_DISABLED=1`, `GIT_TERMINAL_PROMPT=0`, `PAGER=cat`, and
`GIT_PAGER=cat` (when unset) as defense in depth.

Ask: upstream in `agy`, avoid attaching an open interactive stdin PTY to
headless `acp` commands (or detect stdin-wait / add a command timeout). In BB
(`host-daemon` / `provider-acp`), set standard non-interactive defaults
(`GH_PROMPT_DISABLED=1`, `GIT_TERMINAL_PROMPT=0`, `PAGER=cat`, `GIT_PAGER=cat`)
uniformly across all providers when unset. No issue filed. Suggested title:
`Set non-interactive CLI env defaults (GH_PROMPT_DISABLED, GIT_TERMINAL_PROMPT, PAGER) in host-daemon`.

### Markdown math: support `\(...\)` and `\[...\]` LaTeX delimiters (2026-12-23)

BB 0.52.0 bundles KaTeX (`rehype-katex` + `katex.min.css`) and renders `$$...$$`
(via `remark-math` + `normalizeMathFences`) and `$...$` (via BB's custom
`inlineDollarMath` micromark extension), but has no support for standard LaTeX
`\(...\)` inline or `\[...\]` display delimiters — the default syntax emitted by
Codex / OpenAI models (observed in `thr_kgb3juhuyy`, `thr_bk7bbg8cej`,
`thr_8pkej3ibxp`, and `thr_8x4mkefarr`).

Because `markdownMayContainMath` only checks `$$` and `$...$` and neither
`normalizeMathFences` nor the remark/micromark pipeline handles `\(` / `\[`,
CommonMark strips the leading backslashes (`\(` → `(`, `\[` → `[`) and parses
the formula body as plain Markdown (turning `_` pairs into `<em>` and collapsing
`\\`). A plugin cannot fix this cleanly: `@get-bb/plugin-sdk` exposes no
remark/rehype hook for core thread messages, and post-render DOM patching cannot
recover escapes or emphasis already mangled by CommonMark.

Ask: support `\(...\)` and `\[...\]` math delimiters in BB's Markdown pipeline
(outside fenced/indented code and inline code spans, respecting escaped `\\(` /
`\\[`), update `markdownMayContainMath` to detect them so KaTeX lazy-loads, and
teach streaming/incremental block splitting (`streaming-markdown-split` /
`markdown-incremental-pieces`) not to split open `\[...\]` display math blocks.
No issue filed. Suggested title:
`Markdown: render \(...\) and \[...\] LaTeX math delimiters in threads`.
