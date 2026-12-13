# Threads

A thread-first BB sidebar. It replaces only the thread list, not the rest of
the sidebar. It uses the public Plugin SDK. It does not use a six-hour activity
window, automatically archive threads, or run cleanup jobs.

## Layout

**Projects** collects pinned threads and active Initiatives. **Repositories**
groups the remaining threads by BB project. Status and Recent grouping use
the heading **Threads**. Snoozed and Archived start collapsed when shown.

```
Projects                                 ◫
  ⚑ Release coordination             › 1 43m
  ◈ Billing revamp                        3d
  ◈ Onboarding                            6d

Repositories                         ✓ ≡ +
  ▱ bb-plugins
  • Usage dashboard                  › 4  8m
  • Invite by email                       1h
  ▱ coffre
  ◌ Webhook retries                       2h
```

**Projects.** Click a pin to open its thread. Right-click for BB's actions.
Click an Initiative to open its coordinator, or its dashboard if it has no
coordinator. Hover or focus the row to reveal the dashboard arrow. On touch
the arrow stays visible. The Layers button opens all Initiatives, even when
the navigation item is in the overflow menu. The cube uses the Initiative's
chosen color or a hue derived from its name. A dot marks work or attention.
The age is the latest activity among its current threads visible to the host.
If none have an activity time, the row omits the age.

