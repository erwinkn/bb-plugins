import { describe, expect, it } from "vitest";
import type { PageInput, OkPage } from "../src/model";
import type { PoolerQuota } from "../src/pooler";
import { bucketEnd, bucketStarts, dayStart } from "../src/calendar";
import { buildPage, downsample, modelName } from "../src/page";
import { OTHER_ID } from "../src/shared";
import { DAY, HOUR, T0, fakeDirectory, fakePooler, type Slice } from "./fixtures";

function input(overrides: Partial<PageInput> = {}): PageInput {
  return { from: T0, to: T0 + DAY, bucket: "hour", timeZone: "UTC", split: "type", measure: "cost", filter: {}, ...overrides };
}

const slices: Slice[] = [
  { at: T0 + HOUR, thread: "thr_coord", role: "coordinator", metrics: { requests: 10, inputEquivalent: 1_000, nativePromptTokens: 100, nativeCacheRead: 90 } },
  { at: T0 + HOUR, thread: "thr_w1", account: "acct-b", metrics: { requests: 5, inputEquivalent: 3_000, coldRewrites: 2 } },
  { at: T0 + 3 * HOUR, thread: "thr_other", model: "claude-sonnet-5-5", metrics: { requests: 1, inputEquivalent: 500 } },
  { at: T0 + 3 * HOUR, thread: null, role: null, model: "claude-haiku-5-5", metrics: { requests: 7, inputEquivalent: 200 } },
  { at: T0 + 5 * HOUR, provider: "codex", model: "gpt-6-luna", account: "acct-x", thread: "thr_w1", metrics: { requests: 4 } },
];

const directory = () =>
  fakeDirectory(
    {
      thr_coord: { title: "bb-plugins · coordinator", projectId: "proj_bb" },
      thr_w1: { title: "W219 Usage stats", projectId: "proj_bb" },
      thr_other: { title: "Side quest", projectId: "proj_side" },
    },
    { proj_bb: "bb-plugins", proj_side: "side" },
  );

async function ok(page: ReturnType<typeof buildPage>): Promise<OkPage> {
  const result = await page;
  if (result.status !== "ok") throw new Error(result.reason);
  return result;
}

