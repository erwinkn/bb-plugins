# Initiatives

An Initiative groups work across BB projects. Its coordinator assigns work to worker threads, tracks PRs and records questions for the user. Open **Initiative** in a thread header to see Overview, PRs, Drive and Settings. The navigation badge counts open questions.

Requires BB 0.50.1. Install the plugin from this package's path. Run `npm ci --include=dev`, `npm run typecheck`, `npm test` and `bb plugin build .` inside the package.

The plugin uses the host's SQLite handle to maintain 16 tables. Existing tables retain their historical columns. Each Initiative's Drive is a directory beside the database. The compatibility suite accepts `INITIATIVES_SNAPSHOT` pointing to a read-only copy in `~/scratch/$BB_THREAD_ID/`. Copy the matching WAL when present. Remove the scratch files after verification. Set `INITIATIVES_ROLLBACK_READER` to the previous checkout’s `plugins/initiatives/lib/store.ts` to test that it can read newly written records in memory.

Use `bb initiative describe` for operations. The two bundled skills describe the tools available to coordinators and workers.
