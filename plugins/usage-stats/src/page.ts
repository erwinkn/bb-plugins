import { bucketEnd, bucketStarts } from "./calendar";
import { EMPTY_DRIVE_PROJECTS, type Directory, type DriveProjects, type ThreadInfo } from "./directory";
import type { Label, Metrics, OkPage, Page, PageInput, Row } from "./model";
import { addMetrics, amount, emptyMetrics, OTHER_ID, type FilterDimension, type Measure } from "./shared";
import type { Pooler, PoolerDimension, PoolerQuota, PoolerStatsInput, PoolerStatsRow } from "./pooler";
import { priced } from "./prices";

// Builds the Usage page from the Account Pooler's sums and BB's names. Every number comes from
// one usage.stats call over the filtered slice; a second, unfiltered call lists what the filters
// can choose from. Projects are not in the ledger: they come from each thread and Drive's
// cross-repo Projects, so the project breakdown is a sum of thread rows, and a project filter
// becomes a thread filter.

const TOP_THREADS = 30;
const TOP_SERIES = 6;
const QUOTA_POINTS = 300;
const RESET_JITTER_MS = 10 * 60_000;

export interface PageDeps {
  pooler: Pooler;
  directory: Directory;
  now: () => number;
}

type LedgerDimension = Extract<FilterDimension, "provider" | "model" | "account" | "role">;
const LEDGER_DIMENSIONS: LedgerDimension[] = ["provider", "model", "account", "role"];

