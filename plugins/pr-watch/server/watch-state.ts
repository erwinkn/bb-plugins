export type MergeableState = "mergeable" | "conflicting" | "unknown";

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

/** Default background polling interval (60 seconds). */
export const POLL_INTERVAL_MS = 60_000;
/** Minimum interval between automatic polls of the same PR unless forced. */
export const POLL_MIN_AGE_MS = 50_000;
/** No check this long after a push wakes once (in a repository whose PRs have checks). */
export const NO_CHECKS_MS = 15 * 60_000;
/** Comment-only wakes in a row before comments stop waking; other news or a push resets it. */
export const COMMENT_WAKE_CAP = 10;
/** Max PRs per batched GraphQL query. */
export const WATCH_PAGE = 25;
/** Max check pages read per PR (1,000 checks); past them the rollup state speaks for the rest. */
export const CHECK_PAGES = 10;
const WATCH_COMMENTS = 20;
const BODY_PREVIEW_MAX = 160;

export type ChangeKind =
  | "checks-failed"
  | "checks-passed"
  | "new-comments"
  | "conflicting"
  | "conflicts-resolved"
  | "ready-for-review"
  | "converted-to-draft"
  | "merged"
  | "closed"
  | "reopened"
  | "no-checks";

// GraphQL queries ------------------------------------------------------------

const contextFields = (id: string) => `pageInfo { hasNextPage endCursor } nodes { __typename
      ... on CheckRun { name status conclusion isRequired(pullRequestId: ${id}) checkSuite { databaseId app { databaseId } workflowRun { event workflow { databaseId } } } }
      ... on StatusContext { context state isRequired(pullRequestId: ${id}) }
    }`;

export const CHECKS_PAGE_QUERY = `query($id: ID!, $after: String!) {
  node(id: $id) { ... on PullRequest { headRefOid
    commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100, after: $after) { ${contextFields("$id")} } } } } }
  } }
}`;