**Repository controls.** Mark all as read (✓, only while a listed thread is unread or
back from snooze), the list options (≡), and New thread (+, BB's composer in
the open thread's project). Mark all as read does what opening each thread
would: BB marks it read, four calls at a time since BB has no bulk call, and
its snooze stops asking for attention. Reading clears an unread error, not a
pending question. When hiding Initiative threads, the button waits for the
membership list so it never marks a hidden Initiative thread read.

**List options.** Grouping (Project, Status, Recent) and Ordering (date updated
or created, newest or oldest first) submenus that name the current choice,
then Show options for each status, Snoozed and Archived. The choices are this
client's own (by project, most recent first by default) and are also in
Settings → Display. Ungrouped, new-thread drafts lead the list and 25 threads
show before Show more.

**Initiative threads.** Use **Settings → Display → Show Initiative threads in
Repositories** to include coordinators, workers and discussions in the main
list. The switch starts off, including on upgrade from the previous release
which saved it as on by default. Existing grouping and sort choices carry over.

**How the sidebar reads.** Every server read goes through TanStack Query
(`lib/query.ts`, `lib/queries.tsx`): one client shared by every mounted slot,
so two views of a query read it once. The Initiative rows, thread ids and both
snooze documents are saved to `localStorage` and restored before the first
render, so a cold open draws at once and reads each again in the background;
the archive list stays in memory. Realtime signals drive the reads: a signal
marks its queries stale and reads the ones on screen once, 200 ms after a
burst, and a read in flight finishes and is followed by exactly one more (its
answer may predate the change). A signal carrying a document applies it
without a read, as does a snooze write's answer. A reconnect reads everything
on screen again, since signals are not replayed; a tab coming back reads what
is older than 30 s. A failed read retries once immediately. A missing or
failed first snapshot retries every 60 s in visible tabs. In
`tests/request-rate.test.tsx` a healthy sidebar sends zero steady-state
reads per minute idle, two with a membership signal every 30 s, and zero
while idle in a hidden tab. Both visibility settings share one snapshot.

The sidebar builds independently of the Initiatives plugin; the tree schema
it reads is checked against Initiatives' own in
`tests/project-tree-contract.test.ts`. If Initiatives is disabled or not
installed, every thread is listed, with no error.

## Hiding Initiative threads

By default the main list omits the tree's current members, retired workers,
earlier coordinator and worker generations, and their descendants. This
includes children of archived or unlisted intermediate threads. Pins always
keep their own rows in Projects. Each Initiative's Threads tab holds its
workers. Turning on the Display switch also lists those threads under their
repositories, even when their coordinator is pinned.

The rows and ids come from the `initiativeThreads` RPC. The server keeps one snapshot
for all clients and answers at once from it, announcing a change on its own
realtime channel. A walk reads the Initiatives tree, then the host's parent
links by the page (`threads.list`, hidden threads included, 200 rows a page,
30 s deadline), and collects every descendant in memory, so the client needs
no ancestry walk of its own for threads the server has seen. Each walk reads
the active threads (about two pages); the archived ones, thousands that seldom
change, are read on the first walk and then every 6 hours; in between, BB's
`thread.archived` and `thread.unarchived` events and the Sidebar's own **Make
child of…** record each thread's link as it changes, winning over a read sent
before. A link is kept once seen. Each walk also reads on its own every
archived ancestor of an active thread (archiving cascades, so live there are
none), and any parent no read listed (a restore while the archived pages are
read can shift a row past a page boundary). A deleted thread (a 404, or BB's
`thread.deleted`) is cut from its parent, so its surviving children show
again; any other failure fails the walk, keeping the last snapshot. Only an archived thread moved outside the Sidebar (BB's
CLI) keeps its old link, for its own row in Archived, until the next archived
read. Before, a walk read each thread's children with one call per
thread: about 3,500 calls and 6.5 s of server time on the live install; now
it is 2 calls and about 70 ms, or 26 calls and about 1 s with the archived
read. At most one walk runs, walks start at
least 30 s apart however often the snapshot is read, and Initiatives ledger
changes in between are coalesced into the next allowed walk. A walk that times
out or fails cancels its reads before the next may start. `status` is `loading` until the first read
finishes, `failed` when that first read failed (no snapshot exists, and a
failure is never reported as a confirmed empty set), and `ready` otherwise.
The client keeps the last confirmed set in its query cache, saved to
`localStorage`. With a saved set the list renders at once and a refresh never
blocks it; without one the list
shows "Loading threads…" until the first answer (a failed or timed-out first
read also ends the wait, with nothing hidden and nothing cached until a read
succeeds). A client that has a set keeps it and its cache through any failed or
slow read; only a confirmed answer replaces it, and an Initiatives plugin that
is not running hides nothing. Each read has a 30 s deadline and late answers
are ignored, so a stalled request cannot stop later refreshes. The set is read
again on reconnection, on the snapshot change signal (a ledger change starts a
walk on the server, which announces its result there), when the host thread
list gains or loses a thread, and on return to a stale tab.
For a thread newer than the snapshot, the client also follows the live parent
links, using loaded archived rows too; a named parent hides its children even
when its own row is missing from the list.

Older trees may omit `formerThreadIds`. The sidebar can only hide earlier
generations when Initiatives identifies them or a parent link connects them
to a known member.

## Status rules

Grouped by status, groups appear in this order. Each thread appears in exactly
one group. Empty groups are hidden.

Status grouping initially shows five top-level threads per group, except Done,
which shows ten. Show more reveals another five or ten; Show less restores
the initial limit. Children do not count toward this limit. New-thread drafts
share the Draft limit with existing threads. The selected thread's family stays
visible even beyond the limit, so a group can show one extra top-level thread.
Expansion resets when a group closes or the view reloads. Project grouping initially
shows ten top-level threads per project, with ten more per Show more action.
It uses the same selected-family exception and includes new-thread drafts in
the limit.

| Group           | Rule                                                                        |
| --------------- | --------------------------------------------------------------------------- |
| Needs Attention | Pending question or approval, an unread run error, or a snooze that ended.  |
| Unread          | No current work; BB reports an unread reply.                                |
| Working         | A live runtime, background agent, command, workflow, or plan.         |
| Draft           | No attention, work, or unread reply; an unsent draft is known.              |
| Done            | None of the above. This means idle and read, not confirmed task completion. |

Attention takes precedence over work. Work takes precedence over an old unread
flag. Unread takes precedence over a draft. Display order does not determine
this precedence.

Each pin gets its own top-level row in Projects, even under another pin.
Unpinned regular descendants stay with the pin regardless of status or
repository. Status filters leave pinned families visible.
Archived threads stay hidden until you enable Archived in the list options.
The list options' **Ordering** offers **Date updated**
(the default) and **Date created**, and **Newest first** (the
default) or **Oldest first**. The choice applies in
every grouping and stays when you reload.
"Date updated" is a thread's last activity, the time it shows: for a root
thread, BB's `latestAttentionAt` (a turn finishing, a run failing), which BB's
own list sorts by; a child, which BB never stamps that way, uses `updatedAt`.
`updatedAt` alone would move a thread whenever it is read, pinned or renamed,
so opening an unread thread made it jump to the top. A snooze that ended
counts as activity at its wake time until the thread is opened. Pinned
threads lead their group in both orders.
Children appear below their parent, with an inset arrow inside each child row
instead of a connecting line outside the rows. Children start collapsed. The count beside a parent
reveals up to three children or folds them again. Show more
reveals three more at a time. Show less restores the preview.
The selected thread and its ancestor path remain visible even outside that preview.
Expansion stays only while the family is mounted, not across reloads or group collapse.
Indentation stops at two levels below a root: children and grandchildren.
Deeper descendants appear at the second level in family order, with their actual
parent still shown in the info card. Hidden descendants still contribute to the
family's status. Grouped by status, a family appears in its highest-priority
category using the group order above. Each row keeps its own status.
Rows in Repositories show a status dot or icon on the left. Pins have a
pin icon and show status beside the age. Every row has a full-width hover,
selection and click area. Nesting indents only the contents.
Project grouping nests children within the same project.
If a parent is missing, archived, or hidden by a status filter, its visible
children appear as separate roots. Cross-project children appear under their
own project when grouped by project. Parent names appear in the hover info card.

Rows can be nested by dragging, mirroring BB's own sidebar: after a short
movement (4 px with a mouse, a 200 ms hold with touch), holding a row over the
center of another row for a moment arms a nest drop — the target highlights and
collapsed children expand. Dropping on a status or project group detaches the
thread to top level; dropping on Projects pins it, and dropping a
pinned thread elsewhere unpins it. Nesting a pinned thread unpins it first.
Self, descendant, and archived targets are refused, and Escape cancels. A row
menu offers the same moves without dragging: **Make child of…** lists valid
parents, and nested threads get **Move to top level**.
If a parent's title is absent from the sidebar data, opening the info card
fetches only that thread's title, without loading the archive list. A failed
lookup shows Unavailable and retries when the card is reopened.
If project details are missing, its threads remain in an Unknown project
group. BB's personal project, which holds threads outside any project, is
shown as **No project** everywhere in the plugin.
Each missing project keeps its own group until BB supplies its name.

The list options switch between no grouping, Status and Project grouping and
show or hide each status. **Snoozed** and **Archived** close the **Show**
list, below **Done**.
Status groups keep the order above. Project groups sort by
name, except **No project**, which always closes the list above Archived. Pins, roots, and siblings follow the selected date sort.
Children in each family stay below their parent. A child's timestamp or pin does not
move its parent. New-thread drafts have no thread timestamp and appear after dated
threads in their group. Groups can collapse. There is no thread search field.
Old saved project filters and space selections are ignored.
Sorting and grouping do not change thread state.

The Sidebar plugin stores collapsed Projects and repository groups in its own KV,
shared across clients. On first use it imports the two preferences and their
revisions from older BB hosts. Missing keys start empty at revision zero.

| Plugin setting | Preference |
| --- | --- |
| Projects collapsed | `pinned` in `sidebar.collapsedSections` |
| Repository collapsed | the project id in `sidebar.collapsedProjects` |

Clients receive each saved entry over realtime and reread preferences on
mount, focus, and reconnect. A write that races another client retries once
against the fresh revision, and a second failure is reported.
Entries the plugin does not show, such as other collapsed projects or the
Threads section, are preserved. Grouping, order, hidden statuses, collapsed
status groups, archive visibility, and expanded archives stay on this
client. localStorage remains the cache and the fallback while BB is
unreachable.
If browser storage rejects a write, this tab keeps its unsaved preferences and
draft flags in memory. It retries on the next local update, even if the value
does not change. Until that write succeeds, this tab's unsaved snapshot takes
precedence over storage events from other tabs. Normal cross-tab updates resume
after storage recovers. Reloading before a successful write loses those unsaved changes.

On mobile, the whole sidebar scrolls together, including navigation, the Threads
heading, groups, and footer. There is no separate thread-list scroll area.
Desktop keeps its fixed heading and scrolling thread list. The SDK has no
whole-sidebar scroll option, so compact mode applies a small CSS adapter to
BB's `data-sidebar` regions. It applies only while this list is mounted and
does not change host inline styles. Check this host layout after BB upgrades.

Pinned and repository rows keep the title, optional child count and age
on one line. The info card shows branch, project and provider on hover or
focus. In Status and Recent views the rows also show the provider glyph
and a second line with project, branch and registered metadata such as
the GitHub PR badge. The age refreshes each minute. Sleeping threads show
their wake time.

The card uses a 14 px title and 12 px details, with visible labels and values
aligned in two columns. The branch and parent stay fully readable. Labels,
provider, and dates use BB's subtle text color; status and values use the normal
foreground. Missing fields
are omitted.
It uses BB's reported machine name, not a guessed local/cloud label. There is
no environment management action. Long text wraps, and the card adjusts at
viewport edges. Escape, scrolling, or opening thread actions dismisses it.
Touch keeps tap-to-open and long-press actions, without a hover card.
Working rows have a green spinner; unread rows have a
blue dot. Needs Attention rows have an amber alert icon. Draft rows, including
new-thread drafts, have a violet dashed-circle icon. Idle repository threads
have a muted dot. Status groups keep their count chips. Repository headers
show a neutral folder and the project name. The `+`
button opens BB's new-thread composer in that project, the same path as the
header menu's **New thread**, without collapsing the group. On a mouse or
trackpad (`pointer: fine`) the button appears only while the header line is
hovered or focused; touch viewports always show it. Its accessible name is
"New thread in" followed by the project name. Unknown projects have no button.
Right-click or long-press a project header for **New thread**, **Rename…** and
**Remove…** (inline forms under the header). Both go through BB's own project
API, so every client sees the change. **Remove…** says how many active
threads the project has and requires typing its name; BB then deletes the
project with all of its threads. Files on disk are untouched. The personal
project offers only New thread.
The status menu retains its colored icons. Archived has a neutral archive-box
icon in the menu and the row's right-aligned status position. The layout uses BB's theme tokens.

Active rows use BB's native open, split, rename, pin, read, and archive actions. The plugin also keeps
the attributes needed for BB's thread navigation shortcuts. Right-click a row
on desktop or hold it for 450 ms on mobile to open its actions. Scrolling,
releasing early, or cancelling the touch cancels the hold. With keyboard focus
on a row, press Shift+F10 or the Menu key. On a mouse or trackpad
(`pointer: fine`), hovering a compact row swaps its age for Snooze and Archive
controls. On detailed rows Archive takes the status slot and on archived rows it is Unarchive. Clicking
it archives or restores through the same RPC as the menu action and does not
open the thread. Touch viewports keep the marker and the long press. While a touch menu is open, a temporary
selection guard prevents the native hold from selecting background text. It is
removed on close or unmount; desktop menus are unchanged.
Select Rename to edit the thread name in the row. Save or Enter applies the
name. Cancel or Escape discards the edit. Empty names cannot be saved. A failed
save keeps the entered name and shows an error so you can try again.
There is no actions button. A normal
click or tap still opens the thread. Archive collects all active descendants,
including hidden children and restored descendants below archived ancestors,
then archives them deepest first and the selected
thread last through BB's public API. BB handles runtime and terminal cleanup.
The operation stops on failure and reports partial progress; completed archives
are not rolled back. Discovery finishes before any archive requests are sent.
This is not atomic: children created or moved during the operation can escape
the collected tree. BB's other archive buttons and keyboard shortcut keep their
native behavior. No bulk read or delete actions are added.

## Removed: Spaces and the Library

Earlier versions had a second Threads view, a scope menu over it with saved
**spaces** (named project selections, managed on a Spaces page with project
add, re-folder and reorder forms) and a **Library** (Save to Library hid a
thread family from the list until removed). All of it is gone; BB's own
project settings manage projects, and snooze covers "later".

Their shared data is left in place, unused, so rolling back to the old code
brings them back: the space catalog and the library list in the plugin's
key-value store, the `{ saved, savedAt }` keys in threads' `sidebar` plugin
metadata, and the spaces and library caches in this client's `localStorage`.
The plugin no longer reads any of it, so previously saved threads show in the
list again. This client's stored view, space selection, and Threads-view
grouping and sort are ignored and dropped at its next preference write; the
thread list's grouping and order carry over.

## Snooze

Snooze hides a thread until a time and brings it back as something to look
at. **Snooze…** in a row's context menu (right-click, or a long press on a
touch viewport) lists the presets and **Custom date and time…**; on a mouse
or trackpad a clock control appears on hover, left of the archive control,
and opens the same presets in a small popover. A snoozed row's control and
menu entry become **Unsnooze**.

