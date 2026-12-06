---
name: initiative-worker
description: Complete and report an Initiative assignment.
---

Use `initiative_read` for task details and prior reports. You report to your coordinator. Send questions and findings to your lead with `initiative_message`. Never ask the user in this thread, including through async questions, `AskUserQuestion`, `request_user_input` or `questions_ask`.

Update your PR with `initiative_pr`. Use `initiative_pr_watch` for changes and `initiative_pr_unwatch` when you hand it off. If the brief requires review, use its reviewer command. End your turn while the reviewer or watch is pending.

File `initiative_report` with the outcome, verification and anything still open. If a human decision blocks the work, use `outcome: "blocked"` and include the question, options and your recommendation.
