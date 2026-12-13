See where your tokens go: cost, cache hit rates and quota, by hour or day, model,
account, role, project and thread.

## What you get

- A **Usage** page in the sidebar with totals, usage over time in tokens,
  input-equivalents or API-price dollars, breakdowns,
  cache and warming savings, errors, and each account's quota history.
- Filters for range, provider, model, account, role and project;
  click a table row to filter by it, or a thread to open it.

## How it works

The numbers come from the Account Pooler's request ledger, read over its
read-only RPCs. Thread titles and repos come from BB, and cross-repo Projects
come from Drive. Nothing leaves the machine.

## Requirements

The Account Pooler (`account-pool-local`) must be installed and recording
usage. Drive (`drive`) is optional.
