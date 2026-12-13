# Hi!

BB is an agentic IDE for working with coding agents in projects and threads.
This repository contains my plugins for BB.

When I request a feature or change, check whether it belongs in a plugin,
upstream in BB, or in another project. If it belongs elsewhere, tell me why
and suggest where and how to file an issue or feature request. Record desired
upstream changes in README.md, with their issue links when available.

Never file issues, feature requests, pull requests, or comments on any external
repository (including get-bb/bb) without my explicit request or approval in the
current conversation. This applies to every task, not just plugin
implementation: a recorded README entry, a suggested issue title, or a past
filing is not authorization. Record candidates in README.md and propose them to
me instead.

## Responsiveness

Interactions never freeze or wait on GitHub's API or any other slow external
call. RPCs and UI answer immediately from cache, show a loading placeholder or
skeleton while the first fetch runs, and refresh in the background. Cache every
external query.

## Data fetching

Plugin frontends read their server with TanStack Query (`@tanstack/react-query`,
a normal dependency; it bundles against BB's shared React). The Sidebar
(`plugins/sidebar`) is the reference:

- **One client per plugin**, in `lib/query.ts`: defaults (`staleTime` 30 s,
  one quiet retry, `networkMode: "always"`, since RPCs reach the local BB
  server), persistence, and `refresh`. Wrap every slot component in
  `QueryClientProvider` with that client (the Sidebar's `withQueries`).
- **Keys and reads in one file**, `lib/queries.tsx`: a `queryKeys` object and
  a `queryOptions` factory per read, taking the `useRpc()` client. Bound reads
  that can stall with a deadline (`withReadTimeout`).
- **Persistence**: list the root keys worth a cold open, each with the zod
  schema its restored data must pass. They are restored synchronously before
  the first render (`createSyncStoragePersister` + `hydrate`), marked stale so
  they are read again at once, and dropped on a version (`CACHE_VERSION`)
  bump or after a week.
- **Realtime, not polling**: route each realtime channel to the keys it
  concerns (the Sidebar's `QuerySync`). `refresh(client, key)` coalesces a
  burst and lets a read in flight finish before one more; plain
  `invalidateQueries` cancels and restarts it, which starves under a stream of
  signals. A signal that carries the new document goes straight to
  `setQueryData`. Refresh everything on reconnect. Keep any poll as a slow
  safety net (the Sidebar's is 60 s, visible tabs only).
- **Prefetch** what a click is about to show: `client.prefetchQuery` on hover
  (after a short dwell, so a passing pointer reads nothing) or focus.
- **Writes** whose answer lands in a query use `useMutation`, applying the
  answer (`setQueryData`) or refreshing the keys they change in `onSuccess`.

```ts
// lib/queries.tsx
export const queryKeys = { tree: ["adventure-tree"] as const };
export const treeQuery = (api: PluginRpcClient<typeof contract>) =>
  queryOptions({
    queryKey: queryKeys.tree,
    queryFn: () => withReadTimeout(api.call("projectMode", { known: null })),
    refetchInterval: SAFETY_POLL_MS,
  });

// A component
const client = useQueryClient();
const tree = useQuery(treeQuery(useRpc<typeof contract>()));
useRealtime(TREE_CHANGED, () => refresh(client, queryKeys.tree));
```

Measure the request rate before and after a change to how a plugin reads (the
Sidebar's `tests/request-rate.test.tsx`), and keep its bounds as a test.

## Development topology

This repository is developed from the **main checkout** at `~/Code/bb-plugins`
by one **orchestrator thread** plus short-lived child threads. There are no
per-plugin PM threads and no feature branches or pull requests for routine
work. Each child works in its own BB-managed Git worktree (Erwin, D420), so the
main checkout only ever holds reviewed, committed code: BB compiles path-installed
plugins from that checkout on every reload or restart.

- The orchestrator is the only agent that runs Git commands: pull, add,
  commit, push, stash, checkout. Child threads never touch Git.
- The user talks to the orchestrator. For a change to a plugin, the
  orchestrator spawns a child thread (its own worktree) with the full task;
  the child investigates, implements, verifies, and reports back; the
  orchestrator applies the child's diff to the main checkout, tests, commits
  and reloads. When a child has reported and its work is
  committed or reverted, the orchestrator archives it.
- Spawn children on the Linux host (BB's project default creates the
  worktree there), never on `env_pepnyn24rr` (its registered path is the Mac
  checkout), always with `--permission-mode full`.
  Use one work child per substantial batch, combining related features. Use
  Gemini 4 Neon High (`acp-fx`, falling back to `acp-antigravity`) as the
  default workhorse, GPT-6.3 Astra High (`codex`) for hard backend/architecture
  work (never UI), and Claude Opus 5.5 High for UI work or Sonnet/Haiku for
  straightforward non-slop tasks. Review Gemini 4 Neon and Claude workers with
  a fresh Gemini 4 Neon High child (never review Neon with another model
  family); Codex workers self-review by default (Gemini 4 Neon second opinion
  only if needed). Small fixes get no
  separate review, and more work children need the user's explicit yes.
  Exception (Erwin, 2026-11-12): tooling gaps that other coordinators route
  here (bb-plugins or the BB fork) need no approval. The orchestrator spawns
  their workers, and lands each fix once its review is clean: commit, push,
  plugin reload, or a fork deploy. Keep
  the orchestrator in `full` before spawning, or spawn without
  `--parent-thread` — a parent in `auto` silently clamps the child. See
  README.md §"The daily loop" for exact spawn flags.
- One child per plugin at a time. Parallel children are fine when they touch
  different plugins; the orchestrator sequences commits so each commit is one
  coherent change.

## Plugin update workflow

Every plugin installs from the main checkout's path —
`path:~/Code/bb-plugins/plugins/<name>` — never a `git:` ref. The running
plugin tracks whatever the checkout contains.

1. The orchestrator confirms the checkout is clean and on `main`
   (`git status`, `git pull --ff-only`), then spawns a child with the brief:
   plugin directory, expected behavior, verification commands.
2. The child works in `plugins/<name>` inside its own worktree and may run
   `npm run typecheck` and `npm test` there. It reports files changed and what
   it verified. It does not commit.
3. The orchestrator applies the child's diff to the main checkout
   (`git -C <worktree> diff | git apply`), reruns the tests, runs
   `bb plugin reload`, and the user checks the live behavior. Testing
   and diff review stay with children; a substantial change gets a review
   child rather than an orchestrator-side check.
4. If it is good, the orchestrator commits on `main` and pushes to `origin`
   directly. If not, it sends follow-up instructions to the same child, or
   reverts the working tree with `git checkout -- <paths>`.

Keeping the Git state healthy is the orchestrator's job:

- Commit only files that belong to the change; leave unrelated working-tree
  changes alone and ask the user about anything unexpected.
- Never leave a half-applied change in the checkout across sessions.
- Run `git pull --ff-only` before each new piece of work. If the pull is not
  a fast-forward, stop and report; do not rebase or reset.
- Do not use `git stash` as long-term storage; stash only to pull and pop
  immediately.
- Trivial doc and comment fixes may be made by the orchestrator itself without
  a child thread, under the same commit rules.

Larger or riskier changes may still use a feature branch and a draft PR, but
only when the user asks for it. In that case the branch is created in a
separate clone or worktree, never in the main checkout, and the install stays
on the main checkout path until merge.

For plugin installs, source switches, and data preservation — including why
`path:` sources are required and when a remove/install fallback is allowed —
follow README.md §"The daily loop" and §"Source switches and data
preservation"; those sections are authoritative.
