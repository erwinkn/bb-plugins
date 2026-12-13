# Sidebar

The plugin replaces BB's thread list using the public Plugin SDK.

## Layout

When Questions is installed, **Inbox** opens its panel and shows the number
of unanswered questions. BB supplies the badge even if Inbox is hidden in
the navigation rail.

**Project** is the default grouping. A project can bring together threads from
several repositories. For example, Equisafe can contain a pinned coordinator
from `equisafe-market` and an API task from `equisafe-dev`.

```
Inbox                                    2

Equisafe
  ◈ Platform                         ◌  4m
  ◈ Operations                       ! 22m
  • API examples                       33m
pulse-ui
  • Tab navigation                      2h

Archived                                13
Snoozed                                  1
```

A thread's explicit Drive Project wins when it still exists. Otherwise the
first Drive Project containing its repository wins. Unassigned repositories
keep their BB names. Each root brings its children, including workers from
other repositories. Hover or focus a thread for its repository and branch.
A Project's **+** opens the composer in its first known repository, or opens
the general composer if there is none.

Pins appear first in their group. Drive can set each pin's icon and color
independently. The sidebar hashes the title separately for the default hue
and for one of five shapes (`cube`, `layers`, `diamond`, `prism`, `pyramid`).
Existing explicit icons still work. Recent and Status views collect pins in a
separate **Pinned** section. Archived and then Snoozed appear below the
active groups when enabled and populated. Both start collapsed.

Drag a project header to the upper or lower half of another group. A line
marks where the group will land. The order syncs across devices. New groups
follow the saved groups in their usual order. **Reset display defaults** in
Settings → Display clears the custom order.

Drag a pin to the upper or lower edge of another pin in its group to
reorder it. BB saves one pin order across projects. A pin directly under
another pinned thread has its own row, but BB excludes it from reordering.
Hold over the center of a row to nest instead.

**Mark all as read** appears in a thread's context menu when a listed thread
is unread or back from snooze. It marks those threads read in BB, four at a
time, and acknowledges their snoozes. Pending questions still need an answer.

**Settings → Display** holds the grouping, sorting and visibility preferences.
The default is Project with recent activity first. In Recent view, new-thread
drafts lead the list and 25 threads show before Show more.

## Reading projects

The server reads Drive's version 1 `listProjects` snapshot on startup. It
serves the directory from memory, so the list can use BB repository names
immediately even when Drive is slow, stopped or absent. Drive calls the
sidebar's `projectsChanged` RPC after a change. If a read is in progress,
the server queues a single follow-up read. Only a changed snapshot emits
`projects-changed`.

The frontend shares one TanStack Query client across slots. It restores the
directory and both snooze documents from local storage before rendering,
then refreshes them in the background. Archives stay in memory. Change
signals coalesce over 200 ms. Snooze signals carry the document directly.
A reconnect refreshes active queries. There is no directory poll.
`tests/request-rate.test.tsx` checks for zero idle RPCs per minute with
and without Drive, and one directory read per burst of changes.

## Status rules

Grouped by status, groups appear in this order. Each thread appears in exactly
one group. Empty groups are hidden.

