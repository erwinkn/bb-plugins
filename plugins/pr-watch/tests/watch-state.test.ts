import { describe, expect, it } from "vitest";
import {
  COMMENT_WAKE_CAP,
  NO_CHECKS_MS,
  baselineState,
  diffWatch,
  formatWakeMessage,
  parseWatch,
  type WatchFacts,
} from "../server/watch-state";

function makeNode(overrides: Record<string, unknown> = {}) {
  return {
    id: "PR_1",
    number: 12,
    title: "Fix flaky build",
    state: "OPEN",
    isDraft: false,
    headRefOid: "sha1",
    mergeable: "MERGEABLE",
    createdAt: "2026-12-01T10:00:00Z",
    baseRef: {
      branchProtectionRule: { requiredStatusCheckContexts: [] },
      rules: { pageInfo: { hasNextPage: false }, nodes: [] },
    },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              state: "PENDING",
              contexts: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    __typename: "CheckRun",
                    name: "test",
                    status: "IN_PROGRESS",
                    conclusion: null,
                    isRequired: true,
                    checkSuite: { databaseId: 100, workflowRun: { event: "pull_request", workflow: { databaseId: 1 } } },
                  },
                ],
              },
            },
          },
        },
      ],
    },
    comments: { nodes: [] },
    reviews: { nodes: [] },
    ...overrides,
  };
}

