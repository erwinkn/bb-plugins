import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import plugin from "../server";
import { projectsConfig, type ProjectsConfig } from "../shared/projects";
import { PROJECTS_CHANGED } from "../shared/signal";

const empty = { version: 1, projects: [], threadProjects: {}, threadAppearance: {} };
const equisafe = {
  id: "equisafe",
  name: "Equisafe",
  color: "emerald",
  icon: "Building",
  repoIds: ["repo_a", "repo_b"],
  description: "Market and custody",
};
const lab = { id: "lab-2", name: "Lab", repoIds: [], color: "#0cf" };
let dataDir: string, directory: string, path: string;
let host: ReturnType<typeof createFakePluginHost>;
const notify = vi.fn(async (_args: unknown) => {
  throw new Error("Sidebar disabled");
});
const list = vi.fn(async () => [
  { id: "repo_a", name: "Market", sources: [{ path: "/old" }, { isDefault: true, path: "/market" }] },
  { id: "repo_b", name: "Custody", sources: [] },
]);
function load() {
  host = createFakePluginHost({
    pluginId: "drive",
    dataDir,
    sdk: {
      plugins: { callRpc: notify },
      projects: { list },
      threads: {
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            parentThreadId: threadId === "child" ? "root" : threadId === "grand" ? "child" : null,
            projectId: threadId === "other" ? "repo_b" : "repo_a",
          }),
      },
    },
  });
  plugin(host.bb);
}
beforeEach(() => {
  vi.clearAllMocks();
  dataDir = mkdtempSync(join(tmpdir(), "projects-"));
  directory = join(dataDir, "plugins", "drive");
  path = join(directory, "projects.json");
  load();
});
afterEach(async () => {
  await host.harness.lifecycle.dispose();
  rmSync(dataDir, { recursive: true, force: true });
});

const rpc = (method: string, input?: unknown) => host.harness.behavior.callRpc(method, input);
const read = () => rpc("listProjects", {}) as Promise<ProjectsConfig>;
const cli = (...args: string[]) => host.harness.behavior.runCli(["projects", ...args]);
const resolve = (threadId: string) => rpc("resolveScopes", { threadId });
const assign = (threadId: string, projectId: string | null) => rpc("setThreadProject", { threadId, projectId });
const configure = () =>
  host.harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "grand", parentThreadId: "child" },
      project: { id: "repo_a" },
    }),
  );
const projectPath = (id: string) => join(dataDir, "project-drives", id);

