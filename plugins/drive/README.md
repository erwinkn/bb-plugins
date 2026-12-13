# Drive

Two shared folders for every thread, outside git:

- **Thread Drive**: the root thread's BB storage folder, `<dataDir>/thread-storage/<rootThreadId>/`.
  The root is found by following `parentThreadId` up (at most 20 hops), so a coordinator and every
  child and grandchild it spawns share one folder.
- **Project Drive**: `<dataDir>/project-drives/<projectId>/`, shared across the repos in a Project.
  A standalone repo keeps its own folder under its BB project ID.

Agents use them with their normal file tools. Every thread's instructions name both folders and
list their top level (at most 12 names in 400 characters, dotfiles hidden). The **Drive** tab
beside each thread browses, previews and edits them.

## Projects

In **Settings → Drive → Projects**, create a Project, choose its repos and add optional
context for agents. The ID names the folder, so editing the display name keeps the same files.
Claiming a repo moves its membership. Deleting a Project clears its assignments. Neither action
moves or deletes any files. Reusing an ID opens the same folder again.

A root thread assignment applies to the whole family. Without one, a thread uses its own
assignment, then its repo’s Project. The [CLI guide](skills/drive-projects/SKILL.md) covers
scripting, appearance overrides and clearing assignments.

## The tab

- Thread | Project switch with file counts; copy the folder path; new file, new folder, upload.
- A collapsible folder tree with a filter (path or a markdown file's first heading).
- Code and plain text open directly in Pierre’s syntax-highlighted editor. Markdown opens
  in BB’s preview. Choose Edit or double-click the preview to edit it. New files open ready
  to type. Cmd/Ctrl+S saves, and Cmd/Ctrl+F searches the editor.
- Unedited files follow disk changes. When another writer changes a file with unsaved edits,
  the banner lets you load the current version or overwrite it. Copy file path copies the full path.
- Images (png, jpg, gif, webp, svg) preview inline from the `/raw` route, fitted or at full size.
- At 28rem and wider, the file opens beside the tree. Use the button in the file header
  to hide or show the tree. In narrower panels, use Back to return to the files.

## Server

- Drive owns `<dataDir>/plugins/drive/projects.json`. Use the CLI or RPC to update it.
  Writes are serialized, validated and atomically renamed. The plugin caches the last
  committed snapshot in memory.
- `listProjects` and local `GET /api/v1/plugins/drive/http/projects` return
  `{ version: 1, projects, threadProjects, threadAppearance }`. The schema is in
  [shared/projects.ts](shared/projects.ts). `listBbRepos` supplies the Settings picker.
- `saveProject` takes a full Project, `deleteProject` takes `{ id }`, and
  `setThreadProject` and `setThreadAppearance` take a thread ID and the overrides.
  Each returns the updated registry. Changes publish `drive-projects-changed` and
  notify Sidebar via its `projectsChanged` RPC when available.
- File RPCs (`shared/contract.ts`): `resolveScopes`, `list`, `read`, `save`, `change`.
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

Drive needs BB 0.52 or later for the shared Pierre runtime’s `EditProvider`.

```sh
npm run typecheck
npm test
bb plugin build .
```