describe("watch-state parsing and diffing", () => {
  it("detects CI pass, CI failure, and ignores skipped-only placeholders", () => {
    const initial = parseWatch(makeNode())!;
    expect(initial.state).toBe("OPEN");
    expect(initial.checks).toHaveLength(1);
    const base = baselineState(initial, 1_000);
    expect(base.passed).toBe(false);

    // Check fails
    const failedFacts = parseWatch(
      makeNode({
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  state: "FAILURE",
                  contexts: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        __typename: "CheckRun",
                        name: "test",
                        status: "COMPLETED",
                        conclusion: "FAILURE",
                        isRequired: true,
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
      }),
    )!;
    const afterFail = diffWatch(base, failedFacts, { now: 2_000, login: "me", repoHasChecks: true });
    expect(afterFail.changes).toEqual([{ kind: "checks-failed", checks: ["test"] }]);

    // Same failure does not repeat
    const repeatFail = diffWatch(afterFail.state, failedFacts, { now: 3_000, login: "me", repoHasChecks: true });
    expect(repeatFail.changes).toEqual([]);

    // Check passes
    const passedFacts: WatchFacts = {
      ...failedFacts,
      checks: [{ name: "test", outcome: "passed", required: true }],
    };
    const afterPass = diffWatch(afterFail.state, passedFacts, { now: 4_000, login: "me", repoHasChecks: true });
    expect(afterPass.changes).toEqual([{ kind: "checks-passed", checks: ["test"], required: true }]);

    // Skipped-only non-required checks do not emit checks-passed
    const skippedOnly: WatchFacts = {
      ...initial,
      head: "sha2",
      required: [],
      checks: [{ name: "optional-job", outcome: "passed", required: false, skipped: true }],
    };
    const afterSkip = diffWatch(base, skippedOnly, { now: 5_000, login: "me", repoHasChecks: true });
    expect(afterSkip.changes).toEqual([]);
  });

  it("detects draft <-> ready, conflicts <-> resolved, merged, closed, and reopened", () => {
    const draftNode = makeNode({ isDraft: true, mergeable: "MERGEABLE" });
    const base = baselineState(parseWatch(draftNode)!, 1_000);
    expect(base.isDraft).toBe(true);

    // Draft -> ready + conflict
    const readyConflict = parseWatch(makeNode({ isDraft: false, mergeable: "CONFLICTING" }))!;
    const r1 = diffWatch(base, readyConflict, { now: 2_000, login: "me", repoHasChecks: false });
    expect(r1.changes.map((c) => c.kind)).toEqual(["ready-for-review", "conflicting"]);

    // Back to draft + conflicts resolved
    const draftResolved = parseWatch(makeNode({ isDraft: true, mergeable: "MERGEABLE" }))!;
    const r2 = diffWatch(r1.state, draftResolved, { now: 3_000, login: "me", repoHasChecks: false });
    expect(r2.changes.map((c) => c.kind)).toEqual(["converted-to-draft", "conflicts-resolved"]);

    // Closed (still a draft)
    const closed = parseWatch(makeNode({ state: "CLOSED", isDraft: true }))!;
    const r3 = diffWatch(r2.state, closed, { now: 4_000, login: "me", repoHasChecks: false });
    expect(r3.changes).toEqual([{ kind: "closed" }]);
    expect(r3.state.ended).toBe("CLOSED");

    // Reopened
    const reopened = parseWatch(makeNode({ state: "OPEN", isDraft: true }))!;
    const r4 = diffWatch(r3.state, reopened, { now: 5_000, login: "me", repoHasChecks: false });
    expect(r4.changes).toEqual([{ kind: "reopened" }]);
    expect(r4.state.ended).toBeNull();

    // Merged
    const merged = parseWatch(makeNode({ state: "MERGED" }))!;
    const r5 = diffWatch(r4.state, merged, { now: 6_000, login: "me", repoHasChecks: false });
    expect(r5.changes).toEqual([{ kind: "merged" }]);
    expect(r5.state.ended).toBe("MERGED");
  });

  it("detects new issue comments and reviews (including inline review excerpts) while filtering viewer's own comments", () => {
    const base = baselineState(parseWatch(makeNode())!, 1_000);
    const withFeedback = parseWatch(
      makeNode({
        comments: {
          nodes: [
            {
              url: "https://github.com/acme/app/pull/12#issuecomment-1",
              createdAt: "2026-12-01T11:00:00Z",
              body: "Self comment should be ignored",
              author: { __typename: "User", login: "me" },
            },
            {
              url: "https://github.com/acme/app/pull/12#issuecomment-2",
              createdAt: "2026-12-01T11:01:00Z",
              body: "Please rebase on main",
              author: { __typename: "User", login: "alice" },
            },
          ],
        },
        reviews: {
          nodes: [
            {
              url: "https://github.com/acme/app/pull/12#pullrequestreview-9",
              submittedAt: "2026-12-01T11:02:00Z",
              state: "CHANGES_REQUESTED",
              body: "",
              comments: {
                totalCount: 2,
                nodes: [{ body: "Null check missing on line 42" }],
              },
              author: { __typename: "User", login: "bob" },
            },
          ],
        },
      }),
    )!;
    const res = diffWatch(base, withFeedback, { now: 2_000, login: "me", repoHasChecks: false });
    expect(res.changes).toHaveLength(1);
    expect(res.changes[0]!.kind).toBe("new-comments");
    expect(res.changes[0]!.comments).toEqual([
      {
        url: "https://github.com/acme/app/pull/12#issuecomment-2",
        at: Date.parse("2026-12-01T11:01:00Z"),
        author: "alice",
        bot: false,
        review: null,
        excerpt: "Please rebase on main",
      },
      {
        url: "https://github.com/acme/app/pull/12#pullrequestreview-9",
        at: Date.parse("2026-12-01T11:02:00Z"),
        author: "bob",
        bot: false,
        review: "changes_requested",
        excerpt: "(2 inline comments) Null check missing on line 42",
      },
    ]);

    const message = formatWakeMessage(
      { url: "https://github.com/acme/app/pull/12", repo: "acme/app", number: 12, title: "Fix flaky build" },
      res.changes,
    );
    expect(message).toContain("PR update: acme/app#12 — Fix flaky build");
    expect(message).toContain("@alice: Please rebase on main");
    expect(message).toContain("review (changes_requested) by @bob");
  });

  it("caps consecutive comment-only wakes and alerts on no-checks after timeout", () => {
    let state = baselineState(parseWatch(makeNode({ commits: { nodes: [] } }))!, 1_000);
    for (let i = 1; i <= COMMENT_WAKE_CAP + 1; i += 1) {
      const facts = parseWatch(
        makeNode({
          commits: { nodes: [] },
          comments: {
            nodes: [
              {
                url: `https://github.com/acme/app/pull/12#c-${i}`,
                createdAt: new Date(10_000 + i * 1_000).toISOString(),
                body: `ping ${i}`,
                author: { __typename: "User", login: "bot" },
              },
            ],
          },
        }),
      )!;
      const res = diffWatch(state, facts, { now: 10_000 + i * 1_000, login: "me", repoHasChecks: false });
      state = res.state;
      if (i <= COMMENT_WAKE_CAP) expect(res.changes).toHaveLength(1);
      else {
        expect(res.capped).toBe(true);
        expect(res.changes).toEqual([]);
      }
    }

    const noChecks = diffWatch(state, parseWatch(makeNode({ commits: { nodes: [] } }))!, {
      now: 1_000 + NO_CHECKS_MS + 1,
      login: "me",
      repoHasChecks: true,
    });
    expect(noChecks.changes).toEqual([{ kind: "no-checks" }]);
  });
});
