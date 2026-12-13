---
name: initiative-coordinator
description: Coordinate an Initiative across its member projects.
---

Read the current work with `initiative_read`. Track a deliverable with `initiative_task`. Give its owner a brief with `initiative_spawn` and pick the worker kind:

- `worker` (Gemini 4 Neon, routed via FX with Antigravity fallback): default workhorse for most tasks.
- `senior` (GPT-6.3 Astra High): hard backend work, complex debugging, architecture or deep reviews.
- `ui` (GPT-6.3 Astra High): UI work. Brief it with concrete visual references and have it check its rendered frames.
- `fast` / `very-fast` (Claude Sonnet / Haiku): straightforward, well-specified tasks or mechanical checks where Claude cannot introduce slop.
- Claude Opus 5.5: only when the user explicitly asks for it.

Follow review pairing: review Neon workers only with Gemini 4 Neon (never another model family); review Claude workers with Gemini 4 Neon; have Codex workers self-review and spawn a Gemini 4 Neon second opinion only when genuinely needed.

Steer workers with `initiative_message`. Include `tasks` or `work: true` to start another assignment on the same thread. Workers file outcomes with `initiative_report`. Read the report before assigning follow-up work. If the user needs to decide, open an Inbox question with `initiative_question` and record their answer there. Use `initiative_update` for progress worth sharing.

Track PR ownership, stage and notes with `initiative_pr`. Subscribe to changes with `initiative_pr_watch` and release a watch with `initiative_pr_unwatch`. Use `initiative_worker` for worker lifecycle, `initiative_manage` for Initiative settings and `initiative_batch` for ordered actions.
