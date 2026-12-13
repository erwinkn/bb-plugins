# Threads plugin

- `app.tsx`: sidebar registration and the one view: the header (Initiatives, Mark all as
  read, list options, New thread), Pinned, the grouped list, Snoozed and
  Archived.
- `lib/query.ts`: the plugin's one QueryClient (defaults, the synchronous
  `localStorage` restore and throttled save, `refresh` for change signals).
- `lib/queries.tsx`: every query's key and read, which ones persist, the
  realtime routing (`QuerySync`) and `withQueries`, which wraps each slot.
- `lib/project-mode-server.ts`, `lib/project-mode-contract.ts`,
  `lib/initiative-threads.ts`: the server's shared snapshot of the threads
  Initiatives owns (the tree's threads and all their descendants).
- `lib/use-initiative-threads.ts`: the client's read of that snapshot, off
  by default while Initiative threads are shown.
- `lib/status.ts`: pure status rules and within-group order.
- `lib/thread-tree.ts`: parent/child nesting, sibling order, and family status.
- `lib/client-state.ts`: versioned per-client preferences (the thread list's
  grouping and order, hidden statuses, Initiative threads shown), archive
  visibility, and draft flags.
- `lib/mobile-sidebar-scroll.ts`: scoped mobile whole-sidebar scroll styles.
- `lib/host-icon-names.ts`: the icon names bb ships, generated from the pinned
  bb tag by `scripts/host-icon-names.mjs`; do not edit by hand.
- `lib/host-icon.tsx`: `experimental_Icon` wrapper typed against those names
  with a fallback.
- `components/draft-observer.tsx`: public composer-state observation.
- `components/thread-row.tsx`: native thread navigation and actions.
- `components/pull-request.tsx`: pull request icon and summary text.
- `components/thread-children.tsx`: child previews, expansion, and two-level nesting.
- `components/menus.tsx`: grouping, date sorting, order, and status visibility
  controls for the thread list.
- `components/sidebar-display-settings.tsx`: the same choices in Settings →
  Display, plus Show Initiative threads in sidebar.
- `lib/ui-preferences-schema.ts`: the two shared Sidebar preferences (collapsed Pinned and project groups), shared by server and frontend.
- `lib/ui-preferences-contract.ts`, `lib/ui-preferences-store.ts`: read and
  compare-and-swap write RPCs over plugin KV, with a
  realtime signal per write.
- `lib/use-ui-preferences.ts`: applies the shared preferences to client state on
  mount, focus, and reconnect, and writes local changes through.
- `components/project-forms.tsx`: inline rename and remove forms.
- `components/inline-form.tsx`: shared inline form (focus, Escape, errors).
- `components/project-header-menu.tsx`: right-click/long-press menu on project
  group headers.
- `server.ts`: archive list and restore RPCs through BB, with change signals.
- `lib/archive-contract.ts`: validated archive RPC contract.
- `lib/use-archives.ts`: paged archive loading and refresh handling.
- `lib/project-schema.ts`, `lib/project-contract.ts`, `lib/projects-rpc.ts`:
  project rename and removal RPCs over `bb.sdk.projects`.
- `lib/nesting-contract.ts`: `setParent` RPC; reparents and unpins a pinned
  source first, mirroring bb's own unpin-then-reparent.
- `lib/thread-dnd.ts`: pure drag decision logic ported from bb's sidebar
  (activation, center-band nesting, rejection states); group drops replace bb's
  section moves.
- `lib/use-reorder-dnd.ts`: bb's sensor setup, click suppression, vertical-axis
  lock, and Escape cancel (mouse 4 px, touch 200 ms hold); the keyboard sensor
  is replaced by menu actions.
- `lib/use-thread-dnd.ts`, `lib/thread-dnd-context.ts`: drag session state
  (armed nest target, group hover, dwell expansion) shared with rows and group
  containers.
- `components/thread-drag-overlay.tsx`: the floating row card while dragging.
- `tests/`: policy and public SDK frontend tests.

See `README.md` for status definitions and draft limitations.
