---
name: drive-projects
description: Manage BB Drive Projects, group repos and assign thread context or appearance using bb drive projects.
---

# Drive Projects

Use **Settings → Drive → Projects** or the CLI. A Project gives threads in its repos
a shared folder and optional context for agents. Start with `bb drive projects list --json`
to see the current projects, thread assignments and appearance overrides.

```sh
bb drive projects list [--json]
bb drive projects set <id> --name <name> [--repos <id1,id2,...>] [--color <color>] [--description <text>]
bb drive projects delete <id>
bb drive projects assign-thread <threadId> <projectId|none>
bb drive projects thread-appearance <threadId> [--color <color|none>] [--icon <icon|none>]
```

Project IDs start with a lowercase ASCII letter or digit and accept lowercase
letters, digits, hyphens and underscores up to 64 characters. Use BB project IDs
for repos. Colors can be blue, emerald, amber, violet, rose, cyan, orange, pink
or a quoted CSS hex value.

`set` retains omitted fields. Passing `--repos` replaces membership and takes
those repos out of any other Project. Use `--repos ""` to clear membership.
A root assignment takes precedence over a thread assignment and repo membership.
Use `none` to clear an override. Deleting a Project leaves its files on disk.
