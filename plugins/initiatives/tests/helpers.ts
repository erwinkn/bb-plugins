import Database from "better-sqlite3";
import { vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Store } from "../server/db";
import { Reads } from "../server/read";
import { Lifecycle } from "../server/lifecycle";
import { GithubPrs, PullRequests } from "../server/prs";
import { Actions } from "../server/tools";
import { DEFAULT_PROFILES, parsePolicy } from "../shared/types";
import type { settings } from "../server/settings";
export function harness(changed = vi.fn()) {
  const db = new Database(":memory:"),
    store = new Store(db, changed),
    reads = new Reads(store);
  let seq = 0;
  const threads = {
    spawn: vi.fn(async (c: { projectId: string }) => ({
      id: "thr_" + ++seq,
      projectId: c.projectId,
      environmentId: "env",
    })),
    send: vi.fn(async () => ({ delivery: "sent" })),
    get: vi.fn(async ({ threadId }) => ({ id: threadId, projectId: "repo", status: "idle" })),
    stop: vi.fn(async () => ({ ok: true })),
    archive: vi.fn(async () => ({ ok: true })),
    updatePluginMetadata: vi.fn(async () => ({})),
    unarchive: vi.fn(async () => ({ ok: true })),
    list: vi.fn(async () => []),
  };
  const rpc = vi.fn(async (arg: { pluginId?: string; input?: { key?: string } }): Promise<unknown> => ({
    scope: "initiatives:" + arg.input?.key,
  }));
  const sdk = {
    threads,
    plugins: { callRpc: rpc },
    hosts: { list: vi.fn(async () => [{ id: "host_1", name: "Linux", type: "persistent", route: null, machineProviderId: null }]) },
    projects: { get: vi.fn(async () => ({ id: "repo", sources: [{ hostId: "host_1", isDefault: true, path: "/repo" }] })) },
  } as unknown as BbPluginApi["sdk"];
  const defaults = {
    ready: Promise.resolve(),
    current: () => ({ coordinatorInstructions: "lead", workerInstructions: "worker" }),
    profiles: (policy = "{}") => ({ ...DEFAULT_PROFILES, ...parsePolicy(policy) }),
  } as unknown as ReturnType<typeof settings>;
  const life = new Lifecycle(sdk, store, reads, defaults),
    github = new GithubPrs(reads, sdk, () => {}),
    actions = new Actions(life, new PullRequests(store), github);
  const create = async () =>
    String(
      (
        await life.create({
          action: "create",
          name: "Test",
          objective: "Ship",
          memberProjectIds: ["repo"],
          coordinator: { kind: "adopt", threadId: "lead" },
        })
      ).project.id,
    );
  return { db, store, reads, life, github, actions, threads, rpc, create };
}