Status grouping initially shows five top-level threads per group, except Done,
which shows ten. Show more reveals another five or ten; Show less restores
the initial limit. Children do not count toward this limit. New-thread drafts
share the Draft limit with existing threads. The selected thread's family stays
visible even beyond the limit, so a group can show one extra top-level thread.
Expansion resets when a group closes or the view reloads. Project grouping initially
shows every pin and ten other roots per project, with ten more per Show more action.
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
**Settings → Display** offers **Date updated**
(the default) and **Date created**, and **Newest first** (the
default) or **Oldest first**. The choice applies in
every grouping and stays when you reload.
"Date updated" is a thread's last activity, the time it shows: for a root
thread, BB's `latestAttentionAt` (a turn finishing, a run failing), which BB's
own list sorts by; a child, which BB never stamps that way, uses `updatedAt`.
`updatedAt` alone would move a thread whenever it is read, pinned or renamed,
so opening an unread thread made it jump to the top. A snooze that ended
counts as activity at its wake time until the thread is opened. Pinned
threads follow BB's manual sort keys in binary order, with thread ID breaking
ties. Older pins without keys follow in most recently pinned order. By
default, groups with pins come first. Within each set, groups sort by their
most recent activity or creation date, including descendants, in the chosen
direction. **No project** comes last unless manually positioned.
Children appear below their parent, with an inset arrow inside each child row
instead of a connecting line outside the rows. Children start collapsed.
The chevron reveals up to three children or folds them again. On every parent,
the child count is available to screen readers only. A collapsed chevron appears
on hover or keyboard focus. Expanded chevrons stay visible, and touch devices
always show both states. Show more reveals three more at a time.
Show less restores the preview.
The selected thread and its ancestor path remain visible even outside that preview.
Expansion stays only while the family is mounted, not across reloads or group collapse.
Indentation stops at two levels below a root: children and grandchildren.
Deeper descendants appear at the second level in family order, with their actual
parent still shown in the info card.

A collapsed row includes the statuses of hidden descendants. Needs Attention
wins over Working, then Unread, then the parent's own status. Expanding the
row moves each visible worker's signal to that worker. Workers on later pages
still count toward the parent. Status grouping uses the whole family, while
the info card always reports the thread's own status. When a parent is
missing, archived or filtered out, visible children become roots.

Rows can be nested by dragging, mirroring BB's own sidebar: after a short
movement (4 px with a mouse, a 200 ms hold with touch), holding a row over the
center of another row for a moment arms a nest drop — the target highlights and
collapsed children expand. Dropping on a status or project group detaches the
thread to top level. Dropping on Pinned pins it, and dropping a
pinned thread elsewhere unpins it. Nesting a pinned thread unpins it first.
Self, descendant, and archived targets are refused, and Escape cancels. A row
menu offers the same moves without dragging: **Make child of…** lists valid
parents, and nested threads get **Move to top level**.
If a parent's title is absent from the sidebar data, opening the info card
fetches only that thread's title, without loading the archive list. A failed
lookup shows Unavailable and retries when the card is reopened.
When neither Drive nor BB has a name for a repository, its threads stay in
an **Unknown project** group. BB's personal project, which holds threads outside any project, is
shown as **No project** everywhere in the plugin.
Each missing project keeps its own group until BB supplies its name.

New-thread drafts have no thread timestamp. In Project and Status views
they follow the dated threads in their group. Grouping and sorting leave the
threads themselves unchanged.

The Sidebar plugin stores project order and collapse state in its own KV,
shared across clients. On first use it imports the two collapse preferences
and their revisions from older BB hosts. Missing keys start empty at revision zero.

| Plugin setting | Preference |
| --- | --- |
| Project order | Drive `project:<id>` and standalone `repo:<id>` keys in `sidebar.projectOrder` |
| Pinned collapsed | `pinned` in `sidebar.collapsedSections` |
| Repository collapsed | the project id in `sidebar.collapsedProjects` |

Clients receive each saved entry over realtime and reread preferences on
mount, focus, and reconnect. A write that races another client retries once
against the fresh revision, and a second failure is reported.
Entries the plugin does not show, such as other collapsed projects or the
Threads section, are preserved. Grouping, date sort, hidden statuses, collapsed
status and Drive groups, archive visibility, and expanded archives stay on this
client. localStorage remains the cache and the fallback while BB is
unreachable.
If browser storage rejects a write, this tab keeps its unsaved preferences and
draft flags in memory. It retries on the next local update, even if the value
does not change. Until that write succeeds, this tab's unsaved snapshot takes
precedence over storage events from other tabs. Normal cross-tab updates resume
after storage recovers. Reloading before a successful write loses those unsaved changes.