describe("Projects registry", () => {
  it("serves the same committed snapshot to local HTTP, plugin callers, disk, and a fresh plugin load", async () => {
    for (const input of [{}, null, undefined]) expect(await rpc("listProjects", input)).toEqual(empty);
    await rpc("saveProject", equisafe);
    await assign("root", "equisafe");
    const config = await rpc("setThreadAppearance", { threadId: "child", icon: "Star", color: "#AAbBcC" });
    expect(config).toEqual({
      ...empty,
      projects: [equisafe],
      threadProjects: { root: "equisafe" },
      threadAppearance: { child: { icon: "Star", color: "#AAbBcC" } },
    });
    expect(readdirSync(directory)).toEqual(["projects.json"]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(config);
    await host.harness.lifecycle.dispose();
    load();
    for (const pluginId of ["sidebar", "usage-stats"]) {
      expect(
        await host.harness.behavior.callRpc(
          "listProjects",
          {},
          {
            experimental_caller: { kind: "plugin", pluginId },
          },
        ),
      ).toEqual(config);
    }
    const response = await host.harness.behavior.fetchHttp("GET", "/projects");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(config);
    expect(host.harness.inspection.registrations.httpRoutes.filter((r) => r.path === "/projects")).toEqual([
      expect.objectContaining({ auth: "local", method: "GET" }),
    ]);
  });

  it("returns only repo identifiers, names and the default local path, coalescing reads", async () => {
    const [repos, scope] = await Promise.all([rpc("listBbRepos", {}), resolve("child")]);
    expect(repos).toEqual({
      repos: [
        { id: "repo_a", name: "Market", path: "/market" },
        { id: "repo_b", name: "Custody", path: null },
      ],
    });
    expect(scope).toMatchObject({ projectName: "Market", projectId: "repo_a", isCrossRepoProject: false });
    expect(list).toHaveBeenCalledTimes(1);
  });

  it.each(["", "..", "etc/passwd", "../repo", "a\\b", "foo.", "_abc", "-a", "UPPER", "a\n", "x".repeat(65)])(
    "rejects unsafe slug %j on every mutation",
    async (id) => {
      await expect(rpc("saveProject", { ...lab, id })).rejects.toThrow();
      await expect(rpc("deleteProject", { id })).rejects.toThrow();
      await expect(assign("child", id)).rejects.toThrow();
      expect(await read()).toEqual(empty);
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it("validates persisted documents and refuses to overwrite an unreadable one", async () => {
    for (const projects of [[lab, lab], [equisafe, { ...lab, repoIds: ["repo_b"] }], [{ ...lab, id: "../unsafe" }]])
      expect(projectsConfig.safeParse({ ...empty, projects }).success).toBe(false);
    mkdirSync(directory, { recursive: true });
    const invalid = JSON.stringify({ ...empty, version: 2 });
    writeFileSync(path, invalid);
    await expect(rpc("saveProject", lab)).rejects.toThrow(/projects.json/);
    expect(readFileSync(path, "utf8")).toBe(invalid);
    expect(notify).not.toHaveBeenCalled();
  });

  it("serializes concurrent edits, deduplicates repos, transfers ownership and replaces a project in place", async () => {
    await Promise.all([rpc("saveProject", equisafe), rpc("saveProject", lab)]);
    await rpc("saveProject", { ...lab, repoIds: ["repo_b", "repo_b"] });
    expect((await read()).projects).toEqual([
      { ...equisafe, repoIds: ["repo_a"] },
      { ...lab, repoIds: ["repo_b"] },
    ]);
    await expect(assign("child", "missing")).rejects.toThrow(/Unknown project/);
    await rpc("saveProject", { id: "a_".repeat(32), name: "Extra", repoIds: [] });
    expect((await read()).projects).toHaveLength(3);
  });

  it("cleans up a failed rename, retaining the last good snapshot without announcing the failed edit", async () => {
    expect(await read()).toEqual(empty);
    mkdirSync(path, { recursive: true });
    await expect(rpc("saveProject", lab)).rejects.toThrow();
    expect(readdirSync(directory)).toEqual(["projects.json"]);
    expect(await read()).toEqual(empty);
    expect(notify).not.toHaveBeenCalled();
    rmSync(path, { recursive: true });
    await rpc("saveProject", lab);
    expect((await read()).projects).toEqual([lab]);
  });

  it("publishes once per actual change even when Sidebar fails, hangs or throws synchronously", async () => {
    notify
      .mockImplementationOnce(() => new Promise<never>(() => {}))
      .mockImplementationOnce(() => {
        throw Error("offline");
      });
    await rpc("saveProject", lab);
    await assign("root", lab.id);
    await rpc("setThreadAppearance", { threadId: "root", color: "rose", icon: "Star" });
    await rpc("setThreadAppearance", { threadId: "root", icon: null });
    expect((await read()).threadAppearance).toEqual({ root: { color: "rose" } });
    await rpc("setThreadAppearance", { threadId: "root", color: null });
    await assign("root", lab.id); // no change
    await rpc("deleteProject", { id: lab.id });
    expect(await read()).toEqual(empty);
    expect(notify).toHaveBeenCalledTimes(6);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: "sidebar", method: "projectsChanged", input: {} }),
    );
    expect(host.harness.inspection.realtimeSignals).toEqual(
      Array(6).fill({ channel: PROJECTS_CHANGED, payload: { at: expect.any(Number) } }),
    );
  });
});

