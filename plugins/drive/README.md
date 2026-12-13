# Drive

Two shared folders for every thread, outside git:

- **Thread Drive**: the root thread's BB storage folder, `<dataDir>/thread-storage/<rootThreadId>/`.
  The root is found by following `parentThreadId` up (at most 20 hops), so a coordinator and every
  child and grandchild it spawns share one folder.
- **Project Drive**: `<dataDir>/project-drives/<projectId>/`, shared by every thread of the BB
  project: lasting plans, docs, designs and decisions.

Agents use them with their normal file tools. Every thread's instructions name both folders and
list their top level (at most 12 names in 400 characters, dotfiles hidden). The **Drive** tab
beside each thread browses, previews and edits them.

## The tab

- Thread | Project switch with file counts; copy the folder path; new file, new folder, upload.
- A collapsible folder tree with a filter (path or a markdown file's first heading).
- Markdown opens in bb's own `Markdown` renderer, code and other text in bb's `SourceCode` viewer,
  each with an Edit mode (full-height editor, Cmd/Ctrl+S, Unsaved marker). A save only lands on
  the version it started from; otherwise a banner offers to load the current version or
  overwrite it.
- Images (png, jpg, gif, webp, svg) preview inline from the `/raw` route, fitted or at full size.
- Side by side from 40rem of panel width, one pane at a time (with a back button) below it.

## Server

- RPC (`shared/contract.ts`): `resolveScopes`, `list`, `read`, `save`, `change`.
- `GET /api/v1/plugins/drive/http/raw?threadId=&scope=&path=[&download=1]` (auth `local`).
  Only images are served inline; everything else is an attachment, and every response carries a
  sandbox CSP and `nosniff`.
- Paths are relative to the drive. `..`, absolute paths, backslashes and symlinks that lead
  outside are refused; the drive folder itself must not be a link. Names the tab hides (dotfiles,
  `Thumbs.db`) can't be created from it. Reads open the checked real path once (no final symlink,
  no FIFO) and read from that handle; writes go through a temp file and a rename. Text reads stop
  at 2 MB, uploads at 25 MB. A process of the same user racing intermediate folders can still win;
  the checks guard against mistaken paths, not against agents, which have the user's files anyway.
- The Thread Drive's root is cached per thread with the parent it was resolved under, and every
  cached answer is dropped when any thread moves (`experimental_thread.parentChanged`). Right after
  a server restart, a grandchild's very first turn may name its parent's folder until a walk lands.
- A drive the tab is showing is watched (one `fs.watch` per real folder, never following
  symlinks) and announces `drive-changed` `{ scope, scopeId }`; the watch ends 5 minutes after
  the tab last read it.

## Develop

```sh
npm run typecheck
npm test
bb plugin build .
```