On mobile, the whole sidebar scrolls together, including navigation, groups,
and footer. Desktop keeps a separate scrolling thread list. The SDK has no
whole-sidebar scroll option, so compact mode applies a small CSS adapter to
BB's `data-sidebar` regions. It applies only while this list is mounted and
does not change host inline styles. Check this host layout after BB upgrades.

Pins and rows in Project view keep the title and age
on one line. The info card shows branch, project and provider on hover or
focus. In Status and Recent views unpinned rows also show a second line
with project, branch and registered metadata such as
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
Working rows have a green spinner, unread rows a blue bell and Needs
Attention rows an amber exclamation mark. Drafts have a violet dashed circle.
Pins keep their colored glyph on the left. Other threads keep a muted dot
there. Ages align at the right edge, with status icons in a column immediately
to their left. Idle threads leave the icon column empty.
Status groups keep their count chips. Project headers show just the name.
Their **+** appears on hover or focus with a mouse or trackpad and stays
visible on touch devices. Unknown repositories have no button.

Right-click or long-press a standalone repository header for **New thread**, **Rename…** and
**Remove…** (inline forms under the header). Both go through BB's own project
API, so every client sees the change. **Remove…** says how many active
threads the project has and requires typing its name; BB then deletes the
project with all of its threads. Files on disk are untouched. The personal
project offers only New thread.
Archived rows show a neutral archive box beside the age. The layout uses BB's theme tokens.

Active rows use BB's native open, split, rename, pin, read, and archive actions. The plugin also keeps
the attributes needed for BB's thread navigation shortcuts. Right-click a row
on desktop or hold it for 450 ms on mobile to open its actions. Scrolling,
releasing early, or cancelling the touch cancels the hold. With keyboard focus
on a row, press Shift+F10 or the Menu key. On a mouse or trackpad
(`pointer: fine`), hovering a thread swaps its status and age for Snooze
and Archive. Archived rows offer Unarchive. Both archive actions use the
same RPC as the corresponding menu item without opening the thread.
Touch viewports keep the marker and the long press. While a touch menu is open,
a temporary selection guard prevents the native hold from selecting background text. It is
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

- A sleeping thread leaves the main list and Pinned, together with its
  descendants, including children created later. The **Snoozed** group,
  closed by default and placed below Archived, lists sleeping families
  soonest first, with the wake time in place of the age. Unchecking
  **Snoozed** in Settings → Display hides the group. Sleeping threads
  stay hidden until they wake.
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

Requires BB 0.50.1 or later and Plugin SDK 0.6.157 or later.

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
UI, a disconnected realtime connection, Drive project resolution and fallback,
collapsed worker status, the query cache's persistence, deduplication and
signal-driven reads, the request rate, project rename and removal through BB's API, and the snooze CLI.
They use the SDK's frontend harness. The live BB view still needs visual checks
after SDK upgrades because the sidebar API is experimental.

The test setup pins jsdom's `nwsapi` dependency to 2.2.25. Versions 2.2.26
and 2.2.27 recurse during `:modal` checks used to position menus. See
[upstream issue #172](https://github.com/dperini/nwsapi/issues/172).
All tests use Vitest's default timeout. Remove the override after a fixed
release passes the menu tests.

## Archived threads

Archived threads are hidden by default. Enable **Archived** in Settings →
Display to show them below the active groups, above Snoozed. Archived rows
keep their project names. The section starts collapsed and remembers its
state per client. Status filters leave archives visible. The selected date
sort also applies to archives.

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
eight-step wheel (`lib/project-hue.tsx`). This palette colors pinned thread
icons and the 2px project accent in Recent and Status views. The color is BB's file blue with only the hue replaced through CSS
relative color syntax, so lightness and chroma follow BB's light and dark
palettes; browsers without relative colors keep the plain blue. Tailwind never
sees these values, so no custom theme colors or literal oklch appear in
classes.