export const PR_ID_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`;

export function watchQuery(count: number): string {
  const indexes = Array.from({ length: count }, (_, i) => i);
  return `query(${indexes.map((i) => `$i${i}: ID!`).join(", ")}) {\n  viewer { login }\n${indexes
    .map(
      (i) => `  p${i}: node(id: $i${i}) { ... on PullRequest {
    id number title state isDraft headRefOid mergeable createdAt
    baseRef { branchProtectionRule { requiredStatusCheckContexts }
      rules(first: 50) { pageInfo { hasNextPage } nodes { type parameters { ... on RequiredStatusChecksParameters { requiredStatusChecks { context } } } } } }
    commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { ${contextFields(`$i${i}`)} } } } } }
    comments(last: ${WATCH_COMMENTS}) { nodes { url createdAt body author { __typename login } } }
    reviews(last: ${WATCH_COMMENTS}) { nodes { url submittedAt state body comments(last: 5) { totalCount nodes { body } } author { __typename login } } }
  } }`,
    )
    .join("\n")}\n}`;
}

// Parsed facts ---------------------------------------------------------------

export interface WatchCheck {
  name: string;
  outcome: "passed" | "failed" | "pending";
  required: boolean;
  skipped?: true;
  run?: { source: string; suite: number };
}

export interface WatchComment {
  url: string;
  at: number;
  author: string;
  bot: boolean;
  /** Review state (lower case) for reviews; null for issue comments. */
  review: string | null;
  /** Short single-line body excerpt, if present. */
  excerpt?: string;
}

export interface WatchFacts {
  state: "OPEN" | "MERGED" | "CLOSED";
  title?: string;
  isDraft: boolean;
  head: string;
  mergeable: MergeableState;
  createdAt: number;
  checks: WatchCheck[];
  more?: { rollup: string; cursor: string | null };
  required?: string[];
  comments: WatchComment[];
}

export const CHECKS_PAST_100 = "a check past the first 100";

const time = (value: unknown) =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;

const nodes = (value: unknown): Record<string, any>[] => {
  const list = (value as { nodes?: unknown } | null | undefined)?.nodes;
  return Array.isArray(list)
    ? list.filter((n): n is Record<string, any> => typeof n === "object" && n !== null)
    : [];
};

function excerptOf(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) return undefined;
  return compact.length > BODY_PREVIEW_MAX ? `${compact.slice(0, BODY_PREVIEW_MAX - 1)}…` : compact;
}

function reviewExcerpt(review: Record<string, any>): string | undefined {
  const own = excerptOf(review.body);
  if (own) return own;
  const inlineNodes = nodes(review.comments);
  const inlineCount =
    typeof review.comments?.totalCount === "number" ? review.comments.totalCount : inlineNodes.length;
  const firstInline = inlineNodes.map((item) => excerptOf(item.body)).find(Boolean);
  if (firstInline) {
    return inlineCount > 1 ? `(${inlineCount} inline comments) ${firstInline}` : firstInline;
  }
  return inlineCount > 0 ? `${inlineCount} inline comment${inlineCount === 1 ? "" : "s"}` : undefined;
}

export function parseWatch(node: unknown): WatchFacts | null {
  const n = node as Record<string, any> | null;
  if (!n || typeof n !== "object" || typeof n.headRefOid !== "string") return null;
  const state = n.state === "OPEN" || n.state === "MERGED" || n.state === "CLOSED" ? n.state : null;
  if (!state) return null;
  const rollup = nodes(n.commits)[0]?.commit?.statusCheckRollup;
  const checks = latestRuns(parseChecks(rollup?.contexts));
  const comments: WatchComment[] = [];
  for (const c of nodes(n.comments)) {
    const at = time(c.createdAt);
    if (at === null || typeof c.url !== "string") continue;
    const excerpt = excerptOf(c.body);
    comments.push({
      url: c.url,
      at,
      author: typeof c.author?.login === "string" ? c.author.login : "ghost",
      bot: c.author?.__typename === "Bot",
      review: null,
      ...(excerpt ? { excerpt } : {}),
    });
  }
  for (const r of nodes(n.reviews)) {
    const at = time(r.submittedAt);
    if (at === null || typeof r.url !== "string") continue;
    const excerpt = reviewExcerpt(r);
    comments.push({
      url: r.url,
      at,
      author: typeof r.author?.login === "string" ? r.author.login : "ghost",
      bot: r.author?.__typename === "Bot",
      review: typeof r.state === "string" ? r.state.toLowerCase() : "commented",
      ...(excerpt ? { excerpt } : {}),
    });
  }
  comments.sort((a, b) => a.at - b.at);
  const more =
    rollup?.contexts?.pageInfo?.hasNextPage === true
      ? { more: { rollup: String(rollup.state ?? ""), cursor: nextCursor(rollup.contexts) } }
      : {};
  const required = requiredNames(n.baseRef);
  return {
    state,
    ...(typeof n.title === "string" ? { title: n.title } : {}),
    isDraft: n.isDraft === true,
    head: n.headRefOid,
    mergeable: mergeable(n.mergeable),
    createdAt: time(n.createdAt) ?? 0,
    checks,
    ...more,
    ...(required ? { required } : {}),
    comments,
  };
}

function requiredNames(baseRef: Record<string, any> | null | undefined): string[] | null {
  if (!baseRef || typeof baseRef !== "object" || baseRef.rules?.pageInfo?.hasNextPage !== false) return null;
  const names = new Set<string>();
  for (const name of Array.isArray(baseRef.branchProtectionRule?.requiredStatusCheckContexts)
    ? baseRef.branchProtectionRule.requiredStatusCheckContexts
    : []) {
    if (typeof name === "string") names.add(name);
  }
  for (const rule of nodes(baseRef.rules)) {
    if (rule.type === "REQUIRED_STATUS_CHECKS") {
      for (const check of Array.isArray(rule.parameters?.requiredStatusChecks)
        ? rule.parameters.requiredStatusChecks
        : []) {
        if (typeof check?.context === "string") names.add(check.context);
      }
    }
  }
  return [...names].sort();
}

export function parseChecks(contexts: unknown): WatchCheck[] {
  const checks: WatchCheck[] = [];
  for (const context of nodes(contexts)) {
    const name = context.__typename === "CheckRun" ? context.name : context.context;
    if (typeof name !== "string" || !name) continue;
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

const APP = "app\0";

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

export function latestRuns(checks: readonly WatchCheck[]): WatchCheck[] {
  const series = (name: string, { source }: NonNullable<WatchCheck["run"]>) =>
    source.startsWith(APP) ? `${source}\0${name}` : source;
  const newest = new Map<string, number>();
  for (const { name, run } of checks) {
    if (run && run.suite > (newest.get(series(name, run)) ?? -Infinity)) {
      newest.set(series(name, run), run.suite);
    }
  }
  const kept = checks.filter(({ name, run }) => !run || run.suite === newest.get(series(name, run)));
  const reported = new Set(kept.map((c) => c.name));
  const expected = new Map<string, WatchCheck>();
  for (const { name, required, run } of checks) {
    if (run && required && !reported.has(name) && !expected.has(name)) {
      expected.set(name, { name, outcome: "pending", required, run });
    }
  }
  return [...kept, ...expected.values()];
}

export function nextCursor(contexts: unknown): string | null {
  const info = (contexts as { pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } } | null)?.pageInfo;
  return info?.hasNextPage === true && typeof info.endCursor === "string" ? info.endCursor : null;
}

// Diffing --------------------------------------------------------------------

export interface WatchState {
  head: string;
  title?: string;
  isDraft: boolean;
  failing: string[];
  passed: boolean;
  mergeable: MergeableState;
  passOwed?: boolean;
  seenUntil: number;
  seenAt?: string[];
  pushedAt: number | null;
  noChecksDone: boolean;
  /** Sticky flag: this PR has previously reported at least one check, so a later push with 0 checks alerts after NO_CHECKS_MS. */
  hadChecks?: boolean;
  commentWakes: number;
  ended: "MERGED" | "CLOSED" | null;
  readAt: number;
}

export interface Change {
  kind: ChangeKind;
  checks?: string[];
  required?: boolean;
  comments?: WatchComment[];
}

const failingNames = (watch: WatchFacts) => {
  const names = [...new Set(watch.checks.filter((c) => c.outcome === "failed").map((c) => c.name))].sort();
  return !names.length && (watch.more?.rollup === "FAILURE" || watch.more?.rollup === "ERROR")
    ? [CHECKS_PAST_100]
    : names;
};

const gate = (watch: WatchFacts) => {
  const names = new Set([...(watch.required ?? []), ...watch.checks.filter((c) => c.required).map((c) => c.name)]);
  if (names.size) {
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
  const done =
    watch.checks.length > 0 &&
    watch.checks.every((c) => c.outcome === "passed") &&
    (!watch.more || watch.more.rollup === "SUCCESS");
  const placeholders = done && !watch.more && watch.checks.every((c) => c.skipped);
  return {
    names: [...new Set(watch.checks.map((c) => c.name))].sort(),
    required: false,
    passed: done && !placeholders,
    placeholders,
  };
};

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

export function baselineState(watch: WatchFacts, now: number): WatchState {
  const unchecked = watch.checks.length === 0 && !watch.more;
  const gating = gate(watch);
  return {
    head: watch.head,
    ...(watch.title ? { title: watch.title } : {}),
    isDraft: watch.isDraft,
    readAt: now,
    failing: failingNames(watch),
    passed: gating.passed,
    mergeable: watch.mergeable,
    passOwed: gating.passed && watch.mergeable === "conflicting",
    ...seen(null, watch.comments),
    pushedAt: unchecked ? now : null,
    noChecksDone: !unchecked,
    hadChecks: !unchecked,
    commentWakes: 0,
    ended: watch.state === "OPEN" ? null : watch.state,
  };
}

export function diffWatch(
  prev: WatchState,
  watch: WatchFacts,
  context: { now: number; login: string | null; repoHasChecks: boolean },
): { state: WatchState; changes: Change[]; capped: boolean } {
  const { now } = context;
  if (watch.state !== "OPEN") {
    const changes: Change[] =
      prev.ended !== watch.state
        ? [{ kind: watch.state === "MERGED" ? "merged" : "closed" }]
        : [];
    return {
      state: {
        ...prev,
        ...(watch.title ? { title: watch.title } : {}),
        isDraft: watch.isDraft,
        readAt: now,
        ended: watch.state,
      },
      changes,
      capped: false,
    };
  }

  let changes: Change[] = [];
  if (prev.ended === "CLOSED") changes.push({ kind: "reopened" });

  if (prev.isDraft && !watch.isDraft) changes.push({ kind: "ready-for-review" });
  else if (!prev.isDraft && watch.isDraft) changes.push({ kind: "converted-to-draft" });

  const pushed = watch.head !== prev.head;
  const was = pushed ? [] : prev.failing;
  const failing = failingNames(watch);
  const fresh = failing.filter((name) => !was.includes(name));
  if (fresh.length) changes.push({ kind: "checks-failed", checks: fresh });

  const gating = gate(watch);
  const passed = gating.passed;
  const currentMergeable = watch.mergeable === "unknown" ? prev.mergeable : watch.mergeable;
  const conflicting = currentMergeable === "conflicting";
  const owed =
    passed &&
    (pushed || !prev.passed || !!prev.passOwed || (conflicting && prev.mergeable !== "conflicting"));
  if (owed && !conflicting) {
    changes.push({ kind: "checks-passed", checks: gating.names, required: gating.required });
  }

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

  if (watch.mergeable === "conflicting" && prev.mergeable !== "conflicting") {
    changes.push({ kind: "conflicting" });
  } else if (watch.mergeable === "mergeable" && prev.mergeable === "conflicting") {
    changes.push({ kind: "conflicts-resolved" });
  }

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
    } else {
      commentWakes++;
    }
  }

  return {
    state: {
      head: watch.head,
      ...(watch.title ? { title: watch.title } : prev.title ? { title: prev.title } : {}),
      isDraft: watch.isDraft,
      failing,
      passed,
      mergeable: currentMergeable,
      passOwed: owed && conflicting,
      ...cursor,
      pushedAt,
      noChecksDone,
      hadChecks: Boolean(prev.hadChecks) || watch.checks.length > 0 || !!watch.more,
      commentWakes,
      ended: null,
      readAt: now,
    },
    changes,
    capped,
  };
}

// Formatting -----------------------------------------------------------------

export function formatWakeMessage(
  pr: { url: string; repo: string; number: number; title?: string },
  changes: readonly Change[],
): string {
  const header = `PR update: ${pr.repo}#${pr.number}${pr.title ? ` — ${pr.title}` : ""} (${pr.url})`;
  const lines: string[] = [header];
  for (const change of changes) {
    switch (change.kind) {
      case "checks-failed":
        lines.push(`- Checks failed: ${(change.checks ?? []).join(", ")}`);
        break;
      case "checks-passed":
        lines.push(
          `- ${change.required ? "Required checks" : "Checks"} passed${change.checks?.length ? `: ${change.checks.join(", ")}` : ""}`,
        );
        break;
      case "new-comments":
        for (const comment of change.comments ?? []) {
          const kind = comment.review ? `review (${comment.review})` : "comment";
          const excerpt = comment.excerpt ? `: ${comment.excerpt}` : "";
          lines.push(`- New ${kind} by @${comment.author}${excerpt} (${comment.url})`);
        }
        break;
      case "conflicting":
        lines.push("- Merge conflicts detected");
        break;
      case "conflicts-resolved":
        lines.push("- Merge conflicts resolved");
        break;
      case "ready-for-review":
        lines.push("- Marked ready for review");
        break;
      case "converted-to-draft":
        lines.push("- Converted to draft");
        break;
      case "merged":
        lines.push("- PR merged (watch ended automatically)");
        break;
      case "closed":
        lines.push("- PR closed (watch ended automatically)");
        break;
      case "reopened":
        lines.push("- PR reopened");
        break;
      case "no-checks":
        lines.push("- No CI checks reported after push");
        break;
    }
  }
  return lines.join("\n");
}