describe("buildPage", () => {
  it("answers an unfiltered page with one Pooler call, named breakdowns and every filter's values", async () => {
    const pooler = fakePooler(slices);
    const page = await ok(buildPage(input(), { pooler, directory: directory(), now: () => T0 + DAY }));
    expect(pooler.calls).toHaveLength(1);
    expect(page.totals).toMatchObject({ requests: 27, inputEquivalent: 4_700, coldRewrites: 2 });
    expect(page.breakdowns.account.map((row) => [row.label, row.metrics.inputEquivalent])).toEqual([
      ["Erwin", 3_000],
      ["a@example.com", 1_700],
      ["Removed account acct-x", 0],
    ]);
    expect(page.breakdowns.model.map((row) => row.label)).toEqual(["Opus 5.5", "Sonnet 5.5", "Haiku 5.5", "GPT-6 Luna"]);
    expect(page.breakdowns.role.find((row) => row.id === "")?.label).toBe("Not linked");
    // Projects are sums of their threads; requests outside any thread have none.
    expect(page.breakdowns.project.map((row) => [row.label, row.metrics.requests])).toEqual([
      ["bb-plugins", 19],
      ["side", 1],
      ["Unattributed", 7],
    ]);
    expect(page.breakdowns.thread[0]).toMatchObject({ label: "W219 Usage stats", detail: "bb-plugins" });
    expect(page.breakdowns.threadCount).toBe(4);
    expect(page.options.project.map((option) => option.label)).toEqual(["bb-plugins", "side", "Unattributed"]);
    expect(page.series.buckets).toHaveLength(24);
    expect(page.series.buckets[1]?.metrics.requests).toBe(15);
  });

  it("turns a project filter into the threads in it, and keeps the options unfiltered", async () => {
    const pooler = fakePooler(slices);
    const page = await ok(buildPage(input({ filter: { project: "repo:proj_bb", provider: "claude" } }), { pooler, directory: directory(), now: () => T0 + DAY }));
    expect(pooler.calls).toHaveLength(2);
    expect(pooler.calls[1]?.filter).toEqual({ provider: ["claude"], thread: ["thr_coord", "thr_w1"] });
    expect(page.totals.requests).toBe(15);
    expect(page.options.provider.map((option) => option.id).sort()).toEqual(["claude", "codex"]);

    // "" is the requests outside any thread, and threads without a project.
    const unattributed = await ok(buildPage(input({ filter: { project: "" } }), { pooler, directory: directory(), now: () => T0 + DAY }));
    expect(unattributed.totals.requests).toBe(7);
  });

  it("rolls up cross-repo Drive Projects in By project, respecting threadProjects overrides and repo fallback", async () => {
    const crossRepoSlices: Slice[] = [
      { at: T0 + HOUR, thread: "thr_market", metrics: { requests: 10, inputEquivalent: 2_000 } },
      { at: T0 + HOUR, thread: "thr_infra", metrics: { requests: 4, inputEquivalent: 1_000 } },
      { at: T0 + HOUR, thread: "thr_coffre", metrics: { requests: 3, inputEquivalent: 500 } },
      // Lives in an unassigned repo, but overridden into Equisafe via threadProjects.
      { at: T0 + HOUR, thread: "thr_override", metrics: { requests: 2, inputEquivalent: 400 } },
      // Lives in an unassigned repo with no override: falls back to its BB repo name.
      { at: T0 + HOUR, thread: "thr_side", metrics: { requests: 5, inputEquivalent: 300 } },
      // Unlinked request: Unattributed.
      { at: T0 + HOUR, thread: null, metrics: { requests: 1, inputEquivalent: 100 } },
    ];
    const crossRepoDir = fakeDirectory(
      {
        thr_market: { title: "Market fix", projectId: "proj_market" },
        thr_infra: { title: "Infra deploy", projectId: "proj_infra" },
        thr_coffre: { title: "Coffre sync", projectId: "proj_coffre" },
        thr_override: { title: "Moved thread", projectId: "proj_side" },
        thr_side: { title: "Side task", projectId: "proj_side" },
      },
      {
        proj_market: "equisafe-market",
        proj_infra: "infra",
        proj_coffre: "coffre",
        proj_side: "side",
      },
      {
        projects: [{ id: "equisafe", name: "Equisafe", repoIds: ["proj_market", "proj_infra", "proj_coffre"] }],
        threadProjects: { thr_override: "equisafe" },
      },
    );
    const pooler = fakePooler(crossRepoSlices);
    const page = await ok(buildPage(input(), { pooler, directory: crossRepoDir, now: () => T0 + DAY }));
    expect(page.breakdowns.project.map((row) => [row.id, row.label, row.metrics.requests])).toEqual([
      ["drive:equisafe", "Equisafe", 19],
      ["repo:proj_side", "side", 5],
      ["", "Unattributed", 1],
    ]);
    expect(page.options.project.map((option) => [option.id, option.label])).toEqual([
      ["drive:equisafe", "Equisafe"],
      ["repo:proj_side", "side"],
      ["", "Unattributed"],
    ]);
    expect(page.breakdowns.thread.find((row) => row.id === "thr_market")).toMatchObject({
      label: "Market fix",
      detail: "Equisafe · equisafe-market",
    });
    expect(page.breakdowns.thread.find((row) => row.id === "thr_side")).toMatchObject({
      label: "Side task",
      detail: "side",
    });

    // Filtering by the cross-repo Project includes its repos and overridden threads.
    const filteredEquisafe = await ok(
      buildPage(input({ filter: { project: "drive:equisafe" } }), { pooler, directory: crossRepoDir, now: () => T0 + DAY }),
    );
    expect(filteredEquisafe.totals.requests).toBe(19);
    // Filtering by the unassigned repo excludes the thread overridden into Equisafe.
    const filteredSide = await ok(
      buildPage(input({ filter: { project: "repo:proj_side" } }), { pooler, directory: crossRepoDir, now: () => T0 + DAY }),
    );
    expect(filteredSide.totals.requests).toBe(5);
  });

  it("namespaces Drive Project IDs separately from unassigned BB repo IDs when they share the same raw id", async () => {
    const collisionSlices: Slice[] = [
      { at: T0 + HOUR, thread: "thr_in_drive", metrics: { requests: 6, inputEquivalent: 1_000 } },
      { at: T0 + HOUR, thread: "thr_in_repo", metrics: { requests: 4, inputEquivalent: 500 } },
    ];
    const collisionDir = fakeDirectory(
      {
        thr_in_drive: { title: "Drive thread", projectId: "proj_member" },
        thr_in_repo: { title: "Repo thread", projectId: "shared_id" },
      },
      {
        proj_member: "member-repo",
        shared_id: "BB Shared Repo",
      },
      {
        // Same raw id ("shared_id") as the unassigned BB repo above.
        projects: [{ id: "shared_id", name: "Drive Shared Project", repoIds: ["proj_member"] }],
        threadProjects: {},
      },
    );
    const pooler = fakePooler(collisionSlices);
    const page = await ok(buildPage(input(), { pooler, directory: collisionDir, now: () => T0 + DAY }));
    expect(page.breakdowns.project.map((row) => [row.id, row.label, row.metrics.requests])).toEqual([
      ["drive:shared_id", "Drive Shared Project", 6],
      ["repo:shared_id", "BB Shared Repo", 4],
    ]);
    expect(page.options.project.map((option) => [option.id, option.label])).toEqual([
      ["repo:shared_id", "BB Shared Repo"],
      ["drive:shared_id", "Drive Shared Project"],
    ]);
    expect(page.breakdowns.thread.find((row) => row.id === "thr_in_drive")?.detail).toBe("Drive Shared Project · member-repo");
    expect(page.breakdowns.thread.find((row) => row.id === "thr_in_repo")?.detail).toBe("BB Shared Repo");

    const onlyDrive = await ok(
      buildPage(input({ filter: { project: "drive:shared_id" } }), { pooler, directory: collisionDir, now: () => T0 + DAY }),
    );
    expect(onlyDrive.totals.requests).toBe(6);
    const onlyRepo = await ok(
      buildPage(input({ filter: { project: "repo:shared_id" } }), { pooler, directory: collisionDir, now: () => T0 + DAY }),
    );
    expect(onlyRepo.totals.requests).toBe(4);
  });

  it("handles threadProjects edge cases: cross-project move, deleted project fallback, and null repo thread", async () => {
    const edgeSlices: Slice[] = [
      // Repo belongs to Alpha, overridden into Beta.
      { at: T0 + HOUR, thread: "thr_moved", metrics: { requests: 5, inputEquivalent: 1_000 } },
      // Repo belongs to Alpha, no override.
      { at: T0 + HOUR, thread: "thr_alpha", metrics: { requests: 3, inputEquivalent: 800 } },
      // Repo belongs to Alpha, override points to deleted/unknown Drive Project -> falls back to Alpha.
      { at: T0 + HOUR, thread: "thr_stale_drive", metrics: { requests: 2, inputEquivalent: 600 } },
      // Unassigned repo, override points to deleted/unknown Drive Project -> falls back to BB repo.
      { at: T0 + HOUR, thread: "thr_stale_repo", metrics: { requests: 4, inputEquivalent: 400 } },
      // Deleted thread (projectId: null) overridden into Beta -> attributed to Beta.
      { at: T0 + HOUR, thread: "thr_deleted_override", metrics: { requests: 7, inputEquivalent: 200 } },
    ];
    const edgeDir = fakeDirectory(
      {
        thr_moved: { title: "Moved to Beta", projectId: "proj_a" },
        thr_alpha: { title: "Stays in Alpha", projectId: "proj_a" },
        thr_stale_drive: { title: "Stale override in Alpha repo", projectId: "proj_a" },
        thr_stale_repo: { title: "Stale override in unassigned repo", projectId: "proj_solo" },
        thr_deleted_override: { title: "Deleted thread", projectId: null, deleted: true },
      },
      {
        proj_a: "alpha-repo",
        proj_solo: "solo-repo",
      },
      {
        projects: [
          { id: "alpha", name: "Alpha", repoIds: ["proj_a"] },
          { id: "beta", name: "Beta", repoIds: [] },
        ],
        threadProjects: {
          thr_moved: "beta",
          thr_stale_drive: "deleted_project",
          thr_stale_repo: "deleted_project",
          thr_deleted_override: "beta",
        },
      },
    );
    const pooler = fakePooler(edgeSlices);
    const page = await ok(buildPage(input(), { pooler, directory: edgeDir, now: () => T0 + DAY }));
    expect(page.breakdowns.project.map((row) => [row.id, row.label, row.metrics.requests])).toEqual([
      ["drive:alpha", "Alpha", 5],
      ["drive:beta", "Beta", 12],
      ["repo:proj_solo", "solo-repo", 4],
    ]);
    expect(page.breakdowns.thread.find((row) => row.id === "thr_moved")?.detail).toBe("Beta · alpha-repo");
    expect(page.breakdowns.thread.find((row) => row.id === "thr_stale_drive")?.detail).toBe("Alpha · alpha-repo");
    expect(page.breakdowns.thread.find((row) => row.id === "thr_stale_repo")?.detail).toBe("solo-repo");
    expect(page.breakdowns.thread.find((row) => row.id === "thr_deleted_override")?.detail).toBe("Beta");

    const alphaOnly = await ok(
      buildPage(input({ filter: { project: "drive:alpha" } }), { pooler, directory: edgeDir, now: () => T0 + DAY }),
    );
    expect(alphaOnly.totals.requests).toBe(5);
    const betaOnly = await ok(
      buildPage(input({ filter: { project: "drive:beta" } }), { pooler, directory: edgeDir, now: () => T0 + DAY }),
    );
    expect(betaOnly.totals.requests).toBe(12);
  });

  it("splits the series by a dimension's top values and folds the rest into Other", async () => {
    const many: Slice[] = Array.from({ length: 8 }, (_, index) => ({
      at: T0 + index * HOUR,
      model: `model-${index}`,
      metrics: { requests: 1, inputEquivalent: 100 * (index + 1) },
    }));
    const page = await ok(buildPage(input({ split: "model" }), { pooler: fakePooler(many), directory: directory(), now: () => T0 + DAY }));
    expect(page.series.keys.map((key) => key.id)).toEqual(["model-7", "model-6", "model-5", "model-4", "model-3", OTHER_ID]);
    // Other holds models 0–2: 100 + 200 + 300.
    expect(page.series.amounts[5]?.reduce((sum, value) => sum + value, 0)).toBe(600);
    expect(page.series.requests[0]?.[7]).toBe(1);
  });

  it("ranks breakdowns and series by the measure: raw tokens rank a cache-heavy model above a pricier one", async () => {
    const usage: Slice[] = [
      // 1M tokens, mostly cache reads: 194K input-equivalents.
      { at: T0 + HOUR, model: "claude-sonnet-5-5", metrics: { requests: 1, input: 50_000, cacheRead: 940_000, output: 10_000, inputEquivalent: 194_000 } },
      // 100K tokens, mostly output: 420K input-equivalents.
      { at: T0 + HOUR, model: "claude-opus-5-5", metrics: { requests: 1, input: 20_000, cacheWrite5m: 0, output: 80_000, inputEquivalent: 420_000 } },
    ];
    const ranked = async (measure: PageInput["measure"]) => {
      const page = await ok(buildPage(input({ measure, split: "model" }), { pooler: fakePooler(usage), directory: directory(), now: () => T0 + DAY }));
      return {
        models: page.breakdowns.model.map((row) => row.label),
        series: page.series.keys.map((key, index) => [key.label, page.series.amounts[index]?.reduce((sum, value) => sum + value, 0)]),
      };
    };
    expect(await ranked("tokens")).toEqual({
      models: ["Sonnet 5.5", "Opus 5.5"],
      series: [["Sonnet 5.5", 1_000_000], ["Opus 5.5", 100_000]],
    });
    expect(await ranked("cost")).toEqual({
      models: ["Opus 5.5", "Sonnet 5.5"],
      series: [["Opus 5.5", 420_000], ["Sonnet 5.5", 194_000]],
    });
  });

  it("reports quota per account: resets when a window rolled over, ignoring jitter, removed accounts last", async () => {
    const quota: PoolerQuota = {
      accounts: [
        {
          accountId: "acct-gone",
          points: [{ at: T0, windows: { "5h": { utilization: 0.5, resetAt: T0 + HOUR } } }],
        },
        // Removed before the range: nothing to draw.
        { accountId: "acct-older", points: [{ at: T0 - HOUR, windows: { "5h": { utilization: 0.5, resetAt: null } } }] },
        {
          accountId: "acct-a",
          points: [
            { at: T0 - HOUR, windows: { "7d": { utilization: 0.9, resetAt: T0 + 2 * HOUR }, secondary: { utilization: 0, resetAt: T0 } } },
            // The same window read again, its reset a few seconds off.
            { at: T0 + HOUR, windows: { "7d": { utilization: 0.95, resetAt: T0 + 2 * HOUR + 4_000 } } },
            { at: T0 + 3 * HOUR, windows: { "7d": { utilization: 0.1, resetAt: T0 + 7 * HOUR } } },
          ],
        },
      ],
    };
    const page = await ok(buildPage(input(), { pooler: fakePooler(slices, { quota }), directory: directory(), now: () => T0 + DAY }));
    expect(page.quota.map((account) => [account.label, account.status, account.active])).toEqual([
      ["a@example.com", "ready", true],
      ["Removed account acct-gon", null, false],
    ]);
    expect(page.quota[0]?.windows).toEqual([
      {
        name: "7d",
        // The state at the range start is drawn from the start.
        points: [[T0, 0.9], [T0 + HOUR, 0.95], [T0 + 3 * HOUR, 0.1]],
        resets: [T0 + 2 * HOUR + 4_000],
      },
    ]);
  });

  it("draws no 5h series for a Claude account and keeps Codex's", async () => {
    const windows = { "5h": { utilization: 0.5, resetAt: T0 + HOUR }, "7d": { utilization: 0.2, resetAt: T0 + DAY } };
    const quota: PoolerQuota = {
      accounts: ["acct-a", "acct-c"].map((accountId) => ({ accountId, points: [{ at: T0, windows }] })),
    };
    const status = {
      accounts: [
        { id: "acct-a", provider: "claude" as const, label: "Erwin", email: "a@example.com", status: "ready" as const, active: true },
        { id: "acct-c", provider: "codex" as const, label: "Codex", email: null, status: "ready" as const, active: false },
      ],
    };
    const page = await ok(buildPage(input(), { pooler: fakePooler(slices, { quota, status }), directory: directory(), now: () => T0 + DAY }));
    expect(page.quota.map((account) => [account.accountId, account.windows.map((window) => window.name)])).toEqual([
      ["acct-a", ["7d"]],
      ["acct-c", ["5h", "7d"]],
    ]);
  });

  it("lays the series on the browser's calendar and asks the Pooler for the same buckets", async () => {
    // Berlin, March 28 to 29 2026: the second day has 23 hours.
    const from = Date.UTC(2026, 2, 27, 23);
    const to = Date.UTC(2026, 2, 29, 22);
    const pooler = fakePooler([
      { at: Date.UTC(2026, 2, 28, 22), metrics: { requests: 1 } },
      { at: Date.UTC(2026, 2, 28, 23), metrics: { requests: 2 } },
    ]);
    const page = await ok(buildPage(input({ from, to, bucket: "day", timeZone: "Europe/Berlin" }), { pooler, directory: directory(), now: () => to }));
    expect(page.series.buckets.map((bucket) => [bucket.at, bucket.metrics.requests])).toEqual([
      [from, 1],
      [Date.UTC(2026, 2, 28, 23), 2],
    ]);
    expect(pooler.calls[0]?.bucket).toEqual({ starts: page.series.buckets.map((bucket) => bucket.at) });
    // The last day ends 23 hours after it starts, where the chart ends too.
    expect(page.series.end).toBe(Date.UTC(2026, 2, 29, 22));
    // October 25 lasts 25 hours.
    expect(bucketEnd(Date.UTC(2026, 9, 24, 22), "day", "Europe/Berlin")).toBe(Date.UTC(2026, 9, 25, 23));
  });

  it("keeps the usage of a half-hour zone's first hour in the first bucket", async () => {
    // Kolkata's day starts at 18:30 UTC; the Pooler's hour from 18:00 counts whole, in that day.
    const from = Date.UTC(2026, 9, 6, 18, 30);
    const pooler = fakePooler([{ at: Date.UTC(2026, 9, 6, 18), metrics: { requests: 1 } }]);
    const page = await ok(buildPage(input({ from, to: from + DAY, bucket: "day", timeZone: "Asia/Kolkata" }), { pooler, directory: directory(), now: () => from + DAY }));
    expect(page.totals.requests).toBe(1);
    expect(page.series.buckets.map((bucket) => [bucket.at, bucket.metrics.requests])).toEqual([[from, 1]]);
  });

  it("scopes quota cards to the account and provider filters", async () => {
    const window = { "7d": { utilization: 0.5, resetAt: T0 + HOUR } };
    const quota: PoolerQuota = {
      accounts: ["acct-a", "acct-b"].map((accountId) => ({ accountId, points: [{ at: T0, windows: window }] })),
    };
    const build = async (filter: PageInput["filter"]) =>
      (await ok(buildPage(input({ filter }), { pooler: fakePooler(slices, { quota }), directory: directory(), now: () => T0 + DAY }))).quota.map(
        (account) => account.accountId,
      );
    expect(await build({})).toEqual(["acct-a", "acct-b"]);
    expect(await build({ account: "acct-b" })).toEqual(["acct-b"]);
    expect(await build({ provider: "codex" })).toEqual([]);
    // Quota is account-wide: a model filter leaves every card.
    expect(await build({ model: "claude-opus-5-5" })).toEqual(["acct-a", "acct-b"]);
  });

  it("asks for the quota history, the status and the stats together", async () => {
    const pooler = fakePooler(slices);
    const asked: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = <A extends unknown[], R>(name: string, read: (...args: A) => Promise<R>) =>
      async (...args: A) => {
        asked.push(name);
        await gate;
        return read(...args);
      };
    const page = buildPage(input(), {
      pooler: { stats: slow("stats", pooler.stats), quota: slow("quota", pooler.quota), status: slow("status", pooler.status) },
      directory: directory(),
      now: () => T0 + DAY,
    });
    await Promise.resolve();
    expect(asked.sort()).toEqual(["quota", "stats", "status"]);
    release();
    expect((await ok(page)).totals.requests).toBe(27);
  });

  it("says why when the Account Pooler does not answer", async () => {
    const pooler = fakePooler([], { status: new Error('Plugin "account-pool-local" is not installed.') });
    // Without waiting for the stats, which may take until their timeout.
    const stats = () => new Promise<never>(() => {});
    const page = await buildPage(input(), { pooler: { ...pooler, stats }, directory: directory(), now: () => T0 });
    expect(page).toEqual({ status: "unavailable", reason: expect.stringContaining("not installed") });
  });
});