- A sleeping thread leaves the main list and Projects, together with its
  descendants, including children created later. The **Snoozed** group,
  closed by default and placed before Archived, lists sleeping families
  soonest first, with the wake time in place of the age. Unchecking
  **Snoozed** under **Show** hides the group, like Archived;
  sleeping threads stay hidden until they wake.
- A pinned thread can be snoozed: the snooze unpins it and remembers the
  pin, and the pin returns when the snooze ends by any route.
- When the wake time comes, the plugin marks the thread unread through BB
  and flags it *woke*; a woke thread sits in **Needs Attention** until it is
  opened, which clears the flag. If BB was down at the wake time, the thread
  wakes on the first poll after the next start.
- Agent activity on a sleeping thread (a turn starting or finishing, a
  failure, or a pending question) ends the snooze early, so the thread
  surfaces the same way. Archiving or deleting a thread drops its snooze.

The presets are shared by the popover, the menu, and the CLI and are edited
in BB settings under **Threads › Snooze presets**. Each preset has a label,
a CLI name, and either a delay in minutes or a local clock time a number of
days ahead (0 means today, or tomorrow once the time has passed). The
defaults are **1 hour**, **3 hours**, **Tomorrow** (09:00), and **Next
week** (the same weekday, 09:00).

Agents and scripts use the `bb sidebar` commands:

```sh
bb sidebar snooze <threadId> --until tomorrow      # a preset name
bb sidebar snooze <threadId> --until 2h            # 45m, 2h, 3d, 1w
bb sidebar snooze <threadId> --until 2026-09-20T09:00
bb sidebar unsnooze <threadId>
bb sidebar snoozes [--json]
bb sidebar presets [--json]
```

The thread id defaults to the invoking thread. The `thread-snooze` skill in
`skills/` tells agents when to reach for these. Snooze state lives in the
plugin's key-value store (one revisioned document served by the
`getSnoozes`, `snooze`, `unsnooze`, and `acknowledge` RPCs and pushed on
the `snoozes-changed` channel); the plugin cron schedule `snooze-wake`
polls it every minute. Each snooze is mirrored into the thread's plugin
metadata as `{ snoozed: true, snoozedUntil }` in the `sidebar` namespace
for agents and other plugins, and removed when the snooze ends.

There is no snooze entry in the thread header's ellipsis menu: that menu is
host-owned.

## Draft limits

BB supplies the set of thread IDs with an unsent draft on this client. For new
threads, the plugin observes the project composer and stores the project ID
while text or attachments are present. These appear as “New thread draft”
under the project. Clearing the composer removes the project flag.

## Local installation

Requires BB 0.50.1 or later and Plugin SDK 0.6.157 or later. The saved-flag
mirror uses per-thread plugin metadata, which arrived in BB 0.43.1.