describe("Project Drive routing", () => {
  it("overlays root, then thread, then repo on cached ancestry and uses the same paths in agent instructions", async () => {
    await resolve("grand");
    await rpc("saveProject", equisafe);
    await rpc("saveProject", lab);
    expect((await configure()).instructions).toContain(`Thread Drive: ${join(dataDir, "thread-storage", "root")}/`);
    for (const thread of ["grand", "other"]) {
      expect(await resolve(thread)).toMatchObject({
        projectId: "equisafe",
        projectPath: projectPath("equisafe"),
        projectName: "Equisafe",
        isCrossRepoProject: true,
      });
    }
    await assign("grand", lab.id);
    expect(await resolve("grand")).toMatchObject({ projectId: lab.id });
    await assign("root", "equisafe");
    expect(await resolve("grand")).toMatchObject({ projectId: "equisafe" });
    const { instructions } = await configure();
    expect(instructions).toContain(equisafe.name);
    expect(instructions).toContain(equisafe.description);
    expect(instructions).toContain(`Project Drive: ${projectPath("equisafe")}/`);
    await assign("root", null);
    expect((await configure()).instructions).toContain(projectPath(lab.id));
    await assign("grand", null);
    expect((await configure()).instructions).toContain(projectPath("equisafe"));
  });

  it("ignores stale persisted assignments and quotes user text on one line", async () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        projects: [{ ...equisafe, description: "Summary\n- second line" }],
        threadProjects: { root: "gone" },
      }),
    );
    expect(await resolve("grand")).toMatchObject({ projectId: "equisafe" });
    expect((await configure()).instructions).toContain("Summary\\n- second line");
  });

  it("shares files across repos, keeps them on deletion, and refuses writes from a stale tab", async () => {
    await rpc("saveProject", equisafe);
    await assign("root", "equisafe");
    const file = { threadId: "grand", scope: "project", path: "plan.md", expectedProjectId: "equisafe" };
    await rpc("save", { ...file, text: "shared", base: null });
    expect(await rpc("read", { ...file, threadId: "other" })).toMatchObject({ text: "shared" });
    await rpc("deleteProject", { id: "equisafe" });
    expect((await read()).threadProjects).toEqual({});
    expect(await resolve("grand")).toMatchObject({ projectId: "repo_a", projectPath: projectPath("repo_a") });
    expect(readFileSync(join(projectPath("equisafe"), "plan.md"), "utf8")).toBe("shared");
    await expect(rpc("save", { ...file, text: "oops", base: null })).rejects.toThrow(/changed/);
    expect(readdirSync(join(dataDir, "project-drives"))).toEqual(["equisafe"]);
  });
});

describe("bb drive projects", () => {
  it("supports scripted updates and clearing independent overrides through the same registry", async () => {
    expect(
      await cli(
        "set",
        "lab",
        "--name",
        "My Lab",
        "--color",
        "amber",
        "--repos",
        "repo_a,repo_b",
        "--description",
        "A summary",
      ),
    ).toMatchObject({ exitCode: 0 });
    await cli("set", "lab", "--name", "Lab");
    expect((await cli("list")).stdout).toContain("lab\tLab\trepo_a, repo_b");
    await cli("assign-thread", "root", "lab");
    await cli("thread-appearance", "child", "--color", "blue", "--icon", "Star");
    await cli("thread-appearance", "child", "--color", "none");
    expect(JSON.parse((await cli("list", "--json")).stdout)).toEqual({
      version: 1,
      projects: [{ id: "lab", name: "Lab", color: "amber", repoIds: ["repo_a", "repo_b"], description: "A summary" }],
      threadProjects: { root: "lab" },
      threadAppearance: { child: { icon: "Star" } },
    });
    await cli("thread-appearance", "child", "--icon", "none");
    await cli("assign-thread", "root", "none");
    expect(await read()).toMatchObject({ threadProjects: {}, threadAppearance: {} });
    await cli("delete", "lab");
    expect(await read()).toEqual(empty);
  });

  it("does not mutate on invalid flags, arguments, or unsafe IDs", async () => {
    for (const args of [
      ["set", "lab"],
      ["set", "../x", "--name", "Lab"],
      ["set", "lab", "--name", "Lab", "--oops"],
      ["thread-appearance", "child", "--color", "url(bad)"],
      ["assign-thread", "child", "gone"],
      ["delete", "lab", "extra"],
    ])
      expect((await cli(...args)).exitCode).not.toBe(0);
    expect(await read()).toEqual(empty);
  });
});
