type MergeableState = "mergeable" | "conflicting" | "unknown";
export const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
export const FAILED = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
]);
export function mergeable(value: unknown): MergeableState {
  return value === "MERGEABLE" ? "mergeable" : value === "CONFLICTING" ? "conflicting" : "unknown";
}

export const WATCH_TICK_MS = 2 * 60_000;
/** A pass after a list lands waits this long for the other lists of the same fetch. */
export const WATCH_SETTLE_MS = 2_000;
/** No check this long after a push wakes once (in a repository whose PRs have checks). */
export const NO_CHECKS_MS = 15 * 60_000;
/** Comment-only wakes in a row before comments stop waking; news about checks, conflicts or a push resets it. */
export const COMMENT_WAKE_CAP = 10;
/** PRs a watch request asks for: 25 took ~2.5 s and 1 point on Equisafe (live, 2026-10-28). */
export const WATCH_PAGE = 25;
const WATCH_COMMENTS = 20;
/** A failed watch read is retried after this, doubling with each failure, up to WATCH_RETRY_MAX_MS. */
export const WATCH_RETRY_MS = 2 * 60_000;
export type ChangeKind = "checks-failed" | "checks-passed" | "new-comments" | "conflicting" | "no-checks";

// GitHub ---------------------------------------------------------------------

/** The fields of a page of check contexts; `id` is the variable holding the PR's id, which `isRequired` needs. */
const contextFields = (id: string) => `pageInfo { hasNextPage endCursor } nodes { __typename
      ... on CheckRun { name status conclusion isRequired(pullRequestId: ${id}) checkSuite { databaseId app { databaseId } workflowRun { event workflow { databaseId } } } }
      ... on StatusContext { context state isRequired(pullRequestId: ${id}) }
    }`;

/** One more page of a PR's checks, after `$after`; `headRefOid` tells whether it is still the head read before. */
export const CHECKS_PAGE_QUERY = `query($id: ID!, $after: String!) {
  node(id: $id) { ... on PullRequest { headRefOid
    commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100, after: $after) { ${contextFields("$id")} } } } } }
  } }
}`;
/** Pages of checks a watch read takes at most (1,000 checks); past them, the rollup's state speaks for the rest. */
export const CHECK_PAGES = 10;