describe("helpers", () => {
  it("names models", () => {
    expect(modelName("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelName("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(modelName("claude-fable-5-1")).toBe("Fable 5.1");
    expect(modelName("claude-opus-5")).toBe("Opus 5");
    expect(modelName("gpt-6.1-sol")).toBe("GPT-6.1 Sol");
    expect(modelName("gpt-6-luna")).toBe("GPT-6 Luna");
    expect(modelName("o3-mini")).toBe("o3-mini");
  });

  it("starts days at local midnight by the calendar, across DST changes", () => {
    const berlin = (from: number, to: number, bucket: "hour" | "day" = "day") =>
      bucketStarts({ from, to, bucket, timeZone: "Europe/Berlin" });
    // March 29 2026 has 23 hours; a custom range from March 28 to 30 ends at March 31 00:00 +02:00.
    expect(berlin(Date.UTC(2026, 2, 27, 23), Date.UTC(2026, 2, 30, 22))).toEqual([
      Date.UTC(2026, 2, 27, 23),
      Date.UTC(2026, 2, 28, 23),
      Date.UTC(2026, 2, 29, 22),
    ]);
    // October 25 has 25 hours, and 02:00 twice.
    expect(berlin(Date.UTC(2026, 9, 24, 22), Date.UTC(2026, 9, 26, 23))).toEqual([Date.UTC(2026, 9, 24, 22), Date.UTC(2026, 9, 25, 23)]);
    expect(berlin(Date.UTC(2026, 9, 24, 23), Date.UTC(2026, 9, 25, 3), "hour")).toHaveLength(4);
    // Santiago skips midnight on September 6: that day starts at 01:00.
    expect(bucketStarts({ from: Date.UTC(2026, 8, 5, 12), to: Date.UTC(2026, 8, 7), bucket: "day", timeZone: "America/Santiago" })).toEqual([
      Date.UTC(2026, 8, 5, 4),
      Date.UTC(2026, 8, 6, 4),
    ]);
    // Havana falls back from 01:00 to 00:00 on November 1: that day starts at the first midnight.
    expect(bucketStarts({ from: Date.UTC(2026, 9, 31, 12), to: Date.UTC(2026, 10, 2, 12), bucket: "day", timeZone: "America/Havana" })).toEqual([
      Date.UTC(2026, 9, 31, 4),
      Date.UTC(2026, 10, 1, 4),
      Date.UTC(2026, 10, 2, 5),
    ]);
    expect(dayStart(Date.UTC(2026, 10, 1, 4, 30), "America/Havana")).toBe(Date.UTC(2026, 10, 1, 4));
    expect(dayStart(Date.UTC(2026, 10, 1, 5, 30), "America/Havana")).toBe(Date.UTC(2026, 10, 1, 4));
    // Kolkata's hours start at half past the UTC hour.
    expect(bucketStarts({ from: Date.UTC(2026, 9, 6, 18, 40), to: Date.UTC(2026, 9, 6, 20), bucket: "hour", timeZone: "Asia/Kolkata" })).toEqual([
      Date.UTC(2026, 9, 6, 18, 30),
      Date.UTC(2026, 9, 6, 19, 30),
    ]);
  });

  it("downsamples to the highest value per slot", () => {
    const points = Array.from({ length: 1_000 }, (_, index) => [index, index === 500 ? 1 : 0.2] as [number, number]);
    const result = downsample(points, 0, 1_000);
    expect(result.length).toBeLessThanOrEqual(300);
    expect(result).toContainEqual([500, 1]);
    expect(result.filter(([, value]) => value === 1)).toHaveLength(1);
  });
});