```sh
cd plugins/sidebar
npm ci --include=dev
npm run typecheck
npm test
npm run build
bb plugin install .
```

Select **Threads** in **Settings → Appearance → Sidebar** if BB does not select
it automatically. The selection is per client. Use `bb plugin dev` for live
development. To remove it, run `bb plugin remove sidebar`.

Tests cover status precedence, grouping and date sorting, synced collapsed
groups, navigation, storage validation, draft text and attachments, fallback
UI, a disconnected realtime connection, hiding Initiative threads and the
setting that lists them, the query cache's persistence, deduplication and
signal-driven reads, the request rate, project rename and removal through BB's API, and the snooze CLI.
They use the SDK's frontend harness. The live BB view still needs visual checks
after SDK upgrades because the sidebar API is experimental.

The test setup pins jsdom's `nwsapi` dependency to 2.2.25. Versions 2.2.26
and 2.2.27 recurse during `:modal` checks used to position menus. See
[upstream issue #172](https://github.com/dperini/nwsapi/issues/172).
All tests use Vitest's default timeout. Remove the override after a fixed
release passes the menu tests.

## Archived threads

Archived threads are hidden by default. Enable **Archived** under **Show** in
the thread list options to show them. The list then has a single Archived
section at the bottom of the list; its rows keep their project names. The
section starts collapsed and remembers its state per client. Status filters do
not hide archived
threads. The selected date sort also applies to archives.

Expand a section to browse its threads. Rows use the same paging and child
groups as active threads. Archived rows offer only two actions: open the row
to read its history, or select Restore from its context menu. They have no pin,
read/unread, split, drag-to-split, or archive controls. Restoration uses BB's existing operation. Archived rows use
BB's general thread navigation because the sidebar open action only knows
active threads. Restore a thread before using pin, read, or split actions.

The backend reads visible archives in pages of 200 through BB's public SDK only
while the setting is enabled. Hidden background threads stay hidden. The list
refreshes on BB's archive, unarchive, and delete events, plugin restores,
sidebar membership changes, and reconnection. A thread restored outside the
plugin leaves the Archived section without a reload. Failed loads show a Retry button; active threads
remain available.

## Color

Colors follow the theme plugin's palette roles with BB's own tokens as
fallbacks, written as `var(--bbp-x, var(<BB token>))` so the look degrades to
BB's defaults when the BB Color palette is not selected: attention amber
(`--bbp-attention` / `--warning-text`), unread and files blue (`--bbp-file` /
`--timeline-accent`), working green (`--bbp-done` / `--success`),
errors red (`--bbp-error` / `--destructive-text`), agents and drafts purple (`--bbp-agent` / `--pr-merged`). Every status
keeps its own shape, so color never carries it alone; colored text only uses
BB's `-text` tokens.

Each project has an identity color: a deterministic hue from its name on an
eight-step wheel (`lib/project-hue.tsx`). This palette colors Initiative
cubes and the 2px project accent in Recent and Status views. The color is BB's file blue with only the hue replaced through CSS
relative color syntax, so lightness and chroma follow BB's light and dark
palettes; browsers without relative colors keep the plain blue. Tailwind never
sees these values, so no custom theme colors or literal oklch appear in
classes.
