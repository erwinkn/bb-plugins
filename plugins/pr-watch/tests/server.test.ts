import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server";
import { GithubGraphQlError, type GraphQl } from "../server/github";
import { NO_CHECKS_MS } from "../server/watch-state";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
});

function prNode(overrides: Record<string, unknown> = {}) {
  return {
    id: "PR_NODE_1",
    number: 123,
    title: "Add universal PR watch",
    state: "OPEN",
    isDraft: false,
    headRefOid: "abc123",
    mergeable: "MERGEABLE",
    createdAt: "2026-12-01T10:00:00Z",
    baseRef: {
      branchProtectionRule: { requiredStatusCheckContexts: ["ci"] },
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
                    name: "ci",
                    status: "IN_PROGRESS",
                    conclusion: null,
                    isRequired: true,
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

async function setup(options: {
  prState?: () => Record<string, unknown>;
  threads?: Map<string, ReturnType<typeof makeThreadResponse>>;
} = {}) {
  let currentTime = 1_700_000_000_000;
  const threadsMap = options.threads ?? new Map<string, ReturnType<typeof makeThreadResponse>>();
  const send = vi.fn(async (_args: { threadId: string; mode?: string; input?: ReadonlyArray<{ type: string; text?: string }> }) => ({
    ok: true,
    delivery: "sent",
  }));
  let currentNode = options.prState ?? (() => prNode());
  const graph = vi.fn<GraphQl>(async (query, variables) => {
    if (query.includes("pullRequest(number:")) {
      return { repository: { pullRequest: { id: `PR_NODE_${String(variables.number)}` } } };
    }
    if (query.includes("p0: node(id:")) {
      const out: Record<string, unknown> = { viewer: { login: "erwin" } };
      for (const key of Object.keys(variables)) {
        if (key.startsWith("i")) out[`p${key.slice(1)}`] = currentNode();
      }
      return out;
    }
    throw new Error(`Unexpected GraphQL query: ${query} ${JSON.stringify(variables)}`);
  });

  const host = createFakePluginHost({
    pluginId: "pr-watch",
    sdk: {
      threads: {
        get: async ({ threadId }) =>
          threadsMap.get(threadId) ?? makeThreadResponse({ id: threadId, projectId: "proj_1" }),
        send,
      },
    },
  });
  hosts.push(host);
  await createPlugin({ graph, pollIntervalMs: 60_000, now: () => currentTime })(host.bb);

  return {
    ...host,
    graph,
    send,
    threadsMap,
    advanceTime: (ms: number) => {
      currentTime += ms;
    },
    setPrNode: (next: () => Record<string, unknown>) => {
      currentNode = next;
    },
  };
}

describe("pr-watch plugin", () => {
  it("enables pr_watch, pr_unwatch, and pr_watches for ALL threads (root and child)", async () => {
    const { harness } = await setup();
    for (const parentThreadId of [null, "thr_parent"]) {
      const ctx = makePluginAgentConfigurationContext({ thread: { parentThreadId } });
      const config = await harness.behavior.resolveAgentConfiguration(ctx);
      expect(config.tools.map((t) => t.name).sort()).toEqual(["pr_unwatch", "pr_watch", "pr_watches"]);
    }
  });

  it("supports tool watch/list/unwatch, GraphQL diffing, wakeup delivery, and auto-unwatch on merge", async () => {
    const h = await setup();

    // Thread watches via shorthand owner/repo#123
    const watchRes = JSON.parse(
      (await h.harness.behavior.callAgentTool("pr_watch", { pr: "Acme/Repo#123" }, { threadId: "thr_1", projectId: "proj_1" })) as string,
    );
    expect(watchRes.ok).toBe(true);
    expect(watchRes.watch.url).toBe("https://github.com/acme/repo/pull/123");

    // Force poll to ensure baseline is captured without sending a wake
    const poll1 = await h.harness.behavior.runCli(["poll", "--json"]);
    expect(poll1.exitCode).toBe(0);
    expect(h.send).not.toHaveBeenCalled();

    // A second thread also watches the same PR via full URL
    await h.harness.behavior.callAgentTool(
      "pr_watch",
      { pr: "https://github.com/acme/repo/pull/123/files" },
      { threadId: "thr_2", projectId: "proj_1" },
    );
    await h.harness.behavior.runCli(["poll", "--json"]);
    expect(h.send).not.toHaveBeenCalled();

    // Now CI passes and a review arrives
    h.setPrNode(() =>
      prNode({
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  state: "SUCCESS",
                  contexts: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        __typename: "CheckRun",
                        name: "ci",
                        status: "COMPLETED",
                        conclusion: "SUCCESS",
                        isRequired: true,
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
        reviews: {
          nodes: [
            {
              url: "https://github.com/acme/repo/pull/123#pullrequestreview-1",
              submittedAt: "2026-12-01T12:00:00Z",
              state: "APPROVED",
              body: "Ship it!",
              comments: { totalCount: 0, nodes: [] },
              author: { __typename: "User", login: "reviewer" },
            },
          ],
        },
      }),
    );

    const poll2 = await h.harness.behavior.runCli(["poll", "--json"]);
    expect(JSON.parse(poll2.stdout ?? "{}")).toMatchObject({ polledPrs: 1, wakesQueued: 2, wakesSent: 2 });
    expect(h.send).toHaveBeenCalledTimes(2);
    const sentThreads = h.send.mock.calls.map((call) => call[0]!.threadId).sort();
    expect(sentThreads).toEqual(["thr_1", "thr_2"]);
    const sentText = h.send.mock.calls[0]![0]!.input?.[0]?.text ?? "";
    expect(sentText).toContain("Required checks passed: ci");
    expect(sentText).toContain("New review (approved) by @reviewer: Ship it!");

    // PR merges -> wakes both threads and auto-mutes watches
    h.setPrNode(() => prNode({ state: "MERGED" }));
    const poll3 = await h.harness.behavior.runCli(["poll", "--json"]);
    expect(JSON.parse(poll3.stdout ?? "{}")).toMatchObject({ polledPrs: 1, wakesSent: 2 });
    expect(h.send).toHaveBeenCalledTimes(4);
    const mergeText = h.send.mock.calls[2]![0]!.input?.[0]?.text ?? "";
    expect(mergeText).toContain("PR merged (watch ended automatically)");

    // Active watch list is now empty
    const listAfterMerge = await h.harness.behavior.callRpc("list", {});
    expect((listAfterMerge as { watches: unknown[] }).watches).toEqual([]);
  });

  it("auto-cleans watches on thread.archived and thread.deleted events", async () => {
    const h = await setup();
    await h.harness.behavior.callRpc("watch", { pr: "acme/repo#10", threadId: "thr_a" });
    await h.harness.behavior.callRpc("watch", { pr: "acme/repo#10", threadId: "thr_b" });
    await h.harness.behavior.callRpc("watch", { pr: "acme/repo#10", threadId: "thr_c" });

    expect(((await h.harness.behavior.callRpc("list", {})) as { watches: unknown[] }).watches).toHaveLength(3);

    await h.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: "thr_a", archivedAt: Date.now() }),
    });
    expect(((await h.harness.behavior.callRpc("list", {})) as { watches: Array<{ watcherThreadId: string }> }).watches.map((w) => w.watcherThreadId).sort()).toEqual(["thr_b", "thr_c"]);

    await h.harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thr_b", deletedAt: Date.now() }),
    });
    expect(((await h.harness.behavior.callRpc("list", {})) as { watches: Array<{ watcherThreadId: string }> }).watches.map((w) => w.watcherThreadId)).toEqual(["thr_c"]);
  });

  it("supports CLI watch, list, unwatch and RPC unwatch", async () => {
    const h = await setup();
    const w = await h.harness.behavior.runCli(["watch", "acme/repo#55", "--thread", "thr_cli", "--json"]);
    expect(w.exitCode).toBe(0);
    expect(JSON.parse(w.stdout ?? "{}").url).toBe("https://github.com/acme/repo/pull/55");

    const listed = await h.harness.behavior.runCli(["list", "--thread", "thr_cli", "--json"]);
    expect(JSON.parse(listed.stdout ?? "[]")).toHaveLength(1);

    const unw = await h.harness.behavior.runCli(["unwatch", "acme/repo#55", "--thread", "thr_cli", "--json"]);
    expect(unw.exitCode).toBe(0);
    expect(JSON.parse(unw.stdout ?? "{}")).toEqual({ url: "https://github.com/acme/repo/pull/55", removed: true });

    const rpcUnw = await h.harness.behavior.callRpc("unwatch", { pr: "acme/repo#55", threadId: "thr_cli" });
    expect(rpcUnw).toEqual({ ok: false, url: "https://github.com/acme/repo/pull/55" });
  });

  it("returns structured error from pr_watch tool on invalid PR ref", async () => {
    const h = await setup();
    const result = await h.harness.behavior.callAgentTool(
      "pr_watch",
      { pr: "not-a-pr" },
      { threadId: "thr_1", projectId: "proj_1" },
    );
    expect(result).toMatchObject({ isError: true });
  });

  it("retries transient wake failures on the next poll and drops watches for archived threads", async () => {
    const h = await setup();
    await h.harness.behavior.callRpc("watch", { pr: "acme/repo#123", threadId: "thr_live" });
    await h.harness.behavior.callRpc("watch", { pr: "acme/repo#123", threadId: "thr_dead" });
    await h.harness.behavior.runCli(["poll", "--json"]);

    // Archive thr_dead without firing the event (simulating restart gap)
    h.threadsMap.set("thr_dead", makeThreadResponse({ id: "thr_dead", archivedAt: Date.now() }));
    // Make first send to thr_live fail transiently
    h.send.mockRejectedValueOnce(new Error("transient network error"));
    h.setPrNode(() => prNode({ mergeable: "CONFLICTING" }));

    const first = await h.harness.behavior.runCli(["poll", "--json"]);
    expect(JSON.parse(first.stdout ?? "{}")).toMatchObject({ wakesSent: 0, wakesFailed: 1 });
    // thr_dead was cleaned up during wake flush
    const remaining = ((await h.harness.behavior.callRpc("list", {})) as { watches: Array<{ watcherThreadId: string }> }).watches;
    expect(remaining.map((w) => w.watcherThreadId)).toEqual(["thr_live"]);

    // Next poll succeeds in delivering the queued wake to thr_live
    const second = await h.harness.behavior.runCli(["poll", "--json"]);
    expect(JSON.parse(second.stdout ?? "{}")).toMatchObject({ wakesSent: 1, wakesFailed: 0 });
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(h.send.mock.calls[1]![0]!.input?.[0]?.text).toContain("Merge conflicts detected");
  });

  it("serializes concurrent polls so no duplicate wakes are sent and supports pr_unwatch/pr_watches tools", async () => {
    const h = await setup();
    await h.harness.behavior.callAgentTool("pr_watch", { pr: "acme/repo#123" }, { threadId: "thr_1", projectId: "proj_1" });
    await h.harness.behavior.runCli(["poll", "--json"]);

    const listed = JSON.parse(
      (await h.harness.behavior.callAgentTool("pr_watches", {}, { threadId: "thr_1", projectId: "proj_1" })) as string,
    );
    expect(listed.watches).toHaveLength(1);

    h.setPrNode(() => prNode({ state: "CLOSED" }));
    // Fire three concurrent forced polls at once
    const [p1, p2, p3] = await Promise.all([
      h.harness.behavior.runCli(["poll", "--json"]),
      h.harness.behavior.runCli(["poll", "--json"]),
      h.harness.behavior.runCli(["poll", "--json"]),
    ]);
    expect(p1.exitCode).toBe(0);
    expect(p2.exitCode).toBe(0);
    expect(p3.exitCode).toBe(0);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send.mock.calls[0]![0]!.input?.[0]?.text).toContain("PR closed (watch ended automatically)");

    // Re-watch and unwatch via tool
    await h.harness.behavior.callAgentTool("pr_watch", { pr: "acme/repo#123" }, { threadId: "thr_1", projectId: "proj_1" });
    const unw = JSON.parse(
      (await h.harness.behavior.callAgentTool("pr_unwatch", { pr: "acme/repo#123" }, { threadId: "thr_1", projectId: "proj_1" })) as string,
    );
    expect(unw).toEqual({ ok: true, removed: true, url: "https://github.com/acme/repo/pull/123" });
  });

  it("isolates partial batch failures, paginates >100 checks, and guards unwatch+rewatch mid-poll", async () => {
    let releaseSecondBatch!: () => void;
    let holdNextBatch = false;
    let healthyNode = prNode({ id: "PR_2", number: 2, title: "Healthy PR" });

    const graph = vi.fn<GraphQl>(async (query, variables) => {
      if (query.includes("pullRequest(number:")) {
        const num = Number(variables.number);
        return { repository: { pullRequest: { id: `PR_${num}` } } };
      }
      if (query.includes("after: $after")) {
        return {
          node: {
            headRefOid: "abc123",
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "extra-check-101",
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
          },
        };
      }
      if (holdNextBatch) {
        holdNextBatch = false;
        await new Promise<void>((r) => {
          releaseSecondBatch = r;
        });
      }
      const result: Record<string, unknown> = { viewer: { login: "erwin" } };
      for (const [key, val] of Object.entries(variables)) {
        const idx = key.slice(1);
        result[`p${idx}`] = val === "PR_1" ? null : healthyNode;
      }
      return result;
    });

    const send = vi.fn(async (_args: { threadId: string; input?: ReadonlyArray<{ type: string; text?: string }> }) => ({
      ok: true,
      delivery: "sent",
    }));
    const host = createFakePluginHost({
      pluginId: "pr-watch",
      sdk: {
        threads: {
          get: async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: "proj_1" }),
          send,
        },
      },
    });
    hosts.push(host);
    await createPlugin({ graph, pollIntervalMs: 60_000 })(host.bb);

    await host.harness.behavior.callRpc("watch", { pr: "acme/repo#1", threadId: "thr_1" });
    await host.harness.behavior.callRpc("watch", { pr: "acme/repo#2", threadId: "thr_2" });
    await host.harness.behavior.runCli(["poll", "--json"]);
    expect(send).not.toHaveBeenCalled();

    // PR_1 returns null, while PR_2 has a second check page with a failing check -> PR_2 still wakes!
    healthyNode = prNode({
      id: "PR_2",
      number: 2,
      title: "Healthy PR",
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                state: "FAILURE",
                contexts: {
                  pageInfo: { hasNextPage: true, endCursor: "cursor_2" },
                  nodes: [
                    {
                      __typename: "CheckRun",
                      name: "ci",
                      status: "COMPLETED",
                      conclusion: "SUCCESS",
                      isRequired: true,
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    });
    await host.harness.behavior.runCli(["poll", "--json"]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]!.threadId).toBe("thr_2");
    expect(send.mock.calls[0]![0]!.input?.[0]?.text).toContain("Checks failed: extra-check-101");

    // Unwatch + re-watch mid-poll: stale poll must not wake the fresh watch
    healthyNode = prNode({ id: "PR_2", number: 2, title: "Healthy PR", mergeable: "CONFLICTING" });
    holdNextBatch = true;
    const inflight = host.harness.behavior.runCli(["poll", "--json"]);
    await vi.waitFor(() => expect(releaseSecondBatch).toBeDefined());
    await host.harness.behavior.callRpc("unwatch", { pr: "acme/repo#2", threadId: "thr_2" });
    await host.harness.behavior.callRpc("watch", { pr: "acme/repo#2", threadId: "thr_2" });
    releaseSecondBatch();
    await inflight;
    // Still only the 1 earlier wake; the stale diff was dropped by CAS on rowid/updated_at
    expect(send).toHaveBeenCalledTimes(1);

    // CLI supports --thread=<id> and rejects --thread --json
    const inlineFlag = await host.harness.behavior.runCli(["list", "--thread=thr_2", "--json"]);
    expect(inlineFlag.exitCode).toBe(0);
    const badFlag = await host.harness.behavior.runCli(["list", "--thread", "--json"]);
    expect(badFlag.exitCode).toBe(1);
  });

  it("wakes with no-checks after NO_CHECKS_MS when a repo that had checks gets a push with none, and aborts batch on global auth/rate-limit errors", async () => {
    const h = await setup();
    await h.harness.behavior.callRpc("watch", { pr: "acme/repo#123", threadId: "thr_1" });
    await h.harness.behavior.runCli(["poll", "--json"]);
    expect(h.send).not.toHaveBeenCalled();

    // New commit pushed with zero checks
    h.setPrNode(() => prNode({ headRefOid: "def456", commits: { nodes: [] } }));
    await h.harness.behavior.runCli(["poll", "--json"]);
    expect(h.send).not.toHaveBeenCalled();

    // Advance past NO_CHECKS_MS -> wakes once with no-checks
    h.advanceTime(NO_CHECKS_MS + 1_000);
    await h.harness.behavior.runCli(["poll", "--json"]);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send.mock.calls[0]![0]!.input?.[0]?.text).toContain("No CI checks reported after push");

    // On a global rate-limit error across a multi-PR batch, queryBatch does NOT fall back per-PR
    await h.harness.behavior.callRpc("watch", { pr: "acme/repo#124", threadId: "thr_2" });
    await h.harness.behavior.runCli(["poll", "--json"]);
    const callsBefore = h.graph.mock.calls.length;
    h.graph.mockRejectedValueOnce(new GithubGraphQlError("rate limited", "rate-limit"));
    await h.harness.behavior.runCli(["poll", "--json"]);
    // Only the single batch call ran — no 2x per-PR fallback calls
    expect(h.graph.mock.calls.length - callsBefore).toBe(1);
  });

  it("uses only public SDK imports", () => {
    const result = experimental_scanPublicSdkOnly(new URL("..", import.meta.url).pathname, {
      allow: [/^better-sqlite3$/, /^vitest(?:\/.*)?$/],
    });
    expect(result.violations).toEqual([]);
  });
});
