import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { bbDirectory } from "../src/directory";

interface CallRpcArgs {
  pluginId: string;
  method: string;
  input: unknown;
  outputSchema: z.ZodType<unknown>;
  signal?: AbortSignal;
}

function fakeBb(
  callRpc: (args: CallRpcArgs) => Promise<unknown> = async () => ({
    version: 1,
    projects: [],
    threadProjects: {},
    threadAppearance: {},
  }),
  flaky = { fail: false },
) {
  const gets: string[] = [];
  const bb = {
    sdk: {
      threads: {
        async get({ threadId }: { threadId: string }) {
          gets.push(threadId);
          if (threadId === "thr_gone") throw Object.assign(new Error("Thread not found"), { status: 404 });
          if (threadId === "thr_flaky" && flaky.fail) throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
          return { title: threadId === "thr_untitled" ? null : `Title of ${threadId}`, titleFallback: "Fallback", projectId: "proj_1", deletedAt: null };
        },
      },
      projects: { list: async () => [{ id: "proj_1", name: "bb-plugins" }] },
      plugins: {
        callRpc: async (args: CallRpcArgs) => args.outputSchema.parse(await callRpc(args)),
      },
    },
  };
  return { bb: bb as unknown as Parameters<typeof bbDirectory>[0], gets };
}

