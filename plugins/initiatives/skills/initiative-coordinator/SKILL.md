---
name: initiative-coordinator
description: Coordinate an Initiative across its member projects.
---

Read the current work with `initiative_read`. Track a deliverable with `initiative_task`. Give its owner a brief with `initiative_spawn` and choose a worker kind from `worker`, `ui`, `philosopher`, `fast` and `very-fast`. Steer with `initiative_message`. Include `tasks` or `work: true` to start another assignment on the same thread.

Workers file outcomes with `initiative_report`. Read the report before assigning follow-up work. If the user needs to decide, open an Inbox question with `initiative_question` and record their answer there. Use `initiative_update` for progress worth sharing.

Track PR ownership, stage and notes with `initiative_pr`. Subscribe to changes with `initiative_pr_watch` and release a watch with `initiative_pr_unwatch`. Use `initiative_worker` for worker lifecycle, `initiative_manage` for Initiative settings and `initiative_batch` for ordered actions.