/** A PR's node id by repository and number, for a watch on a PR no list shows. */
export const PR_ID_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`;

/**
 * The watch query for `count` PRs by node id, `p0` to `p<count-1>`: state, title, head,
 * mergeability, the head commit's checks with whether the base branch requires each (`isRequired`
 * needs the PR's id, so each PR is its own alias), and the latest comments and reviews.
 * `baseline`: also the review decision and unresolved review threads, which only the watch call's
 * answer shows. And the `gh` account's login, whose comments never wake: a watch whose repository
 * no Adventure lists learns it here.
 */
export function watchQuery(count: number, baseline = false): string {
  const indexes = Array.from({ length: count }, (_, i) => i);
  const review = baseline
    ? `
    reviewDecision reviewThreads(first: 100) { totalCount nodes { isResolved } }`
    : "";
  return `query(${indexes.map((i) => `$i${i}: ID!`).join(", ")}) {\n  viewer { login }\n${indexes
    .map(
      (i) => `  p${i}: node(id: $i${i}) { ... on PullRequest {
    id number title state headRefOid mergeable createdAt${review}
    baseRef { branchProtectionRule { requiredStatusCheckContexts }
      rules(first: 50) { pageInfo { hasNextPage } nodes { type parameters { ... on RequiredStatusChecksParameters { requiredStatusChecks { context } } } } } }
    commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { ${contextFields(`$i${i}`)} } } } } }
    comments(last: ${WATCH_COMMENTS}) { nodes { url createdAt author { __typename login } } }
    reviews(last: ${WATCH_COMMENTS}) { nodes { url submittedAt state author { __typename login } } }
  } }`,
    )
    .join("\n")}\n}`;
}

export interface WatchCheck {
  name: string;
  outcome: "passed" | "failed" | "pending";
  required: boolean;
  /**
   * W563, T169: passed as skipped or neutral. Next to a real success they don't mask it; alone
   * they are no pass: a push's placeholders (jobs skipped by their condition, an app's neutral
   * status) report before the workflow that does the work registers, and on a draft PR nothing
   * ever does.
   */
  skipped?: true;
  /**
   * W608: what makes a check run one of a series (its workflow and event, or for a run outside
   * Actions its app), and its check suite (workflow run), the newest of which counts (latestRuns).
   */
  run?: { source: string; suite: number };
}

export interface WatchComment {
  url: string;
  at: number;
  author: string;
  bot: boolean;
  /** A review's state, lower case (commented, approved, changes_requested…); null for a comment. */
  review: string | null;
}

/** What a watch read says of one PR. */
export interface WatchFacts {
  state: "OPEN" | "MERGED" | "CLOSED";
  /** Absent in a node without it (older fixtures). */
  title?: string;
  head: string;
  /** GitHub's "unknown" while it computes. */
  mergeable: MergeableState;
  /** When the PR was opened. */
  createdAt: number;
  /** The latest run of each check (latestRuns). */
  checks: WatchCheck[];
  /**
   * More checks than were read: `checks` is only part of them, and the rollup's overall state
   * (SUCCESS, FAILURE, ERROR, PENDING, EXPECTED) speaks for the rest; `cursor` reads the next
   * page. Absent when complete.
   */
  more?: { rollup: string; cursor: string | null };
  /**
   * The check names the base branch requires (classic protection and rulesets), whether they
   * reported or not; empty when none; absent when unknown (no base branch, too many rules).
   */
  required?: string[];
  comments: WatchComment[];
  /** A baseline read's review state (watchQuery's `baseline`): GitHub's decision, lower case, and the unresolved threads of the first 100. */
  review?: { decision: string | null; unresolved: number; more: boolean };
}

/** The failing check's name when only checks past the first 100 fail. */
export const CHECKS_PAST_100 = "a check past the first 100";

const time = (value: unknown) =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const nodes = (value: unknown): Record<string, any>[] => {
  const list = (value as { nodes?: unknown } | null | undefined)?.nodes;
  return Array.isArray(list)
    ? list.filter((n): n is Record<string, any> => typeof n === "object" && n !== null)
    : [];
};

/** One PR's watch facts from its node; null for a PR gone or malformed. */
export function parseWatch(node: unknown): WatchFacts | null {
  const n = node as Record<string, any> | null;
  if (!n || typeof n !== "object" || typeof n.headRefOid !== "string") return null;
  const state = n.state === "OPEN" || n.state === "MERGED" || n.state === "CLOSED" ? n.state : null;
  if (!state) return null;
  const rollup = nodes(n.commits)[0]?.commit?.statusCheckRollup;
  const checks = latestRuns(parseChecks(rollup?.contexts));
  const comments: WatchComment[] = [];
  for (const [list, field] of [
    [n.comments, "createdAt"],
    [n.reviews, "submittedAt"],
  ] as const)
    for (const c of nodes(list)) {
      const at = time(c[field]);
      if (at === null || typeof c.url !== "string") continue;
      comments.push({
        url: c.url,
        at,
        author: typeof c.author?.login === "string" ? c.author.login : "ghost",
        bot: c.author?.__typename === "Bot",
        review: list === n.reviews && typeof c.state === "string" ? c.state.toLowerCase() : null,
      });
    }
  comments.sort((a, b) => a.at - b.at);
  const more =
    rollup?.contexts?.pageInfo?.hasNextPage === true
      ? { more: { rollup: String(rollup.state ?? ""), cursor: nextCursor(rollup.contexts) } }
      : {};
  const required = requiredNames(n.baseRef);
  const threads = n.reviewThreads as { totalCount?: unknown; nodes?: unknown } | null | undefined;
  const review =
    threads && typeof threads === "object"
      ? {
          review: {
            decision:
              typeof n.reviewDecision === "string" && n.reviewDecision ? n.reviewDecision.toLowerCase() : null,
            unresolved: nodes(threads).filter((t) => t.isResolved === false).length,
            more: typeof threads.totalCount === "number" && threads.totalCount > nodes(threads).length,
          },
        }
      : {};
  return {
    state,
    ...(typeof n.title === "string" ? { title: n.title } : {}),
    head: n.headRefOid,
    mergeable: mergeable(n.mergeable),
    createdAt: time(n.createdAt) ?? 0,
    checks,
    ...more,
    ...(required ? { required } : {}),
    comments,
    ...review,
  };
}

/** The checks a base branch requires, from classic protection and rulesets; null when its rules can't all be read. */
function requiredNames(baseRef: Record<string, any> | null | undefined): string[] | null {
  if (!baseRef || typeof baseRef !== "object" || baseRef.rules?.pageInfo?.hasNextPage !== false) return null;
  const names = new Set<string>();
  for (const name of Array.isArray(baseRef.branchProtectionRule?.requiredStatusCheckContexts)
    ? baseRef.branchProtectionRule.requiredStatusCheckContexts
    : [])
    if (typeof name === "string") names.add(name);
  for (const rule of nodes(baseRef.rules))
    if (rule.type === "REQUIRED_STATUS_CHECKS")
      for (const check of Array.isArray(rule.parameters?.requiredStatusChecks)
        ? rule.parameters.requiredStatusChecks
        : [])
        if (typeof check?.context === "string") names.add(check.context);
  return [...names].sort();
}

/** One page of check contexts. */
export function parseChecks(contexts: unknown): WatchCheck[] {
  const checks: WatchCheck[] = [];
  for (const context of nodes(contexts)) {
    const name = context.__typename === "CheckRun" ? context.name : context.context;
    if (typeof name !== "string" || !name) continue;
    // A check run's conclusion once completed, a status context's state.
    const value = String(
      context.__typename === "CheckRun"
        ? context.status === "COMPLETED"
          ? context.conclusion
          : ""
        : context.state,
    ).toUpperCase();
    checks.push({
      name,
      outcome: PASSED.has(value) ? "passed" : FAILED.has(value) ? "failed" : "pending",
      required: context.isRequired === true,
      ...(value === "SKIPPED" || value === "NEUTRAL" ? { skipped: true as const } : {}),
      ...(context.__typename === "CheckRun" ? runOf(context) : {}),
    });
  }
  return checks;
}

type CheckSuite = {
  databaseId?: unknown;
  app?: { databaseId?: unknown } | null;
  workflowRun?: { event?: unknown; workflow?: { databaseId?: unknown } | null } | null;
};

/** An app's series key (WatchCheck.run.source) starts with this; a workflow's, with its event, which has no NUL. */
const APP = "app\0";

/** A check run's series and suite (WatchCheck.run), or nothing where GitHub left one out. */
function runOf(context: { checkSuite?: CheckSuite | null }): Pick<WatchCheck, "run"> {
  const suite = context.checkSuite;
  if (typeof suite?.databaseId !== "number") return {};
  const source = suite.workflowRun
    ? workflowSource(suite.workflowRun)
    : typeof suite.app?.databaseId === "number"
      ? `${APP}${suite.app.databaseId}`
      : null;
  return source ? { run: { source, suite: suite.databaseId } } : {};
}

const workflowSource = ({ event, workflow }: NonNullable<CheckSuite["workflowRun"]>) =>
  typeof event === "string" && typeof workflow?.databaseId === "number"
    ? `${event} workflow ${workflow.databaseId}`
    : null;

/**
 * W608: the checks of the latest run of each workflow (on one event): its newest check suite
 * replaces the ones before it whole. A workflow that runs again on the same head (marking a draft
 * ready for review) cancels the run before it, whose cancelled jobs stay in the rollup next to the
 * new run's; they no longer gate the PR. Whole runs, not one job name at a time: a job named one
 * way in the old run can be named another in the new one (a reusable workflow's job is "check"
 * when skipped, "check / Check" when it ran), or not exist there yet (a job that waits on others is
 * listed once it starts). Every check of the newest suite counts, jobs sharing a name included:
 * the rollup lists only the latest attempt of each. An app outside Actions has no such evidence,
 * so its newer suite replaces only the checks it names again.
 * A required check dropped this way, which no check kept reports under its name, stays as pending:
 * expected, not yet reported, so it blocks a pass without failing (where the base branch's
 * required names are unknown, it is the only witness that the name is required).
 * The cost: a job re-run by hand in a superseded run stays hidden behind the newer run. And past
 * CHECK_PAGES the rollup's own state, which still counts superseded runs, speaks for the rest.
 * Status contexts, and runs without a suite, are kept as they are.
 */
export function latestRuns(checks: readonly WatchCheck[]): WatchCheck[] {
  const series = (name: string, { source }: NonNullable<WatchCheck["run"]>) =>
    source.startsWith(APP) ? `${source}\0${name}` : source;
  const newest = new Map<string, number>();
  for (const { name, run } of checks)
    if (run && run.suite > (newest.get(series(name, run)) ?? -Infinity)) newest.set(series(name, run), run.suite);
  const kept = checks.filter(({ name, run }) => !run || run.suite === newest.get(series(name, run)));
  const reported = new Set(kept.map((c) => c.name));
  const expected = new Map<string, WatchCheck>();
  // Each keeps its own `run`, so a later page's read (morePages) drops it again once its name reports.
  for (const { name, required, run } of checks)
    if (run && required && !reported.has(name) && !expected.has(name))
      expected.set(name, { name, outcome: "pending", required, run });
  return [...kept, ...expected.values()];
}

const nextCursor = (contexts: unknown): string | null => {
  const info = (contexts as { pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } } | null)?.pageInfo;
  return info?.hasNextPage === true && typeof info.endCursor === "string" ? info.endCursor : null;
};

// The diff ---------------------------------------------------------------------

/** What the watcher last saw of a PR. */
export interface WatchState {
  /** The head SHA it describes. */
  head: string;
  /** The list facts its last watch read was for (listFingerprint); a different one calls for a read. Never a wake's fact. */
  fingerprint: string;
  /** Failing check names at `head`. */
  failing: string[];
  /** Every required check (every check, where none is required) passed at `head`. */
  passed: boolean;
  /** The last known mergeability; GitHub's "unknown" while it computes doesn't replace it. */
  mergeable: MergeableState;
  /**
   * W614: `head` passed while it conflicts, which no checks-passed wake told: one goes once the
   * conflict clears with the checks still passed on that head. Absent in older states.
   */
  passOwed?: boolean;
  /** The newest comment or review seen: later ones are news, and so are others at that time not in `seenAt`. */
  seenUntil: number;
  /** The URLs of those seen at `seenUntil`. */
  seenAt?: string[];
  /** When `head` was pushed, as far as the watcher knows; null for a baseline's head that had checks. */
  pushedAt: number | null;
  /** No-checks woke (or can no longer wake) for `head`. */
  noChecksDone: boolean;
  /** Comment-only wakes in a row. */
  commentWakes: number;
  /** Merged or closed: no longer listed or diffed. */
  ended: "MERGED" | "CLOSED" | null;
  /** When its last watch read ran: one older than WATCH_RESYNC_MS is read again. */
  readAt: number;
}

export interface Change {
  kind: ChangeKind;
  /** checks-failed: the newly failing names; checks-passed: the checks that passed. */
  checks?: string[];
  /** checks-passed: whether those are the required ones (else every check, none being required). */
  required?: boolean;
  /** new-comments: the new comments and reviews, oldest first. */
  comments?: WatchComment[];
}

const EMPTY: Omit<WatchState, "seenUntil" | "fingerprint" | "readAt"> = {
  head: "",
  failing: [],
  passed: false,
  mergeable: "unknown",
  pushedAt: null,
  noChecksDone: false,
  commentWakes: 0,
  ended: null,
};

/** Failing check names; past 100 checks, the rollup tells of a failure the first 100 don't show. */
const failingNames = (watch: WatchFacts) => {
  const names = [...new Set(watch.checks.filter((c) => c.outcome === "failed").map((c) => c.name))].sort();
  return !names.length && (watch.more?.rollup === "FAILURE" || watch.more?.rollup === "ERROR")
    ? [CHECKS_PAST_100]
    : names;
};
/**
 * The checks that gate the PR and whether they all passed: every check the base branch requires
 * (or GitHub marks required), each of which must have reported and passed; else every check.
 * `placeholders` (W563, T169): where none is required, all of them passed as skipped or neutral,
 * all read; that is no pass, ever: nothing ran. A check that registers later passes of its own.
 */
const gate = (watch: WatchFacts) => {
  const names = new Set([...(watch.required ?? []), ...watch.checks.filter((c) => c.required).map((c) => c.name)]);
  if (names.size) {
    // A required check that never reported (a workflow skipped by its path filter) blocks the merge.
    const passed = [...names].every((name) => {
      const runs = watch.checks.filter((c) => c.name === name);
      return runs.length > 0 && runs.every((c) => c.outcome === "passed");
    });
    return {
      names: [...names].sort(),
      required: true,
      passed: passed && (!watch.more || watch.more.rollup === "SUCCESS" || !!watch.required),
      placeholders: false,
    };
  }
  // Past 100 checks, a failing one may be among the unread: only the whole rollup's success says they passed.
  const done =
    watch.checks.length > 0 &&
    watch.checks.every((c) => c.outcome === "passed") &&
    (!watch.more || watch.more.rollup === "SUCCESS");
  // Past the checks read, the rollup's success speaks for the rest.
  const placeholders = done && !watch.more && watch.checks.every((c) => c.skipped);
  return {
    names: [...new Set(watch.checks.map((c) => c.name))].sort(),
    required: false,
    passed: done && !placeholders,
    placeholders,
  };
};

/** The comment cursor after seeing `comments`: the newest time, and every URL seen at it. */
function seen(
  prev: Pick<WatchState, "seenUntil" | "seenAt"> | null,
  comments: readonly WatchComment[],
): { seenUntil: number; seenAt: string[] } {
  const until = Math.max(prev?.seenUntil ?? 0, ...comments.map((c) => c.at));
  const at = comments.filter((c) => c.at === until).map((c) => c.url);
  return {
    seenUntil: until,
    seenAt: [...new Set([...(prev && prev.seenUntil === until ? (prev.seenAt ?? []) : []), ...at])],
  };
}

/**
 * A baseline: the PR as the watch call read it, waking nobody. A head without any check yet counts
 * as pushed now, so no check NO_CHECKS_MS after the watch still wakes.
 */
export function baselineState(watch: WatchFacts, now: number, fingerprint: string): WatchState {
  const unchecked = watch.checks.length === 0 && !watch.more;
  return {
    ...EMPTY,
    head: watch.head,
    fingerprint,
    readAt: now,
    failing: failingNames(watch),
    passed: gate(watch).passed,
    mergeable: watch.mergeable,
    passOwed: gate(watch).passed && watch.mergeable === "conflicting",
    ...seen(null, watch.comments),
    pushedAt: unchecked ? now : null,
    noChecksDone: !unchecked,
    ended: watch.state === "OPEN" ? null : watch.state,
  };
}

/**
 * The changes from `prev` (the baseline, or the last read's state) to the PR as one watch read saw
 * it: every fact comes from that read, so none of a wake's can be of another head. `login` is the
 * `gh` account, whose comments never wake (null: comments are left for a pass that knows it).
 * `repoHasChecks`: some listed PR of its repository has checks, so a PR without any after a push
 * is news. `fingerprint`: the list facts the read was for (WatchState.fingerprint). `capped`:
 * comments that would have woken past COMMENT_WAKE_CAP.
 */
export function diffWatch(
  prev: WatchState,
  watch: WatchFacts,
  context: { now: number; login: string | null; repoHasChecks: boolean; fingerprint: string },
): { state: WatchState; changes: Change[]; capped: boolean } {
  const { now, fingerprint } = context;
  if (watch.state !== "OPEN")
    return { state: { ...prev, fingerprint, readAt: now, ended: watch.state }, changes: [], capped: false };
  const pushed = watch.head !== prev.head;
  let changes: Change[] = [];
  const was = pushed ? [] : prev.failing;
  const failing = failingNames(watch);
  const fresh = failing.filter((name) => !was.includes(name));
  if (fresh.length) changes.push({ kind: "checks-failed", checks: fresh });
  const gating = gate(watch);
  const passed = gating.passed;
  const mergeable = watch.mergeable === "unknown" ? prev.mergeable : watch.mergeable;
  const conflicting = mergeable === "conflicting";
  // W614: no pass wake while it conflicts. A pass is owed (also when a conflict starts on a passed
  // head: the conflict wake takes it back) until it goes once the conflict clears on this head; a
  // push or a failure ends the debt.
  const owed =
    passed && (pushed || !prev.passed || !!prev.passOwed || (conflicting && prev.mergeable !== "conflicting"));
  if (owed && !conflicting)
    changes.push({ kind: "checks-passed", checks: gating.names, required: gating.required });
  let cursor = { seenUntil: prev.seenUntil, seenAt: prev.seenAt ?? [] };
  if (context.login) {
    const own = context.login.toLowerCase();
    const edge = new Set(cursor.seenAt);
    const news = watch.comments.filter(
      (c) =>
        (c.at > cursor.seenUntil || (c.at === cursor.seenUntil && !edge.has(c.url))) &&
        c.author.toLowerCase() !== own,
    );
    if (news.length) changes.push({ kind: "new-comments", comments: news });
    cursor = seen(prev, watch.comments);
  }
  if (watch.mergeable === "conflicting" && prev.mergeable !== "conflicting") changes.push({ kind: "conflicting" });
  // A head is pushed when the watcher first sees it.
  const pushedAt = pushed ? now : prev.pushedAt;
  let noChecksDone = (pushed ? false : prev.noChecksDone) || watch.checks.length > 0 || !!watch.more;
  if (!noChecksDone && pushedAt !== null && now - pushedAt >= NO_CHECKS_MS && context.repoHasChecks) {
    changes.push({ kind: "no-checks" });
    noChecksDone = true;
  }
  let commentWakes = pushed || changes.some((c) => c.kind !== "new-comments") ? 0 : prev.commentWakes;
  let capped = false;
  if (changes.length && changes.every((c) => c.kind === "new-comments")) {
    if (commentWakes >= COMMENT_WAKE_CAP) {
      capped = true;
      changes = [];
    } else commentWakes++;
  }
  return {
    state: {
      head: watch.head,
      fingerprint,
      failing,
      passed,
      mergeable,
      passOwed: owed && conflicting,
      ...cursor,
      pushedAt,
      noChecksDone,
      commentWakes,
      ended: null,
      readAt: now,
    },
    changes,
    capped,
  };
}

// Messages ---------------------------------------------------------------------