describe("bbDirectory", () => {
  it("names threads once per ten minutes, a missing one as deleted", async () => {
    let now = 0;
    const { bb, gets } = fakeBb();
    const directory = bbDirectory(bb, () => now);
    const first = await directory.threads(["thr_a", "thr_untitled", "thr_gone", "thr_a"]);
    expect([...first.entries()]).toEqual([
      ["thr_a", { title: "Title of thr_a", projectId: "proj_1", deleted: false }],
      ["thr_untitled", { title: "Fallback", projectId: "proj_1", deleted: false }],
      ["thr_gone", { title: "Deleted thread", projectId: null, deleted: true }],
    ]);
    await directory.threads(["thr_a"]);
    expect(gets).toEqual(["thr_a", "thr_untitled", "thr_gone"]);
    now = 11 * 60_000;
    await directory.threads(["thr_a"]);
    expect(gets.at(-1)).toBe("thr_a");
    expect(await directory.projects()).toEqual(new Map([["proj_1", "bb-plugins"]]));
  });

  it("does not take a failed lookup for a deletion, and asks again next time", async () => {
    const flaky = { fail: true };
    const { bb, gets } = fakeBb(undefined, flaky);
    const directory = bbDirectory(bb, () => 0);
    expect((await directory.threads(["thr_flaky"])).get("thr_flaky")).toEqual({ title: "thr_flaky", projectId: null, deleted: false });
    flaky.fail = false;
    expect((await directory.threads(["thr_flaky"])).get("thr_flaky")).toEqual({ title: "Title of thr_flaky", projectId: "proj_1", deleted: false });
    expect(gets).toEqual(["thr_flaky", "thr_flaky"]);
  });

  it("answers stale names at once, reads them again in the background, once", async () => {
    let now = 0;
    let title = "Old title";
    const pending: Array<() => void> = [];
    const gets: string[] = [];
    const bb = {
      sdk: {
        threads: {
          get({ threadId }: { threadId: string }) {
            gets.push(threadId);
            const answer = { title, titleFallback: null, projectId: "proj_1", deletedAt: null };
            // Past the first read, BB answers only when the test says so.
            return gets.length === 1 ? Promise.resolve(answer) : new Promise((resolve) => pending.push(() => resolve(answer)));
          },
        },
      },
    } as unknown as Parameters<typeof bbDirectory>[0];
    const directory = bbDirectory(bb, () => now);
    await directory.threads(["thr_a"]);
    title = "New title";
    now = 11 * 60_000;
    expect((await directory.threads(["thr_a"])).get("thr_a")?.title).toBe("Old title");
    expect((await directory.threads(["thr_a"])).get("thr_a")?.title).toBe("Old title");
    expect(gets).toEqual(["thr_a", "thr_a"]);
    pending.shift()!();
    await vi.waitFor(async () => expect((await directory.threads(["thr_a"])).get("thr_a")?.title).toBe("New title"));
  });

  it("does not make a page wait on another page's unrelated reads", async () => {
    const bb = {
      sdk: {
        threads: {
          get({ threadId }: { threadId: string }) {
            const answer = { title: `Title of ${threadId}`, titleFallback: null, projectId: "proj_1", deletedAt: null };
            return threadId === "thr_slow" ? new Promise(() => {}) : Promise.resolve(answer);
          },
        },
      },
    } as unknown as Parameters<typeof bbDirectory>[0];
    const directory = bbDirectory(bb, () => 0);
    // The first page's read never ends; the second needs one of its names, not the slow one.
    void directory.threads(["thr_a", "thr_slow"]);
    expect((await directory.threads(["thr_a"])).get("thr_a")?.title).toBe("Title of thr_a");
  });

  it("keeps a requested name the cache evicts while the page waits", async () => {
    let now = 0;
    let refreshing = false;
    const bb = {
      sdk: {
        threads: {
          get({ threadId }: { threadId: string }) {
            const answer = { title: `Title of ${threadId}`, titleFallback: null, projectId: "proj_1", deletedAt: null };
            // The stale thread's refresh hangs; a new thread answers.
            return refreshing && threadId === "thr_0" ? new Promise(() => {}) : Promise.resolve(answer);
          },
        },
      },
    } as unknown as Parameters<typeof bbDirectory>[0];
    const directory = bbDirectory(bb, () => now);
    // A full cache: 20,000 threads, thr_0 the oldest.
    await directory.threads(Array.from({ length: 20_000 }, (_, index) => `thr_${index}`));
    refreshing = true;
    now = 11 * 60_000;
    const names = await directory.threads(["thr_0", "thr_new"]);
    expect(names.get("thr_0")).toEqual({ title: "Title of thr_0", projectId: "proj_1", deleted: false });
    expect(names.get("thr_new")?.title).toBe("Title of thr_new");
  });

  it("reads cross-repo Projects from Drive via listProjects RPC", async () => {
    const calls: Array<{ pluginId: string; method: string; input: unknown }> = [];
    const { bb } = fakeBb(async (args) => {
      calls.push({ pluginId: args.pluginId, method: args.method, input: args.input });
      return {
        version: 1,
        projects: [
          {
            id: "equisafe",
            name: "Equisafe",
            color: "#3b82f6",
            icon: "Building",
            description: "Equisafe repos",
            repoIds: ["proj_market", "proj_infra", "proj_coffre"],
          },
        ],
        threadProjects: { thr_override: "equisafe" },
        threadAppearance: { thr_override: { color: "#111111" } },
      };
    });
    const driveProjects = await bbDirectory(bb).driveProjects();
    expect(driveProjects).toEqual({
      projects: [{ id: "equisafe", name: "Equisafe", repoIds: ["proj_market", "proj_infra", "proj_coffre"] }],
      threadProjects: { thr_override: "equisafe" },
    });
    expect(calls).toEqual([{ pluginId: "drive", method: "listProjects", input: {} }]);
  });

  it("answers stale Drive projects at once, keeps them on failure, and backs off before retrying", async () => {
    let now = 0;
    let respond: () => Promise<unknown> = async () => ({
      version: 1,
      projects: [{ id: "equisafe", name: "Equisafe", repoIds: ["proj_market"] }],
      threadProjects: {},
      threadAppearance: {},
    });
    let calls = 0;
    const { bb } = fakeBb(() => {
      calls++;
      return respond();
    });
    const directory = bbDirectory(bb, () => now);
    expect((await directory.driveProjects()).projects).toEqual([
      { id: "equisafe", name: "Equisafe", repoIds: ["proj_market"] },
    ]);
    expect(calls).toBe(1);

    // Past the TTL Drive hangs: the page still gets cached projects now.
    const hung: Array<() => void> = [];
    respond = () => new Promise((_, reject) => hung.push(() => reject(new Error("timed out"))));
    now = 61_000;
    expect((await directory.driveProjects()).projects[0]?.name).toBe("Equisafe");
    expect((await directory.driveProjects()).projects[0]?.name).toBe("Equisafe");
    expect(calls).toBe(2);
    // The read fails: what was known stays, and rapid polls during the 30 s cooldown do not hammer Drive.
    hung.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    now = 64_000;
    expect((await directory.driveProjects()).projects[0]?.name).toBe("Equisafe");
    expect(calls).toBe(2);
    // Past the 30 s cooldown it retries in the background.
    now = 92_000;
    expect((await directory.driveProjects()).projects[0]?.name).toBe("Equisafe");
    expect(calls).toBe(3);
  });

  it("returns empty Drive projects and backs off when Drive is not installed or sends an empty id", async () => {
    let now = 0;
    let calls = 0;
    const { bb } = fakeBb(async () => {
      calls++;
      throw new Error('Plugin "drive" is not installed.');
    });
    const directory = bbDirectory(bb, () => now);
    expect(await directory.driveProjects()).toEqual({ projects: [], threadProjects: {} });
    expect(calls).toBe(1);
    // Polls inside the 30 s cooldown do not retry immediately.
    now = 3_000;
    expect(await directory.driveProjects()).toEqual({ projects: [], threadProjects: {} });
    expect(calls).toBe(1);
    // Past the cooldown it retries.
    now = 31_000;
    expect(await directory.driveProjects()).toEqual({ projects: [], threadProjects: {} });
    expect(calls).toBe(2);

    // An empty Drive project id is rejected by the schema so it can never collide with Unattributed ("").
    const { bb: badBb } = fakeBb(async () => ({
      version: 1,
      projects: [{ id: "", name: "Bad", repoIds: ["proj_1"] }],
      threadProjects: {},
      threadAppearance: {},
    }));
    expect(await bbDirectory(badBb).driveProjects()).toEqual({ projects: [], threadProjects: {} });
  });
});