export async function buildPage(input: PageInput, deps: PageDeps): Promise<Page> {
  const range = { from: input.from, to: input.to };
  // The page's series and the Pooler's buckets share these boundaries.
  const starts = bucketStarts(input);
  const bucket = { starts };
  const splitDimension = input.split === "type" ? null : input.split;
  const groups: PoolerDimension[][] = [
    [],
    ["bucket"],
    ["provider"],
    ["model"],
    ["account"],
    ["role"],
    ["thread"],
    ...(splitDimension === null ? [] : [["bucket", splitDimension] as PoolerDimension[]]),
  ];

  // What every filter can take in range: the unfiltered slice, the page itself when unfiltered.
  const filtered = Object.keys(input.filter).length > 0;
  // The reads that need nothing else run together; the quota history is the largest.
  const history = deps.pooler.quota(range).catch(() => null);
  const unfilteredRead = pricedStats(deps.pooler, {
    ...range,
    bucket: filtered ? null : bucket,
    filter: {},
    groups: filtered ? [["provider"], ["model"], ["account"], ["role"], ["thread"]] : groups,
  });
  // A page that answers "unavailable" never awaits it.
  unfilteredRead.catch(() => {});
  let status;
  try {
    status = await deps.pooler.status();
  } catch (error) {
    return {
      status: "unavailable",
      reason: `The Account Pooler (account-pool-local) did not answer: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const unfiltered = await unfilteredRead;
  const [optionProviders, optionModels, optionAccounts, optionRoles, optionThreads] = filtered
    ? unfiltered.results
    : unfiltered.results.slice(2);
  const threadIds = (optionThreads ?? []).flatMap((row) => (row.key.thread ? [row.key.thread] : []));
  const [threads, projects, driveProjects] = await Promise.all([
    deps.directory.threads(threadIds),
    deps.directory.projects().catch(() => new Map<string, string>()),
    deps.directory.driveProjects().catch(() => EMPTY_DRIVE_PROJECTS),
  ]);
  const names = namer(status.accounts, threads, projects, driveProjects);

  const filter: PoolerStatsInput["filter"] = {};
  for (const dimension of LEDGER_DIMENSIONS) {
    const value = input.filter[dimension];
    if (value !== undefined) filter[dimension] = [value === "" ? null : value];
  }
  const project = input.filter.project;
  if (project !== undefined) {
    // "" keeps the requests outside any thread with the threads outside any project.
    filter.thread = [null, ...threadIds].filter((thread) => names.projectOf(thread) === project);
  }

  const stats = filtered ? await pricedStats(deps.pooler, { ...range, bucket, filter, groups }) : unfiltered;
  const [totalRows, bucketRows, providers, models, accounts, roles, threadRows, splitRows] =
    stats.results;
  const totals = totalRows?.[0]?.metrics ?? emptyMetrics();

  const byThread = threadRows ?? [];
  const sumBy = (key: (thread: string | null) => string) => {
    const sums = new Map<string, Metrics>();
    for (const row of byThread) {
      const id = key(row.key.thread ?? null);
      sums.set(id, addMetrics(sums.get(id) ?? emptyMetrics(), row.metrics));
    }
    return [...sums.entries()].map(([id, metrics]) => ({ id, metrics }));
  };
  const rows = (dimension: FilterDimension | "thread", list: Array<{ id: string; metrics: Metrics }>): Row[] =>
    list
      .map(({ id, metrics }) => ({ ...names.label(dimension, id), metrics }))
      // Ties, such as rows without a price in dollars, put the most tokens first.
      .sort(
        (left, right) =>
          amount(right.metrics, input.measure) - amount(left.metrics, input.measure) ||
          amount(right.metrics, "tokens") - amount(left.metrics, "tokens"),
      );
  const ledgerRows = (dimension: LedgerDimension | "thread", list: PricedRow[] | undefined) =>
    rows(
      dimension,
      (list ?? []).map((row) => ({ id: row.key[dimension] ?? "", metrics: row.metrics })),
    );
  const options = (dimension: LedgerDimension, list: PricedRow[] | undefined) =>
    ledgerRows(dimension, list).map(({ id, label, detail }) => ({ id, label, detail }));
  const unfilteredThreads = (optionThreads ?? []).map((row) => row.key.thread ?? null);
  const derivedOptions = (key: (thread: string | null) => string, dimension: FilterDimension) =>
    [...new Set(unfilteredThreads.map(key))]
      .map((id) => names.label(dimension, id))
      .sort((left, right) => left.label.localeCompare(right.label));

  const threadBreakdown = ledgerRows("thread", byThread);
  return {
    status: "ok",
    input: { ...range, bucket: input.bucket, measure: input.measure, split: input.split },
    weights: stats.weights,
    retentionDays: stats.retentionDays,
    oldestHour: stats.oldestHour,
    pendingRows: stats.pendingRows,
    totals,
    series: {
      ...series(starts, bucketRows ?? [], splitDimension, splitRows ?? [], names, input.measure),
      end: bucketEnd(starts.at(-1)!, input.bucket, input.timeZone),
    },
    breakdowns: {
      provider: ledgerRows("provider", providers),
      model: ledgerRows("model", models),
      account: ledgerRows("account", accounts),
      role: ledgerRows("role", roles),
      project: rows("project", sumBy(names.projectOf)),
      thread: threadBreakdown.slice(0, TOP_THREADS),
      threadCount: threadBreakdown.length,
    },
    options: {
      provider: options("provider", optionProviders),
      model: options("model", optionModels),
      account: options("account", optionAccounts),
      role: options("role", optionRoles),
      project: derivedOptions(names.projectOf, "project"),
    },
    quota: quota(input, await history, deps.now(), status.accounts, names),
  };
}

// Dollars need each row's model: every group is read by model as well, priced, then folded back
// to the group's own key. The total is also read by kind, since only warming shows a refresh's
// cost (usdRefresh, 0 in every other row); a group of two dimensions plus model stays within the
// Pooler's three.
type PricedRow = { key: PoolerStatsRow["key"]; metrics: Metrics };

function pricedGroup(group: PoolerDimension[]): PoolerDimension[] {
  const extra: PoolerDimension[] = group.length === 0 ? ["model", "kind"] : ["model"];
  return [...group, ...extra.filter((dimension) => !group.includes(dimension))];
}

async function pricedStats(pooler: Pooler, input: PoolerStatsInput) {
  const stats = await pooler.stats({ ...input, groups: input.groups.map(pricedGroup) });
  const results = stats.results.map((rows, index) => {
    const group = input.groups[index] ?? [];
    const folded = new Map<string, PricedRow>();
    for (const row of rows) {
      const id = JSON.stringify(group.map((dimension) => row.key[dimension] ?? null));
      let entry = folded.get(id);
      if (entry === undefined) {
        entry = { key: Object.fromEntries(group.map((dimension) => [dimension, row.key[dimension]])), metrics: emptyMetrics() };
        folded.set(id, entry);
      }
      addMetrics(entry.metrics, priced(row, stats.weights));
    }
    return [...folded.values()];
  });
  return { ...stats, results };
}

function series(
  starts: number[],
  bucketRows: PricedRow[],
  dimension: Exclude<PageInput["split"], "type"> | null,
  splitRows: PricedRow[],
  names: Namer,
  measure: Measure,
): Omit<OkPage["series"], "end"> {
  const index = new Map(starts.map((at, position) => [at, position]));
  const buckets = starts.map((at) => ({ at, metrics: emptyMetrics() }));
  for (const row of bucketRows) {
    const position = index.get(row.key.bucket ?? -1);
    if (position !== undefined) buckets[position]!.metrics = row.metrics;
  }
  if (dimension === null) return { buckets, keys: [], amounts: [], requests: [] };
  // The top values in the measure keep their own series; the rest is "Other".
  // Ties, such as series without a price in dollars, put the most tokens first, as the breakdowns do.
  const totals = new Map<string, { measure: number; tokens: number }>();
  for (const row of splitRows) {
    const id = row.key[dimension] ?? "";
    const sum = totals.get(id) ?? { measure: 0, tokens: 0 };
    totals.set(id, { measure: sum.measure + amount(row.metrics, measure), tokens: sum.tokens + amount(row.metrics, "tokens") });
  }
  const ranked = [...totals.entries()]
    .sort(([, left], [, right]) => right.measure - left.measure || right.tokens - left.tokens)
    .map(([id]) => id);
  const top = ranked.length <= TOP_SERIES ? ranked : ranked.slice(0, TOP_SERIES - 1);
  const keys = [...top, ...(ranked.length > top.length ? [OTHER_ID] : [])];
  const amounts = keys.map(() => starts.map(() => 0));
  const requests = keys.map(() => starts.map(() => 0));
  for (const row of splitRows) {
    const position = index.get(row.key.bucket ?? -1);
    if (position === undefined) continue;
    const id = row.key[dimension] ?? "";
    const key = top.includes(id) ? keys.indexOf(id) : keys.length - 1;
    amounts[key]![position]! += amount(row.metrics, measure);
    requests[key]![position]! += row.metrics.requests;
  }
  return {
    buckets,
    keys: keys.map((id) => (id === OTHER_ID ? { id: OTHER_ID, label: "Other", detail: null } : names.label(dimension, id))),
    amounts,
    requests,
  };
}

function quota(
  input: PageInput,
  history: PoolerQuota | null,
  now: number,
  accounts: Awaited<ReturnType<Pooler["status"]>>["accounts"],
  names: Namer,
): OkPage["quota"] {
  if (history === null) return [];
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const result = history.accounts.map(({ accountId, points }) => {
    // Anthropic retired Claude's 5h window; an older Pooler's history may still carry it. Codex keeps its own.
    const retired = byId.get(accountId)?.provider === "claude" ? "5h" : null;
    const windows = new Map<string, { points: Array<[number, number]>; resets: number[]; resetAt: number | null }>();
    for (const point of points) {
      for (const [name, window] of Object.entries(point.windows)) {
        // A window without a length (a Codex slot) carries no limit.
        if (!/^\d+[mhd]\b/u.test(name) || name === retired) continue;
        let entry = windows.get(name);
        if (entry === undefined) {
          entry = { points: [], resets: [], resetAt: null };
          windows.set(name, entry);
        }
        entry.points.push([Math.max(point.at, input.from), window.utilization]);
        // The window rolled over when its reset time moved on; reads of one window differ by seconds.
        const previous = entry.resetAt;
        if (window.resetAt !== null && previous !== null && window.resetAt - previous > RESET_JITTER_MS && previous >= input.from && previous <= Math.min(now, input.to))
          entry.resets.push(previous);
        if (window.resetAt !== null) entry.resetAt = window.resetAt;
      }
    }
    const account = byId.get(accountId);
    return {
      accountId,
      label: names.label("account", accountId).label,
      status: account?.status ?? null,
      active: account?.active ?? false,
      windows: [...windows.entries()]
        .sort(([left], [right]) => windowOrder(left) - windowOrder(right) || left.localeCompare(right))
        .map(([name, entry]) => ({
          name,
          points: downsample(entry.points, input.from, input.to),
          resets: entry.resets,
        })),
    };
  });
  // Current accounts first, in the Pooler's order; removed ones after, when seen in range. The
  // account and provider filters apply; a removed account has no known provider.
  const seen = new Set(history.accounts.filter(({ points }) => points.some((point) => point.at >= input.from)).map(({ accountId }) => accountId));
  const { account: onlyAccount, provider: onlyProvider } = input.filter;
  const order = (id: string) => {
    const position = accounts.findIndex((account) => account.id === id);
    return position === -1 ? accounts.length : position;
  };
  return result
    .filter((account) => byId.has(account.accountId) || seen.has(account.accountId))
    .filter((account) => onlyAccount === undefined || account.accountId === onlyAccount)
    .filter((account) => onlyProvider === undefined || byId.get(account.accountId)?.provider === onlyProvider)
    .sort((left, right) => order(left.accountId) - order(right.accountId));
}

function windowOrder(name: string): number {
  if (name === "5h") return 0;
  if (name === "7d") return 1;
  return 2;
}

/** At most QUOTA_POINTS points: the highest utilization in each slot of the range. */
export function downsample(points: Array<[number, number]>, from: number, to: number): Array<[number, number]> {
  if (points.length <= QUOTA_POINTS) return points;
  const width = (to - from) / QUOTA_POINTS;
  const slots = new Map<number, [number, number]>();
  for (const point of points) {
    const slot = Math.min(QUOTA_POINTS - 1, Math.floor((point[0] - from) / width));
    const kept = slots.get(slot);
    if (kept === undefined || point[1] > kept[1]) slots.set(slot, point);
  }
  return [...slots.values()].sort((left, right) => left[0] - right[0]);
}

// --- Names ---

type Namer = ReturnType<typeof namer>;

const PROVIDERS: Record<string, string> = { claude: "Claude", codex: "Codex" };
const ROLES: Record<string, string> = {
  coordinator: "Coordinator",
  work: "Worker",
  review: "Reviewer",
  adhoc: "Ad hoc",
  standalone: "Standalone",
};

/** "claude-opus-5-5" → "Opus 5.5", "claude-haiku-4-5-20251001" → "Haiku 4.5", "gpt-6.1-sol" → "GPT-6.1 Sol". */
export function modelName(model: string): string {
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/u.exec(model);
  if (claude !== null) {
    const family = claude[1]!.charAt(0).toUpperCase() + claude[1]!.slice(1);
    return `${family} ${claude[2]}${claude[3] === undefined ? "" : `.${claude[3]}`}`;
  }
  const gpt = /^gpt-([\d.]+)(?:-(.+))?$/u.exec(model);
  if (gpt !== null) {
    const variant = gpt[2]?.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
    return `GPT-${gpt[1]}${variant === undefined ? "" : ` ${variant}`}`;
  }
  return model;
}

const DRIVE_PROJECT_PREFIX = "drive:";
const REPO_PROJECT_PREFIX = "repo:";

function namer(
  accounts: Awaited<ReturnType<Pooler["status"]>>["accounts"],
  threads: Map<string, ThreadInfo>,
  projects: Map<string, string>,
  driveProjects: DriveProjects,
) {
  const accountNames = new Map(accounts.map((account) => [account.id, account.email ?? account.label]));
  const driveProjectById = new Map(driveProjects.projects.map((project) => [project.id, project]));
  const repoToDriveProject = new Map<string, string>();
  for (const project of driveProjects.projects) {
    for (const repoId of project.repoIds) repoToDriveProject.set(repoId, project.id);
  }
  const projectOf = (thread: string | null): string => {
    if (thread === null) return "";
    const override = driveProjects.threadProjects[thread];
    if (override !== undefined && driveProjectById.has(override)) return `${DRIVE_PROJECT_PREFIX}${override}`;
    const repoId = threads.get(thread)?.projectId ?? null;
    if (repoId === null) return "";
    const driveId = repoToDriveProject.get(repoId);
    return driveId !== undefined ? `${DRIVE_PROJECT_PREFIX}${driveId}` : `${REPO_PROJECT_PREFIX}${repoId}`;
  };
  const projectName = (id: string): string | null => {
    if (id === "") return null;
    if (id.startsWith(DRIVE_PROJECT_PREFIX))
      return driveProjectById.get(id.slice(DRIVE_PROJECT_PREFIX.length))?.name ?? null;
    if (id.startsWith(REPO_PROJECT_PREFIX))
      return projects.get(id.slice(REPO_PROJECT_PREFIX.length)) ?? null;
    return projects.get(id) ?? null;
  };
  const rawProjectId = (id: string): string => {
    if (id.startsWith(DRIVE_PROJECT_PREFIX)) return id.slice(DRIVE_PROJECT_PREFIX.length);
    if (id.startsWith(REPO_PROJECT_PREFIX)) return id.slice(REPO_PROJECT_PREFIX.length);
    return id;
  };
  const label = (dimension: FilterDimension | "thread", id: string): Label => {
    switch (dimension) {
      case "provider":
        return { id, label: PROVIDERS[id] ?? (id || "Unknown"), detail: null };
      case "model":
        return id === "" ? { id, label: "Unknown model", detail: null } : { id, label: modelName(id), detail: id };
      case "account":
        return accountNames.has(id)
          ? { id, label: accountNames.get(id)!, detail: null }
          : { id, label: `Removed account ${id.slice(0, 8)}`, detail: id };
      case "role":
        return { id, label: id === "" ? "Not linked" : (ROLES[id] ?? id), detail: null };
      case "project":
        return {
          id,
          label: id === "" ? "Unattributed" : (projectName(id) ?? `Project ${rawProjectId(id)}`),
          detail: null,
        };
      case "thread": {
        if (id === "") return { id, label: "Not linked to a thread", detail: "Helpers, titles and sessions the Pooler could not link" };
        const thread = threads.get(id);
        const resolvedName = projectName(projectOf(id));
        const repoName = thread?.projectId == null ? null : (projects.get(thread.projectId) ?? null);
        const detail = [
          resolvedName,
          repoName !== null && repoName.toLowerCase() !== resolvedName?.toLowerCase() ? repoName : null,
        ]
          .filter((part) => part !== null)
          .join(" · ");
        return { id, label: thread?.title ?? id, detail: detail === "" ? null : detail };
      }
    }
  };
  return { label, projectOf };
}
