import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost, experimental_scanPublicSdkOnly, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin, { comparisonBaseBranch, findPluginRoot, pathApiFor, pierreAssetsDir, rpcContract } from "./server";

const here = fileURLToPath(new URL(".", import.meta.url));

test("relative paths use POSIX separators for POSIX roots and Windows ones only for drive or UNC roots", () => {
  assert.equal(pathApiFor("/tmp/workspace").relative("/tmp/workspace", "/tmp/workspace/docs/a.md"), "docs/a.md");
  assert.equal(pathApiFor("C:\\work").relative("C:\\work", "C:\\work\\docs\\a.md"), "docs\\a.md");
  assert.equal(pathApiFor("\\\\server\\share").sep, "\\");
});

test("findPluginRoot locates the package from the source directory and from dist", () => {
  assert.equal(findPluginRoot(here), path.resolve(here));
  assert.equal(findPluginRoot(path.join(here, "dist")), path.resolve(here));
  assert.throws(() => findPluginRoot("/"), /could not locate/);
});

test("missing shipped assets fail without running a build", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "editor-missing-assets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => pierreAssetsDir(root), /Missing prebuilt Pierre asset editor.js/);
  const assets = path.join(root, "assets", "pierre");
  mkdirSync(assets, { recursive: true });
  writeFileSync(path.join(assets, "editor.js"), "export {};");
  assert.throws(() => pierreAssetsDir(root), /Missing prebuilt Pierre asset worker.js/);
  writeFileSync(path.join(assets, "worker.js"), "export {};");
  assert.equal(pierreAssetsDir(root), assets);
});

test("the assets RPC serves the committed browser and worker files", async (t) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "editor" });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const assets = rpcContract.assets.output.parse(await harness.behavior.callRpc("assets", null));
  const routeBase = assets.baseUrl.replace("/api/v1/plugins/editor/http", "");
  for (const entry of ["editor.js", "worker.js"]) {
    const response = await harness.behavior.fetchHttp("GET", `${routeBase}/${entry}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /javascript/);
    assert.equal(await response.text(), readFileSync(path.join(pierreAssetsDir(here), entry), "utf8"));
  }
  assert.deepEqual(await harness.behavior.callRpc("assets", null), assets);
});

test("the RPC contract validates source shapes strictly", async (t) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "editor" });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  await assert.rejects(() => harness.behavior.callRpc("read", { path: "a.ts", source: { kind: "nope" } }));
  await assert.rejects(() => harness.behavior.callRpc("read", { path: "", source: { kind: "workspace", threadId: null, environmentId: null, projectId: null } }));
  await assert.rejects(() => harness.behavior.callRpc("workspace", { threadId: "thr_x" }));
  await assert.rejects(() =>
    harness.behavior.callRpc("read", {
      path: "a.ts",
      source: { kind: "workspace", threadId: null, environmentId: null, projectId: null, extra: 1 },
    }),
  );
});

test("workspace without a thread or project asks for a project", async (t) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "editor" });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  await assert.rejects(() => harness.behavior.callRpc("workspace", { threadId: null, projectId: null }), /Select a project/);
});

test("settings and the picker share predefined themes without changing BB's global theme", async (t) => {
  let { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    settings: { codePalette: "conductor" }, // An older installation falls back to Follow BB.
    sdk: { theme: { get: async () => ({ themeId: "default" }) } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const readTheme = async () => rpcContract.theme.output.parse(await harness.behavior.callRpc("theme", null));
  assert.deepEqual(await readTheme(), { pair: "bb", themeId: "default" });
  await harness.behavior.callRpc("applyTheme", { pair: "tokyo-night" });
  assert.deepEqual(await readTheme(), { pair: "tokyo-night", themeId: "default" });
  await harness.behavior.setSettings({ codeTheme: "GitHub" });
  assert.deepEqual(await readTheme(), { pair: "github", themeId: "default" });
  await harness.behavior.callRpc("setSetting", { key: "codeTheme", value: "Catppuccin Mocha" });
  assert.equal((await readTheme()).pair, "catppuccin-mocha");
  assert.equal(harness.inspection.sdk.callsTo("theme.set").length, 0);
  ({ bb, harness } = await harness.lifecycle.reload(plugin));
  assert.equal((await readTheme()).pair, "catppuccin-mocha");
  await harness.behavior.callRpc("applyTheme", { pair: "bb" });
  assert.equal((await readTheme()).pair, "bb");
  await assert.rejects(() => harness.behavior.callRpc("applyTheme", { pair: "conductor" }));
  await assert.rejects(() => harness.behavior.callRpc("setSetting", { key: "codeTheme", value: "Unknown" }));
  assert.equal(harness.inspection.sdk.callsTo("theme.set").length, 0);
});

test("read, write, and tree refuse paths that leave the workspace", async (t) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "editor" });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const source = { kind: "workspace", threadId: null, environmentId: null, projectId: null };
  await assert.rejects(() => harness.behavior.callRpc("read", { path: "../secrets", source }), /cannot contain/);
  // An absolute path is allowed to resolve — `bb thread open` hands one to a
  // workspace source — but a source with no environment or project has
  // nothing to resolve it against.
  await assert.rejects(() => harness.behavior.callRpc("read", { path: "/etc/passwd", source }), /environment or project/);
  await assert.rejects(
    () => harness.behavior.callRpc("write", { path: "a/../../x", source, content: "", expectedSha256: null }),
    /cannot contain/,
  );
  await assert.rejects(() => harness.behavior.callRpc("tree", { source, subpath: "../.." }), /cannot contain/);
  // A thread id names a directory under thread storage; path-like ids are refused at the schema.
  const storage = { kind: "thread-storage", threadId: "../..", environmentId: null, projectId: null };
  await assert.rejects(() => harness.behavior.callRpc("read", { path: "bb.db", source: storage }));
  await assert.rejects(() => harness.behavior.callRpc("tree", { source: { ...storage, threadId: "/" } }));
});

test("create refuses parent traversal and setSetting refuses unknown keys", async (t) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "editor" });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const source = { kind: "workspace", threadId: null, environmentId: null, projectId: null };
  await assert.rejects(() => harness.behavior.callRpc("create", { path: "../x", source, kind: "file" }), /cannot contain/);
  await assert.rejects(() => harness.behavior.callRpc("rename", { path: "a.ts", source, newPath: "/etc/passwd" }), /inside the workspace/);
  await assert.rejects(() => harness.behavior.callRpc("remove", { path: "..", source, kind: "directory" }), /cannot contain/);
  await assert.rejects(() => harness.behavior.callRpc("setSetting", { key: "fontSize", value: 40 }));
  await assert.rejects(() => harness.behavior.callRpc("setSetting", { key: "wordWrap", value: "yes" }));
});

test("tree lists one level locally, prefetches the next, and search scans the file index", async (t) => {
  const storage = mkdtempSync(path.join(tmpdir(), "editor-storage-"));
  t.after(() => rmSync(storage, { recursive: true, force: true }));
  process.env.BB_THREAD_STORAGE = storage;
  t.after(() => delete process.env.BB_THREAD_STORAGE);
  const root = path.join(storage, "thr_x");
  mkdirSync(path.join(root, "src", "deep"), { recursive: true });
  writeFileSync(path.join(root, "src", "index.ts"), "");
  writeFileSync(path.join(root, "src", "deep", "nested.ts"), "");
  writeFileSync(path.join(root, "readme.md"), "");
  symlinkSync("src", path.join(root, "src-link"));
  symlinkSync("missing.md", path.join(root, "broken.md"));

  const { bb, harness } = createFakePluginHost({ pluginId: "editor" });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const source = { kind: "thread-storage", threadId: "thr_x", environmentId: null, projectId: null };
  const listing = rpcContract.tree.output.parse(await harness.behavior.callRpc("tree", { source }));
  // The level below the root resolved ahead of its expand: `src` is no
  // longer deferred and its rows are already here. `src/deep` stays lazy.
  // A symlinked directory resolves the same way and keeps its link.
  assert.deepEqual(listing.entries, [
    { path: "broken.md", kind: "file", link: { target: "missing.md", broken: true } },
    { path: "readme.md", kind: "file" },
    { path: "src", kind: "directory" },
    { path: "src-link", kind: "directory", link: { target: "src" } },
    { path: "src/deep", kind: "directory", deferred: true },
    { path: "src/index.ts", kind: "file" },
    { path: "src-link/deep", kind: "directory", deferred: true },
    { path: "src-link/index.ts", kind: "file" },
  ]);
  const inner = rpcContract.tree.output.parse(await harness.behavior.callRpc("tree", { source, subpath: "src" }));
  assert.deepEqual(inner.entries, [
    { path: "src/deep", kind: "directory" },
    { path: "src/index.ts", kind: "file" },
    { path: "src/deep/nested.ts", kind: "file" },
  ]);
  // Search sees files in directories the tree never listed.
  const found = rpcContract.search.output.parse(await harness.behavior.callRpc("search", { source, query: "nested" }));
  assert.deepEqual(found.matches, [{ path: "src/deep/nested.ts" }]);
  // Opening a dangling link names the missing target instead of a raw error.
  assert.deepEqual(await harness.behavior.callRpc("read", { path: "broken.md", source }), {
    kind: "unsupported",
    reason: "This symbolic link's target is missing: missing.md",
  });
});

test("tree and search go through the daemon for another host's workspace", async (t) => {
  const searches: unknown[] = [];
  const dirCalls: (string | undefined)[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_primary", dataDir: "/data" }) },
      projects: {
        get: async () => ({ sources: [{ isDefault: true, path: "/remote/work", hostId: "host_remote" }] }),
      },
      hosts: {
        directory: async ({ path: dir }: { path?: string }) => {
          dirCalls.push(dir);
          return {
            directory: dir,
            parent: "/remote",
            entries:
              dir === "/remote/work"
                ? [
                    { kind: "directory", name: "src", path: "/remote/work/src" },
                    { kind: "file", name: "README.md", path: "/remote/work/README.md" },
                  ]
                : [{ kind: "file", name: "a.ts", path: `${dir}/a.ts` }],
          };
        },
      },
      files: {
        listPaths: async (args: unknown) => {
          searches.push(args);
          return { paths: [{ name: "a.ts", path: "src/a.ts", kind: "file", positions: [], score: 1 }], truncated: false };
        },
      },
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const source = { kind: "workspace", threadId: null, environmentId: null, projectId: "proj_x" };
  const listing = rpcContract.tree.output.parse(await harness.behavior.callRpc("tree", { source }));
  // The root call prefetched `src`'s level in the same request.
  assert.deepEqual(listing.entries, [
    { path: "src", kind: "directory" },
    { path: "README.md", kind: "file" },
    { path: "src/a.ts", kind: "file" },
  ]);
  assert.deepEqual(dirCalls, ["/remote/work", "/remote/work/src"]);
  const inner = rpcContract.tree.output.parse(await harness.behavior.callRpc("tree", { source, subpath: "src" }));
  assert.deepEqual(inner.entries, [{ path: "src/a.ts", kind: "file" }]);
  // A re-expand is served from the listing cache, not another host round trip.
  await harness.behavior.callRpc("tree", { source, subpath: "src" });
  assert.deepEqual(dirCalls, ["/remote/work", "/remote/work/src"]);
  // A watch notice that can add or remove names drops the root's levels.
  await harness.behavior.experimental_emitHostSignal("host_remote", "changed", {
    rootPath: "/remote/work", kind: "changed",
    paths: [{ path: "src/b.ts", type: "create" }],
  });
  await harness.behavior.callRpc("tree", { source, subpath: "src" });
  assert.deepEqual(dirCalls, ["/remote/work", "/remote/work/src", "/remote/work/src"]);
  const found = rpcContract.search.output.parse(await harness.behavior.callRpc("search", { source, query: "a.ts" }));
  assert.deepEqual(found.matches, [{ path: "src/a.ts" }]);
  assert.deepEqual(searches, [
    { hostId: "host_remote", path: "/remote/work", query: "a.ts", includeFiles: true, includeDirectories: false, limit: 50 },
  ]);
});

test("a host source keeps its tree at the environment root, whatever file path opened", async (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), "editor-host-root-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(path.join(workspace, "src"), { recursive: true });
  writeFileSync(path.join(workspace, "README.md"), "readme");
  writeFileSync(path.join(workspace, "src", "index.ts"), "code");

  const reads: { path: string; rootPath?: string; hostId?: string }[] = [];
  const previews: { rootPath: string; hostId?: string }[] = [];
  const hostCalls: unknown[] = [];
  const hostEnvironment = { ...environment, hostId: "host_primary", path: workspace };
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_primary", dataDir: "/data" }) },
      environments: { get: async () => hostEnvironment },
      files: {
        read: async (args: { path: string; rootPath?: string; hostId?: string }) => {
          reads.push(args);
          return { path: args.path, content: "text", contentEncoding: "utf8" as const, sha256: "hash", sizeBytes: 4, mimeType: "text/plain" };
        },
        createPreview: async (args: { rootPath: string; hostId?: string }) => {
          previews.push(args);
          return { baseUrl: "/api/v1/files/preview/lease1", expiresAtMs: 1_000 };
        },
      },
    },
    experimental_callHostRpc: async (call) => {
      hostCalls.push(call.input);
      const roots = (call.input as { roots: string[] }).roots;
      return { watching: roots, failed: [] };
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const source = { kind: "host" as const, threadId: "thr_x", environmentId: hostEnvironment.id, projectId: hostEnvironment.projectId };

  // The tree lists the environment's checkout — never the opened file's
  // directory or the plugin process's working directory.
  const listing = rpcContract.tree.output.parse(await harness.behavior.callRpc("tree", { source }));
  assert.equal(listing.root, workspace);
  assert.deepEqual(listing.entries.map((entry) => entry.path).sort(), ["README.md", "src", "src/index.ts"]);

  // An absolute path inside the root reads confined to the root and reports
  // a root-relative path.
  const inside = rpcContract.read.output.parse(
    await harness.behavior.callRpc("read", { source, path: path.join(workspace, "src", "index.ts") }),
  );
  assert.equal(inside.kind, "text");
  if (inside.kind === "text") {
    assert.equal(inside.absolutePath, path.join(workspace, "src", "index.ts"));
    assert.equal(inside.relativePath, "src/index.ts");
  }
  assert.deepEqual(reads.at(-1), { path: path.join(workspace, "src", "index.ts"), rootPath: workspace, hostId: "host_primary" });

  // A relative path resolves inside the environment too.
  await harness.behavior.callRpc("read", { source, path: "README.md" });
  assert.deepEqual(reads.at(-1), { path: path.join(workspace, "README.md"), rootPath: workspace, hostId: "host_primary" });

  const outsidePath = path.join(tmpdir(), "editor-host-outside.txt");
  await assert.rejects(() => harness.behavior.callRpc("read", { source, path: outsidePath }), /cannot contain|inside the workspace/);
  await assert.rejects(() => harness.behavior.callRpc("previewBase", { source, path: outsidePath }), /cannot contain|inside the workspace/);
  await harness.behavior.callRpc("previewBase", { source, path: path.join(workspace, "README.md") });
  assert.equal(previews.at(-1)?.rootPath, workspace);

  // The watch registers the environment root on its host.
  await harness.behavior.callRpc("watch", { source, clientId: "page-1" });
  assert.deepEqual(hostCalls.at(-1), { roots: [workspace] });

  // After every open the tree's root is still the environment's checkout.
  const again = rpcContract.tree.output.parse(await harness.behavior.callRpc("tree", { source }));
  assert.equal(again.root, workspace);
  assert.deepEqual(again.entries.map((entry) => entry.path).sort(), ["README.md", "src", "src/index.ts"]);
});

test("a workspace source opens an absolute path without moving its tree root", async (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), "editor-workspace-root-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(path.join(workspace, "a.ts"), "code");
  const reads: { path: string; rootPath?: string }[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_primary", dataDir: "/data" }) },
      environments: { get: async () => ({ ...environment, hostId: "host_primary", path: workspace }) },
      files: {
        read: async (args: { path: string; rootPath?: string }) => {
          reads.push(args);
          return { path: args.path, content: "text", contentEncoding: "utf8" as const, sha256: "hash", sizeBytes: 4, mimeType: "text/plain" };
        },
      },
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const source = { kind: "workspace" as const, threadId: "thr_x", environmentId: environment.id, projectId: environment.projectId };
  // `bb thread open` hands the panel an absolute path; inside the root it
  // resolves to the workspace-relative name.
  const inside = rpcContract.read.output.parse(await harness.behavior.callRpc("read", { source, path: path.join(workspace, "a.ts") }));
  assert.equal(inside.kind, "text");
  if (inside.kind === "text") assert.equal(inside.relativePath, "a.ts");
  const outsidePath = path.join(tmpdir(), "editor-workspace-outside.txt");
  await assert.rejects(() => harness.behavior.callRpc("read", { source, path: outsidePath }), /cannot contain|inside the workspace/);
  assert.equal(reads.length, 1);
  const listing = rpcContract.tree.output.parse(await harness.behavior.callRpc("tree", { source }));
  assert.equal(listing.root, workspace);
});

test("plugin uses only public SDK imports and declared packages", () => {
  const scan = experimental_scanPublicSdkOnly(here, {
    allow: [
      /^react(-dom)?$/,
      /^sonner$/,
      /^clsx$/,
      /^tailwind-merge$/,
      /^@hugeicons\//,
      /^shiki\//,
      /^@shikijs\/(langs|themes)\//,
      /^@pierre\/theme\//,
      /^@pierre\/diffs(\/|$)/,
      /^@pierre\/trees$/,
      /^esbuild$/,
      /^vitest(\/|$)/,
      /^@testing-library\//,
      /^@\//,
    ],
  });
  assert.deepEqual(scan.privateDependencies, []);
  // Generated third-party code is checked by the asset build. This scan
  // checks the SDK boundary in the plugin's authored source.
  const violations = scan.violations.filter((violation) => !violation.file.startsWith("assets/pierre/"));
  const dynamic = violations.filter((violation) => violation.reason === "dynamic-specifier");
  // Only the browser loader imports a computed asset URL.
  assert.deepEqual(
    dynamic.map((violation) => violation.file).sort(),
    ["lib/pierre-loader.ts"],
  );
  assert.deepEqual(violations.filter((violation) => violation.reason !== "dynamic-specifier"), []);
});

type Environment = Awaited<ReturnType<BbPluginApi["sdk"]["environments"]["get"]>>;
type DiffFiles = Extract<Awaited<ReturnType<BbPluginApi["sdk"]["environments"]["diffFiles"]>>, { outcome: "available" }>;

const environment: Environment = {
  id: "env_test", hostId: "host_remote", projectId: "proj_test", path: "/workspace",
  branchName: "feature", baseBranch: "main", defaultBranch: "main", mergeBaseBranch: null,
  name: null, isGitRepo: true, isWorktree: true, managed: true, status: "ready",
  workspaceProvisionType: "managed-worktree", createdAt: 0, updatedAt: 0,
  environmentProviderId: null, environmentProviderInstanceKey: null, environmentProviderSelection: null,
  lifecycle: { phase: "active", retireAt: null, teardown: null },
};

test("implicit comparison bases use the checkout default, HEAD on that default, and preserve worktrees", () => {
  const checkout = {
    baseBranch: null, branchName: "feature", defaultBranch: "feature",
    isWorktree: false, mergeBaseBranch: null,
  };
  const defaultBranch = { name: "main", ref: "origin/main" };
  assert.equal(comparisonBaseBranch(checkout, defaultBranch), "origin/main");
  assert.equal(comparisonBaseBranch({ ...checkout, branchName: "main", defaultBranch: "main" }, defaultBranch), "HEAD");
  assert.equal(comparisonBaseBranch(environment, { name: "ignored", ref: "origin/ignored" }), "main");
  assert.equal(comparisonBaseBranch({ ...environment, mergeBaseBranch: "release/next" }, defaultBranch), "release/next");
});

test("a project checkout resolves its comparison default on the checkout host", async (t) => {
  const checkout = {
    ...environment,
    isWorktree: false,
    managed: false,
    workspaceProvisionType: "unmanaged" as const,
    environmentProviderId: "project-checkout",
    baseBranch: null,
    defaultBranch: "feature",
  };
  const hostCalls: { method: string; input: unknown; hostId: string }[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: {
      threads: { get: async () => makeThreadResponse({ environmentId: checkout.id, projectId: checkout.projectId }) },
      environments: {
        get: async () => checkout,
        diffFiles: async () => ({
          outcome: "available", files: [], mergeBaseRef: "abcdef0123456789",
          initialPatches: [], shortstat: "", truncated: false,
        }),
      },
    },
    experimental_callHostRpc: async (call) => {
      hostCalls.push(call);
      return { defaultBranch: { name: "main", ref: "origin/main" } };
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const list = rpcContract.diffList.output.parse(await harness.behavior.callRpc("diffList", {
    threadId: "thr_test", target: { type: "all" },
  }));
  assert.equal(list.baseBranch, "origin/main");
  assert.deepEqual(list.target, { type: "all", mergeBaseBranch: "origin/main" });
  assert.deepEqual(hostCalls, [{
    method: "gitDefaultBranch", input: { rootPath: "/workspace" }, hostId: "host_remote",
  }]);
  assert.deepEqual(harness.inspection.sdk.callsTo("environments.diffFiles")[0]?.[0], {
    environmentId: "env_test", target: "all", mergeBaseBranch: "origin/main",
  });
});
type ThreadRow = {
  id: string; parentThreadId: string | null; projectId: string | null;
  title: string | null; titleFallback: string | null;
  archivedAt: number | null; deletedAt: number | null; status: string;
  environmentId: string | null; environmentHostId: string | null;
  environmentBranchName: string | null; environmentIsWorktree: boolean | null;
  environmentName: string | null; environmentPath: string | null;
  environmentWorkspaceDisplayKind: string | null;
};

function threadRow(overrides: Partial<ThreadRow>): ThreadRow {
  return {
    id: "thr_x", parentThreadId: "thr_coord", projectId: "proj_self",
    title: null, titleFallback: "fallback", archivedAt: null, deletedAt: null,
    status: "idle", environmentId: "env_x", environmentHostId: "host_primary",
    environmentBranchName: "main", environmentIsWorktree: false,
    environmentName: null, environmentPath: "/ws", environmentWorkspaceDisplayKind: null,
    ...overrides,
  };
}

async function workspacesHost(options: {
  self: ThreadRow;
  children: ThreadRow[];
  archived?: ThreadRow[];
  threads?: Map<string, { thread: unknown; environment?: unknown }>;
  metadata?: Map<string, { worker?: number | null; role?: string | null; projectId?: string | null }>;
  initiatives?: { enabled: boolean; status: string } | null;
  /** Full plugin rows; wins over `initiatives`. */
  plugins?: { id: string; enabled: boolean; status: string }[];
  /** Metadata per namespace; wins over `metadata`. */
  namespaces?: Record<string, Map<string, Record<string, unknown>>>;
  rpcCalls?: string[];
  tree?: unknown;
  treeError?: Error;
}) {
  const threads = options.threads ?? new Map();
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: {
      threads: {
        get: async (args: { id?: string; threadId?: string }) => {
          const id = args.id ?? args.threadId!;
          if (id === options.self.id) return makeThreadResponse({ id, parentThreadId: options.self.parentThreadId });
          const record = threads.get(id);
          if (!record) throw new Error(`no such thread ${id}`);
          return record.thread;
        },
        list: async (args?: { parentThreadId?: string; archived?: boolean }) =>
          args?.archived ? [...(options.archived ?? []), ...options.children] : options.children,
        getPluginMetadata: async (args: { threadId: string; pluginId?: string }) =>
          options.namespaces?.[args.pluginId ?? "editor"]?.get(args.threadId) ?? (args.pluginId === "initiatives" ? options.metadata?.get(args.threadId) : undefined) ?? {},
      },
      environments: {
        get: async (args: { environmentId: string }) => {
          const record = threads.get(args.environmentId);
          if (record?.environment) return record.environment;
          return { ...environment, id: args.environmentId, path: `/ws/${args.environmentId}` };
        },
      },
      plugins: {
        list: async () => ({
          plugins: options.plugins ?? (options.initiatives === null ? [] : [{ id: "initiatives", ...(options.initiatives ?? { enabled: true, status: "running" }) }]),
        }),
        callRpc: async (args: { pluginId: string }) => {
          options.rpcCalls?.push(args.pluginId);
          if (options.treeError) throw options.treeError;
          return options.tree;
        },
      },
    },
  });
  await plugin(bb);
  return harness;
}

test("T120 workspaces asks only the initiatives plugin and reads only its metadata namespace", async (t) => {
  const rpcCalls: string[] = [];
  const host = await workspacesHost({
    self: threadRow({ id: "thr_w1" }),
    children: [threadRow({ id: "thr_w1", title: "Worker" }), threadRow({ id: "thr_w2", title: "Other" })],
    threads: new Map([["thr_coord", { thread: makeThreadResponse({ id: "thr_coord" }) }]]),
    plugins: [{ id: "projects", enabled: true, status: "running" }, { id: "initiatives", enabled: true, status: "running" }],
    // A tag left only under the former namespace is not read.
    namespaces: {
      projects: new Map([["thr_w1", { worker: 3, role: "worker", projectId: "prj_a" }]]),
      initiatives: new Map([["thr_w2", { worker: 4, role: "worker", projectId: "prj_a" }]]),
    },
    treeError: new Error("Initiatives tree unavailable"),
    rpcCalls,
  });
  t.after(() => host.lifecycle.dispose());
  const result = rpcContract.workspaces.output.parse(await host.behavior.callRpc("workspaces", { threadId: "thr_w1" }));
  assert.deepEqual(rpcCalls, ["initiatives"]);
  assert.match(result.degraded ?? "", /Initiatives tree could not be read/);
  assert.equal(result.entries.find((entry) => entry.threadId === "thr_w1")?.workerRef, null);
  assert.equal(result.entries.find((entry) => entry.threadId === "thr_w2")?.workerRef, "W4");
});

test("T120 workspaces never asks a plugin still running as projects", async (t) => {
  const rpcCalls: string[] = [];
  const host = await workspacesHost({
    self: threadRow({ id: "thr_w1" }),
    children: [threadRow({ id: "thr_w1", title: "Worker" })],
    threads: new Map([["thr_coord", { thread: makeThreadResponse({ id: "thr_coord" }) }]]),
    plugins: [{ id: "projects", enabled: true, status: "running" }],
    rpcCalls,
  });
  t.after(() => host.lifecycle.dispose());
  const result = rpcContract.workspaces.output.parse(await host.behavior.callRpc("workspaces", { threadId: "thr_w1" }));
  assert.deepEqual(rpcCalls, []);
  assert.equal(result.degraded, null);
});

test("workspaces consumes the Projects tree for exact Initiative membership", async (t) => {
  const tree = {
    version: 1,
    projects: [{
      id: "proj_coord", name: "Initiative", objective: "", paused: false,
      coordinatorThreadId: "thr_coord", memberProjectIds: ["proj_self", "proj_other"],
      inFlight: 4, remaining: 1, opinions: 0, revisit: 0,
      nodes: [
        { threadId: "thr_coord", label: "Initiative", role: "coordinator", worker: null, parentWorker: null, state: "active", bbProjectId: "proj_coord" },
        { threadId: "thr_w7", label: "Fix clipping", role: "work", worker: "W7", parentWorker: null, state: "active", bbProjectId: "proj_self" },
        // Work belongs to a DIFFERENT member project — native self-project
        // filtering would lose it.
        { threadId: "thr_w8", label: "Cross member", role: "work", worker: "W8", parentWorker: null, state: "active", bbProjectId: "proj_other" },
        { threadId: "thr_w9", label: "Audit pass", role: "review", worker: "W9", parentWorker: null, state: "active", bbProjectId: "proj_self" },
        // Adopted member whose thread is NOT a native child of the
        // coordinator — only resolvable via the tree + threads.get.
        { threadId: "thr_adopted", label: "Adopted brief", role: "work", worker: "W10", parentWorker: null, state: "active", bbProjectId: "proj_coord" },
        { threadId: "thr_adhoc", label: "Side question", role: "adhoc", worker: null, parentWorker: null, state: "active", bbProjectId: "proj_self" },
        // Not yet spawned — no thread to inspect.
        { threadId: null, label: "Queued brief", role: "work", worker: "W11", parentWorker: null, state: "planned", bbProjectId: "proj_self" },
      ],
      retired: 0,
    }],
  };
  const harness = await workspacesHost({
    self: threadRow({ id: "thr_w7" }),
    children: [
      // Mutable native titles must NOT drive the picker label.
      threadRow({ id: "thr_w7", title: "renamed by a later turn" }),
      threadRow({ id: "thr_w8", projectId: "proj_other" }),
      threadRow({ id: "thr_w9" }),
      threadRow({ id: "thr_adhoc" }),
      // A native child absent from the tree is NOT an Initiative member.
      threadRow({ id: "thr_unrelated", title: "random child" }),
    ],
    threads: new Map([
      ["thr_coord", { thread: makeThreadResponse({ id: "thr_coord", environmentId: "env_coord" }) }],
      ["thr_adopted", { thread: makeThreadResponse({ id: "thr_adopted", environmentId: "env_adopted", archivedAt: null }) }],
    ]),
    tree,
  });
  t.after(() => harness.lifecycle.dispose());

  const result = rpcContract.workspaces.output.parse(
    await harness.behavior.callRpc("workspaces", { threadId: "thr_w7" }),
  );
  assert.equal(result.coordinatorThreadId, "thr_coord");
  assert.equal(result.named, true);
  assert.equal(result.degraded, null);
  const byId = new Map(result.entries.map((entry) => [entry.threadId, entry]));

  assert.equal(byId.get("thr_coord")?.role, "coordinator");
  assert.equal(byId.get("thr_coord")?.label, "Coordinator");

  // Tree label wins over the mutated native title.
  assert.equal(byId.get("thr_w7")?.label, "Fix clipping");
  assert.equal(byId.get("thr_w7")?.workerRef, "W7");

  // The other member project's worker survives.
  assert.equal(byId.get("thr_w8")?.workerRef, "W8");
  assert.equal(byId.get("thr_w8")?.bbProjectId, "proj_other");

  // Reviewer keeps its own role — not folded into "worker".
  assert.equal(byId.get("thr_w9")?.role, "review");
  assert.equal(byId.get("thr_w9")?.workerRef, "W9");

  // The adopted member is reachable even though it is not a native child.
  assert.equal(byId.get("thr_adopted")?.workerRef, "W10");
  assert.equal(byId.get("thr_adhoc")?.role, "adhoc");

  // Excluded: unrelated child, unspawned node.
  assert.equal(byId.has("thr_unrelated"), false);
  assert.equal(byId.has("thr_w11"), false);
});

test("workspaces falls back natively when Projects is absent and marks a transient tree failure", async (t) => {
  const children = [
    threadRow({ id: "thr_w1", title: "Renamed worker" }),
    threadRow({ id: "thr_loose", title: "Loose child" }),
  ];
  const metadata = new Map([
    ["thr_w1", { worker: 3, role: "review", projectId: "proj_self" }],
  ]);

  // Projects absent: children come from native discovery; per-thread tags
  // still name what they can.
  const absent = await workspacesHost({
    self: threadRow({ id: "thr_w1" }),
    children,
    threads: new Map([["thr_coord", { thread: makeThreadResponse({ id: "thr_coord" }) }]]),
    metadata,
    initiatives: null,
  });
  t.after(() => absent.lifecycle.dispose());
  const fallback = rpcContract.workspaces.output.parse(
    await absent.behavior.callRpc("workspaces", { threadId: "thr_w1" }),
  );
  assert.equal(fallback.degraded, null);
  assert.equal(fallback.named, true);
  const byId = new Map(fallback.entries.map((entry) => [entry.threadId, entry]));
  assert.equal(byId.get("thr_w1")?.workerRef, "W3");
  assert.equal(byId.get("thr_w1")?.role, "review");
  // The unrelated child remains listed under the honest native fallback.
  assert.equal(byId.get("thr_loose")?.role, "thread");

  // Projects running but the tree call fails: membership is unknown, so all
  // children list with native names AND the picker sees the failure marker.
  const failed = await workspacesHost({
    self: threadRow({ id: "thr_w1" }),
    children,
    threads: new Map([["thr_coord", { thread: makeThreadResponse({ id: "thr_coord" }) }]]),
    metadata,
    treeError: new Error("projects plugin restarting"),
  });
  t.after(() => failed.lifecycle.dispose());
  const degraded = rpcContract.workspaces.output.parse(
    await failed.behavior.callRpc("workspaces", { threadId: "thr_w1" }),
  );
  assert.match(degraded.degraded ?? "", /could not be read/);
  const degradedIds = new Set(degraded.entries.map((entry) => entry.threadId));
  assert.equal(degradedIds.has("thr_loose"), true);
  assert.equal(degradedIds.has("thr_w1"), true);
});

const modifiedEntry: DiffFiles["files"][number] = {
  path: "a.ts", previousPath: null, changeKind: "modified", origin: "tracked",
  binary: false, loadMode: "auto", additions: 1, deletions: 1,
};

/** BB's actual write preconditions: omitted = force, null = absent, string = CAS. */
async function fileWriteHost(initialContent: string | null, createDuringRead = false) {
  let disk = initialContent;
  const digest = () => disk === null ? null : createHash("sha256").update(disk).digest("hex");
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: {
      environments: { get: async () => environment },
      files: {
        read: async ({ path: filePath }) => {
          if (disk === null) {
            if (createDuringRead) disk = "another process created this";
            throw new Error("ENOENT: file does not exist");
          }
          return { path: filePath, content: disk, contentEncoding: "utf8", sha256: digest()!, sizeBytes: Buffer.byteLength(disk), mimeType: "text/plain" };
        },
        write: async ({ expectedSha256, content }) => {
          const currentSha256 = digest();
          if (expectedSha256 !== undefined && expectedSha256 !== currentSha256) {
            return { outcome: "conflict", currentSha256 };
          }
          disk = content;
          return { outcome: "written", sha256: digest()! };
        },
      },
    },
  });
  await plugin(bb);
  const source = { kind: "workspace" as const, threadId: null, environmentId: environment.id, projectId: environment.projectId };
  return { harness, source, content: () => disk, digest };
}

test("explicit overwrite omits the SDK hash while normal saves retain CAS", async (t) => {
  const host = await fileWriteHost("disk version");
  t.after(() => host.harness.lifecycle.dispose());
  const write = (content: string, expectedSha256: string | null) => host.harness.behavior.callRpc("write", {
    source: host.source, path: "a.ts", content, expectedSha256,
  });
  const originalHash = host.digest()!;
  const normal = rpcContract.write.output.parse(await write("normal save", originalHash));
  assert.equal(normal.outcome, "written");
  assert.equal(host.content(), "normal save");
  const stale = rpcContract.write.output.parse(await write("must not replace", originalHash));
  assert.equal(stale.outcome, "conflict");
  assert.equal(host.content(), "normal save");
  const forced = rpcContract.write.output.parse(await write("explicit overwrite", null));
  assert.equal(forced.outcome, "written");
  assert.equal(host.content(), "explicit overwrite");
  const calls = host.harness.inspection.sdk.callsTo("files.write");
  assert.equal((calls[0]?.[0] as { expectedSha256: string }).expectedSha256, originalHash);
  assert.equal(Object.hasOwn(calls[2]?.[0] as object, "expectedSha256"), false);
});

test("create writes only an absent file and preserves a file created after its check", async (t) => {
  const absent = await fileWriteHost(null);
  const raced = await fileWriteHost(null, true);
  t.after(() => absent.harness.lifecycle.dispose());
  t.after(() => raced.harness.lifecycle.dispose());
  assert.deepEqual(await absent.harness.behavior.callRpc("create", { source: absent.source, path: "new.txt", kind: "file" }), { path: "new.txt" });
  assert.equal(absent.content(), "");
  assert.equal((absent.harness.inspection.sdk.callsTo("files.write")[0]?.[0] as { expectedSha256: null }).expectedSha256, null);
  await assert.rejects(() => raced.harness.behavior.callRpc("create", { source: raced.source, path: "new.txt", kind: "file" }), /already exists/);
  assert.equal(raced.content(), "another process created this");
});

test("previewBase leases the workspace root on the file's host and refuses paths outside it", async (t) => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: {
      environments: { get: async () => environment },
      files: { createPreview: async () => ({ baseUrl: "/api/v1/files/preview/lease1", expiresAtMs: 1_000 }) },
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const source = { kind: "workspace", threadId: null, environmentId: environment.id, projectId: environment.projectId };
  const lease = rpcContract.previewBase.output.parse(await harness.behavior.callRpc("previewBase", { path: "docs/guide.md", source }));
  assert.deepEqual(lease, { baseUrl: "/api/v1/files/preview/lease1", expiresAtMs: 1_000 });
  const args = harness.inspection.sdk.callsTo("files.createPreview")[0]?.[0] as { rootPath: string; hostId?: string; ttlMs?: number };
  assert.equal(args.rootPath, "/workspace");
  assert.equal(args.hostId, "host_remote");
  assert.ok((args.ttlMs ?? 0) > 0);
  await assert.rejects(() => harness.behavior.callRpc("previewBase", { path: "../guide.md", source }), /cannot contain/);
});

type Status = Awaited<ReturnType<BbPluginApi["sdk"]["environments"]["status"]>>;

/** A workspace status with only the working-tree files that matter here. */
function statusWith(files: { path: string; status: "M" | "U" }[]): Extract<Status, { outcome: "available" }> {
  return {
    outcome: "available",
    workspace: {
      branch: { currentBranch: "feature", defaultBranch: "main" },
      checkout: { kind: "branch", branchName: "feature", headSha: "abcdef0123456789" },
      mergeBase: null,
      workingTree: {
        files: files.map((file) => ({ ...file, insertions: null, deletions: null })),
        state: "dirty_uncommitted", hasUncommittedChanges: true, insertions: 0, deletions: 0, lineStatsComplete: true,
      },
    },
  };
}

async function diffHost(options: {
  entry?: Partial<typeof modifiedEntry>;
  write?: BbPluginApi["sdk"]["files"]["write"];
  remove?: BbPluginApi["sdk"]["files"]["remove"];
  liveContent?: string;
  newContent?: string;
  oldContent?: string;
  truncated?: boolean;
  files?: DiffFiles["files"];
  mergeBaseRef?: string | null;
  status?: () => Promise<Status>;
  diffFile?: (query: { path: string; side: "old" | "new" }) => Promise<{ content: string; contentEncoding: "utf8" | "base64"; path: string; sizeBytes: number }>;
} = {}) {
  const entry = { ...modifiedEntry, ...options.entry };
  const newContent = options.newContent ?? "new\n";
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: {
      threads: { get: async () => makeThreadResponse({ environmentId: environment.id, projectId: environment.projectId }) },
      environments: {
        get: async () => environment,
        status: options.status ?? (async () => statusWith([{ path: entry.path, status: "M" }])),
        diffFiles: async () => ({
          outcome: "available", files: options.files ?? [entry], mergeBaseRef: options.mergeBaseRef === undefined ? "abcdef0123456789" : options.mergeBaseRef,
          initialPatches: [{ path: entry.path, patch: "", truncated: options.truncated ?? false }],
          shortstat: "1 file changed", truncated: false,
        }),
        diffFile: options.diffFile ?? (async ({ path: filePath, side }) => ({
          content: side === "old" ? options.oldContent ?? "old\n" : newContent,
          contentEncoding: "utf8", path: filePath, sizeBytes: 4,
        })),
      },
      files: {
        ...(options.write ? { write: options.write } : {}),
        ...(options.remove ? { remove: options.remove } : {}),
        read: async ({ path: filePath }) => ({
          path: filePath, content: options.liveContent ?? newContent, contentEncoding: "utf8",
          sha256: "live-hash", sizeBytes: 4, mimeType: "text/plain",
        }),
      },
    },
  });
  await plugin(bb);
  return { bb, harness };
}

test("diff writes use the workspace host and a live hash, not a snapshot hash", async (t) => {
  const { harness } = await diffHost();
  t.after(() => harness.lifecycle.dispose());
  const result = rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "uncommitted" }, path: "a.ts" }));
  assert.equal(result.kind, "text");
  assert.equal(result.editable, true);
  assert.equal(result.sha256, "live-hash");
  assert.equal(result.source.experimental_hostId, "host_remote");
  const calls = harness.inspection.sdk.callsTo("files.read");
  assert.deepEqual(calls[0]?.[0], { path: "/workspace/a.ts", rootPath: "/workspace", hostId: "host_remote" });
});

test("diff refuses editing when disk changed between snapshot and live read", async (t) => {
  const { harness } = await diffHost({ liveContent: "agent edit\n" });
  t.after(() => harness.lifecycle.dispose());
  const result = rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "uncommitted" }, path: "a.ts" }));
  assert.equal(result.kind, "text");
  assert.equal(result.editable, false);
  assert.equal(typeof result.reason, "string");
  assert.match(result.reason ?? "", /changed while loading/);
  assert.equal(result.newContent, "new\n");
});

test("historical comparisons never read a live file or expose a save hash", async (t) => {
  const { harness } = await diffHost();
  t.after(() => harness.lifecycle.dispose());
  const result = rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "commit", sha: "abcdef0" }, path: "a.ts" }));
  assert.equal(result.kind, "text");
  assert.equal(result.editable, false);
  assert.equal(result.sha256, null);
  assert.equal(harness.inspection.sdk.callsTo("files.read").length, 0);
  assert.equal(harness.inspection.sdk.callsTo("environments.status").length, 0);
});

test("branch_committed reads HEAD at the merge base and stays read-only", async (t) => {
  const { harness } = await diffHost();
  t.after(() => harness.lifecycle.dispose());
  const result = rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "branch_committed", mergeBaseBranch: "main" }, path: "a.ts" }));
  assert.equal(result.kind, "text");
  assert.equal(result.editable, false);
  assert.match(result.reason ?? "", /saved revision/);
  assert.equal(result.sha256, null);
  const calls = harness.inspection.sdk.callsTo("environments.diffFile").map((call) => call[0]);
  assert.deepEqual(calls, [
    { environmentId: "env_test", target: "branch_committed", mergeBaseRef: "abcdef0123456789", side: "old", path: "a.ts" },
    { environmentId: "env_test", target: "branch_committed", mergeBaseRef: "abcdef0123456789", side: "new", path: "a.ts" },
  ]);
  assert.equal(harness.inspection.sdk.callsTo("files.read").length, 0);
  assert.equal(harness.inspection.sdk.callsTo("environments.status").length, 0);
});

test("a branch comparison without a merge base explains itself instead of showing no changes", async (t) => {
  const { harness } = await diffHost({ files: [], mergeBaseRef: null });
  t.after(() => harness.lifecycle.dispose());
  for (const type of ["all", "branch_committed"] as const) {
    const list = rpcContract.diffList.output.parse(await harness.behavior.callRpc("diffList", { threadId: "thr_test", target: { type, mergeBaseBranch: "gone" } }));
    assert.deepEqual(list.files, []);
    assert.match(list.message ?? "", /no merge base with gone/);
    const read = rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type, mergeBaseBranch: "gone" }, path: "a.ts" }));
    assert.equal(read.kind, "unsupported");
    assert.match(read.reason, /no merge base with gone/);
  }
  const uncommitted = rpcContract.diffList.output.parse(await harness.behavior.callRpc("diffList", { threadId: "thr_test", target: { type: "uncommitted" } }));
  assert.equal(uncommitted.message, null);
  assert.equal(harness.inspection.sdk.callsTo("environments.diffFile").length, 0);
});

test("a truncated preview patch does not block loading the whole file", async (t) => {
  const { harness } = await diffHost({ truncated: true });
  t.after(() => harness.lifecycle.dispose());
  const result = rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "uncommitted" }, path: "a.ts" }));
  assert.equal(result.kind, "text");
  assert.equal(result.editable, true);
  assert.equal(result.oldContent, "old\n");
  assert.equal(result.newContent, "new\n");
});

test("a side that fails to read surfaces the daemon error without touching the working file", async (t) => {
  const { harness } = await diffHost({
    diffFile: async ({ path: filePath }) => { throw new Error(`Path "${filePath}" escapes read root`); },
  });
  t.after(() => harness.lifecycle.dispose());
  await assert.rejects(
    () => harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "uncommitted" }, path: "a.ts" }),
    /escapes read root/,
  );
  assert.equal(harness.inspection.sdk.callsTo("files.read").length, 0);
});

test("an unmerged working-tree file stays read-only even without markers", async (t) => {
  const { harness } = await diffHost({ status: async () => statusWith([{ path: "a.ts", status: "U" }]) });
  t.after(() => harness.lifecycle.dispose());
  const result = rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "uncommitted" }, path: "a.ts" }));
  assert.equal(result.kind, "text");
  assert.equal(result.editable, false);
  assert.match(result.reason ?? "", /merge conflict/);
  assert.equal(result.sha256, "live-hash");
  assert.deepEqual(harness.inspection.sdk.callsTo("environments.status")[0]?.[0], { environmentId: "env_test" });
});

test("another file's conflict does not block this one", async (t) => {
  const { harness } = await diffHost({ status: async () => statusWith([{ path: "other.ts", status: "U" }, { path: "a.ts", status: "M" }]) });
  t.after(() => harness.lifecycle.dispose());
  const result = rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "uncommitted" }, path: "a.ts" }));
  assert.equal(result.kind, "text");
  assert.equal(result.editable, true);
});

test("an unavailable or failing workspace status keeps the diff read-only with the cause", async (t) => {
  const cases: { status: () => Promise<Status>; reason: RegExp }[] = [
    { status: async () => ({ outcome: "unavailable", failure: { code: "unknown", message: "daemon offline", workspacePath: "/workspace" } }), reason: /daemon offline/ },
    { status: async () => ({ outcome: "not_applicable", reason: "non_git_environment", message: "not a git workspace" }), reason: /not a git workspace/ },
    { status: async () => { throw new Error("status timed out"); }, reason: /status timed out/ },
  ];
  for (const { status, reason } of cases) {
    const { harness } = await diffHost({ status });
    t.after(() => harness.lifecycle.dispose());
    const result = rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "uncommitted" }, path: "a.ts" }));
    assert.equal(result.kind, "text");
    assert.equal(result.editable, false);
    assert.match(result.reason ?? "", /Cannot confirm/);
    assert.match(result.reason ?? "", reason);
  }
});

test("new and deleted files preserve absent sides, including empty files", async (t) => {
  for (const changeKind of ["added", "deleted"] as const) {
    const { harness } = await diffHost({ entry: { changeKind }, newContent: "", oldContent: "" });
    t.after(() => harness.lifecycle.dispose());
    const result = rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "uncommitted" }, path: "a.ts" }));
    assert.equal(result.kind, "text");
    assert.equal(result.oldContent, changeKind === "added" ? null : "");
    assert.equal(result.newContent, changeKind === "deleted" ? null : "");
    assert.equal(result.editable, changeKind === "added");
    assert.equal(harness.inspection.sdk.callsTo("environments.diffFile").length, 1);
  }
});

test("renames read the old path at the comparison base", async (t) => {
  const { harness } = await diffHost({ entry: { changeKind: "renamed", previousPath: "before.ts" } });
  t.after(() => harness.lifecycle.dispose());
  await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "all" }, path: "a.ts" });
  const calls = harness.inspection.sdk.callsTo("environments.diffFile");
  assert.deepEqual(calls[0]?.[0], { environmentId: "env_test", target: "all", mergeBaseRef: "abcdef0123456789", side: "old", path: "before.ts" });
  assert.deepEqual(harness.inspection.sdk.callsTo("environments.diffFiles")[0]?.[0], { environmentId: "env_test", target: "all", mergeBaseBranch: "main" });
});

test("binary and oversized comparisons never become editable whole documents", async (t) => {
  for (const options of [{ entry: { binary: true } }, { entry: { loadMode: "too_large" as const } }]) {
    const { harness } = await diffHost(options);
    t.after(() => harness.lifecycle.dispose());
    const result = rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "uncommitted" }, path: "a.ts" }));
    assert.equal(result.kind, "unsupported");
    assert.equal(harness.inspection.sdk.callsTo("files.read").length, 0);
    assert.equal(harness.inspection.sdk.callsTo("environments.diffFile").length, 0);
  }
});

test("diff access requires a current changed path and rejects traversal", async (t) => {
  const { harness } = await diffHost({ files: [] });
  t.after(() => harness.lifecycle.dispose());
  const input = { threadId: "thr_test", target: { type: "uncommitted" }, path: "a.ts" };
  assert.equal(rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", input)).kind, "unsupported");
  await assert.rejects(() => harness.behavior.callRpc("diffRead", { ...input, path: "../outside" }), /cannot contain/);
  await assert.rejects(() => harness.behavior.callRpc("diffRead", { ...input, target: { type: "commit", sha: "--all" } }));
  assert.equal(harness.inspection.sdk.callsTo("files.read").length, 0);
});

test("unresolved conflict contents stay read-only with LF and CRLF", async (t) => {
  for (const newline of ["\n", "\r\n"]) {
    const { harness } = await diffHost({ newContent: ["<<<<<<< HEAD", "ours", "=======", "theirs", ">>>>>>> topic", ""].join(newline) });
    t.after(() => harness.lifecycle.dispose());
    const result = rpcContract.diffRead.output.parse(await harness.behavior.callRpc("diffRead", { threadId: "thr_test", target: { type: "uncommitted" }, path: "a.ts" }));
    assert.equal(result.kind, "text");
    assert.equal(result.editable, false);
    assert.equal(typeof result.reason, "string");
    assert.match(result.reason ?? "", /merge conflict/);
  }
});

test("commit menu returns every branch commit newest first and uses the selected base", async (t) => {
  const status = statusWith([]);
  status.workspace.mergeBase = {
    aheadCount: 13, behindCount: 0, baseRef: "abcdef0", mergeBaseBranch: "release/next",
    hasCommittedUnmergedChanges: true, files: [], insertions: 1, deletions: 0, lineStatsComplete: true,
    commits: Array.from({ length: 13 }, (_, i) => ({
      sha: String(i).padStart(40, "0"), shortSha: String(i), subject: `Commit ${i}`,
      authorName: "Author", authoredAt: 13 - i,
    })),
  };
  const { harness } = await diffHost({ status: async () => status });
  t.after(() => harness.lifecycle.dispose());
  const result = rpcContract.diffCommits.output.parse(await harness.behavior.callRpc("diffCommits", {
    threadId: "thr_test", target: { type: "branch_committed", mergeBaseBranch: "release/next" },
  }));
  assert.equal(result.commits.length, 13);
  assert.equal(result.commits[0]?.subject, "Commit 12");
  assert.equal(result.commits[12]?.subject, "Commit 0");
  assert.equal(result.baseBranch, "release/next");
  assert.equal(result.message, null);
  assert.deepEqual(harness.inspection.sdk.callsTo("environments.status")[0]?.[0], {
    environmentId: "env_test", mergeBaseBranch: "release/next",
  });
  assert.equal(harness.inspection.sdk.callsTo("environments.diffFiles").length, 0);
  assert.equal(harness.inspection.sdk.callsTo("files.read").length, 0);
});

test("commit menu distinguishes no base, no commits, and an unavailable workspace", async (t) => {
  for (const status of [
    statusWith([]),
    { outcome: "not_applicable", message: "Not a Git workspace" } as Status,
  ]) {
    const { harness } = await diffHost({ status: async () => status });
    t.after(() => harness.lifecycle.dispose());
    const result = rpcContract.diffCommits.output.parse(await harness.behavior.callRpc("diffCommits", {
      threadId: "thr_test", target: { type: "uncommitted" },
    }));
    assert.deepEqual(result.commits, []);
    assert.ok(result.message);
    assert.equal(result.baseBranch, "main");
  }
  const status = statusWith([]);
  status.workspace.mergeBase = {
    aheadCount: 0, behindCount: 0, baseRef: "abcdef0", mergeBaseBranch: "main", commits: [],
    hasCommittedUnmergedChanges: false, files: [], insertions: 0, deletions: 0, lineStatsComplete: true,
  };
  const { harness } = await diffHost({ status: async () => status });
  t.after(() => harness.lifecycle.dispose());
  const result = rpcContract.diffCommits.output.parse(await harness.behavior.callRpc("diffCommits", {
    threadId: "thr_test", target: { type: "commit", sha: "abcdef0" },
  }));
  assert.deepEqual(result.commits, []);
  assert.equal(result.message, null);
});

const baselineHash = createHash("sha256").update("old\n").digest("hex");
const revertInput = { threadId: "thr_test", target: { type: "uncommitted" }, path: "a.ts",
  expectedSha256: "live-hash", expectedBaselineSha256: baselineHash, confirmDelete: false };

test("file revert writes the baseline with CAS and preserves host confinement", async (t) => {
  const { harness } = await diffHost({ write: async (args) => {
    assert.equal(args.content, "old\n"); assert.equal(args.expectedSha256, "live-hash");
    assert.equal(args.hostId, "host_remote"); assert.equal(args.rootPath, "/workspace");
    return { outcome: "written", sha256: baselineHash, sizeBytes: 4 };
  } });
  t.after(() => harness.lifecycle.dispose());
  const result = rpcContract.diffRevert.output.parse(await harness.behavior.callRpc("diffRevert", revertInput));
  assert.equal(result.kind, "written");
});

test("file revert refuses stale files, changed baselines, snapshots and conflicts", async (t) => {
  const { harness } = await diffHost(); t.after(() => harness.lifecycle.dispose());
  for (const input of [
    { ...revertInput, expectedSha256: "outdated" },
    { ...revertInput, expectedBaselineSha256: "outdated" },
    { ...revertInput, target: { type: "commit", sha: "abcdef0" } },
    { ...revertInput, path: "../a.ts" },
  ]) await assert.rejects(() => harness.behavior.callRpc("diffRevert", input));
  assert.equal(harness.inspection.sdk.callsTo("files.write").length, 0);
  assert.equal(harness.inspection.sdk.callsTo("files.remove").length, 0);
  const conflict = await diffHost({ status: async () => statusWith([{ path: "a.ts", status: "U" }]) });
  t.after(() => conflict.harness.lifecycle.dispose());
  await assert.rejects(() => conflict.harness.behavior.callRpc("diffRevert", revertInput), /conflict/);
});

test("restore creates only an absent file and refuses a concurrent creation", async (t) => {
  let exists = false;
  const { harness } = await diffHost({ entry: { changeKind: "deleted" }, write: async (args) => {
    assert.equal(args.expectedSha256, null);
    if (exists) return { outcome: "conflict", currentSha256: "concurrent" };
    exists = true; return { outcome: "written", sha256: baselineHash, sizeBytes: 4 };
  } });
  t.after(() => harness.lifecycle.dispose());
  const input = { ...revertInput, expectedSha256: null };
  await harness.behavior.callRpc("diffRevert", input);
  await assert.rejects(() => harness.behavior.callRpc("diffRevert", input), /file changed/);
});

test("deleting a new file requires confirmation and never removes recursively", async (t) => {
  const { harness } = await diffHost({ entry: { changeKind: "added", origin: "untracked" }, remove: async () => ({ ok: true }) });
  t.after(() => harness.lifecycle.dispose());
  const input = { ...revertInput, expectedBaselineSha256: null };
  await assert.rejects(() => harness.behavior.callRpc("diffRevert", input), /Confirm deletion/);
  assert.equal(harness.inspection.sdk.callsTo("files.remove").length, 0);
  await harness.behavior.callRpc("diffRevert", { ...input, confirmDelete: true });
  assert.deepEqual(harness.inspection.sdk.callsTo("files.remove")[0]?.[0], {
    path: "/workspace/a.ts", rootPath: "/workspace", hostId: "host_remote", recursive: false,
  });
});

test("watch registers the workspace root on its host, relays changes with sequence numbers, and stops when unwatched", async (t) => {
  const hostCalls: { method: string; input: unknown; hostId: string }[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: { environments: { get: async () => environment } },
    experimental_callHostRpc: async (call) => {
      hostCalls.push(call);
      const roots = (call.input as { roots: string[] }).roots;
      return { watching: roots.filter((root) => root !== "/broken"), failed: roots.filter((root) => root === "/broken").map((rootPath) => ({ rootPath, message: "no watcher" })) };
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const source = { kind: "workspace", threadId: null, environmentId: environment.id, projectId: environment.projectId };
  const first = rpcContract.watch.output.parse(await harness.behavior.callRpc("watch", { source, clientId: "page-1" }));
  assert.equal(typeof first.root, "string");
  assert.ok(first.ttlMs > 0);
  assert.deepEqual(hostCalls, [{ method: "syncWatches", input: { roots: ["/workspace"] }, hostId: "host_remote" }]);

  // A second page on the same root shares the watch; no new host call.
  const second = rpcContract.watch.output.parse(await harness.behavior.callRpc("watch", { source, clientId: "page-2" }));
  assert.equal(second.root, first.root);
  assert.equal(hostCalls.length, 1);

  await harness.behavior.experimental_emitHostSignal("host_remote", "changed", {
    rootPath: "/workspace", kind: "changed",
    paths: [{ path: "src/a.ts", type: "update" }],
  });
  await harness.behavior.experimental_emitHostSignal("host_remote", "changed", { rootPath: "/workspace", kind: "rescan", paths: [] });
  await harness.behavior.experimental_emitHostSignal("host_remote", "changed", { rootPath: "/unknown", kind: "rescan", paths: [] });
  assert.deepEqual(harness.inspection.realtimeSignals.map((signal) => [signal.channel, signal.payload]), [
    ["files-changed", { root: first.root, kind: "changed", changes: [{ path: "src/a.ts", type: "update" }], seq: 1 }],
    ["files-changed", { root: first.root, kind: "rescan", changes: [], seq: 2 }],
  ]);

  // The worker died: open files reload, and the watch is asked for again.
  await harness.behavior.experimental_emitHostWorkerExit("host_remote");
  assert.equal((harness.inspection.realtimeSignals.at(-1)?.payload as { kind: string }).kind, "rescan");
  assert.deepEqual(hostCalls.at(-1)?.input, { roots: ["/workspace"] });

  await harness.behavior.callRpc("unwatch", { source, clientId: "page-1" });
  assert.deepEqual(hostCalls.at(-1)?.input, { roots: ["/workspace"] }, "one page left: the watch stays");
  const callsBefore = hostCalls.length;
  await harness.behavior.callRpc("unwatch", { source, clientId: "page-2" });
  assert.deepEqual(hostCalls.at(-1)?.input, { roots: [] });
  assert.equal(hostCalls.length, callsBefore + 1);
});

test("watch reports no root when the host cannot watch, and keeps the registration for a later host", async (t) => {
  let online = false;
  const hostCalls: unknown[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: { environments: { get: async () => environment } },
    experimental_callHostRpc: async (call) => {
      if (!online) throw new Error("host offline");
      hostCalls.push(call.input);
      return { watching: (call.input as { roots: string[] }).roots, failed: [] };
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const source = { kind: "workspace", threadId: null, environmentId: environment.id, projectId: environment.projectId };
  const result = rpcContract.watch.output.parse(await harness.behavior.callRpc("watch", { source, clientId: "page-1" }));
  assert.equal(result.root, null);
  // The host comes back: its worker start re-syncs the roots still registered.
  online = true;
  await harness.behavior.experimental_emitHostWorkerExit("host_remote");
  assert.deepEqual(hostCalls.at(-1), { roots: ["/workspace"] });
});

test("read refuses binary and oversized files without handing back content", async (t) => {
  const oversized = 9 * 1024 * 1024;
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: {
      environments: { get: async () => environment },
      system: { config: async () => ({ primaryHostId: "host_remote", dataDir: "/tmp/editor-test" }) },
      files: {
        read: async ({ path: filePath }) => {
          if (filePath.endsWith("blob.bin")) {
            return { path: filePath, content: "AAEC", contentEncoding: "base64" as const, sha256: "h", sizeBytes: 3, mimeType: "application/octet-stream" };
          }
          if (filePath.endsWith("huge.log")) {
            return { path: filePath, content: "x", contentEncoding: "utf8" as const, sha256: "h", sizeBytes: oversized, mimeType: "text/plain" };
          }
          if (filePath.endsWith("gone.txt")) throw new Error("ENOENT: file does not exist");
          return { path: filePath, content: "text", contentEncoding: "utf8" as const, sha256: "h", sizeBytes: 4, mimeType: "text/plain" };
        },
      },
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const source = { kind: "workspace" as const, threadId: null, environmentId: environment.id, projectId: environment.projectId };
  assert.deepEqual(await harness.behavior.callRpc("read", { path: "blob.bin", source }), {
    kind: "unsupported",
    reason: "This file is not text",
  });
  assert.deepEqual(await harness.behavior.callRpc("read", { path: "huge.log", source }), {
    kind: "unsupported",
    reason: "This file is too large to edit (9 MB)",
  });
  // A missing file is a thrown error, not a silent empty document.
  await assert.rejects(harness.behavior.callRpc("read", { path: "gone.txt", source }), /ENOENT|does not exist/);
});

test("clientLog forwards browser events to the plugin log without content", async (t) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "editor" });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const before = harness.inspection.logEntries.length;
  await harness.behavior.callRpc("clientLog", {
    level: "error",
    event: "crash",
    fields: { phase: "editor", path: "a.ts", bytes: 1024, host: null },
  });
  const entries = harness.inspection.logEntries.slice(before);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].level, "error");
  const line = entries[0].message;
  assert.match(line, /crash/);
  assert.match(line, /a\.ts/);
  // The contract refuses oversized values: file content cannot ride along.
  await assert.rejects(
    harness.behavior.callRpc("clientLog", { level: "error", event: "crash", fields: { content: "x".repeat(600) } }),
  );
});

test("watch sync includes a second workspace registered while the first call is pending", async t => {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const firstCall = new Promise<void>(resolve => { started = resolve; });
  const calls: string[][] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: { environments: { get: async ({ environmentId }) => ({ ...environment, path: "/" + environmentId }) } },
    experimental_callHostRpc: async call => {
      const { roots } = call.input as { roots: string[] };
      calls.push(roots);
      if (calls.length === 1) {
        started();
        await gate;
      }
      return { watching: roots, failed: [] };
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const watch = (environmentId: string) => harness.behavior.callRpc("watch", {
    source: { kind: "workspace", threadId: null, environmentId, projectId: null }, clientId: "page",
  });
  const a = watch("a");
  await firstCall;
  const b = watch("b");
  await new Promise(resolve => setImmediate(resolve));
  release();
  for (const result of await Promise.all([a, b])) assert.ok(rpcContract.watch.output.parse(result).root);
  assert.deepEqual(calls, [["/a"], ["/a", "/b"]]);
});

test("create, rename and remove send symlinked paths with the workspace as the SDK confinement root", async t => {
  const temp = mkdtempSync(path.join(tmpdir(), "editor-containment-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, "workspace");
  mkdirSync(root);
  symlinkSync(temp, path.join(root, "link"));
  // The host SDK checks the real path against the supplied root. Model its
  // check without performing a destructive operation, even on regression.
  function check(rootPath: string | undefined, target: string) {
    assert.equal(rootPath, root);
    if (path.relative(root, realpathSync(path.dirname(target))).startsWith("..")) throw new Error("symlink leaves workspace");
  }
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: {
      environments: { get: async () => ({ ...environment, path: root }) },
      files: {
        read: async () => { throw new Error("ENOENT"); },
        write: async args => { check(args.rootPath, args.path); throw new Error("unexpected write"); },
        mkdir: async args => { check(args.rootPath, args.path); throw new Error("unexpected mkdir"); },
        move: async args => { check(args.rootPath, args.sourcePath); check(args.rootPath, args.destinationPath); throw new Error("unexpected move"); },
        remove: async args => { check(args.rootPath, args.path); throw new Error("unexpected remove"); },
      },
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const source = { kind: "workspace", threadId: null, environmentId: environment.id, projectId: environment.projectId };
  const linked = { source, path: "link/file" };
  for (const kind of ["file", "directory"]) {
    await assert.rejects(() => harness.behavior.callRpc("create", { ...linked, kind }), /symlink leaves workspace/);
  }
  await assert.rejects(() => harness.behavior.callRpc("rename", { ...linked, newPath: "local" }), /symlink leaves workspace/);
  await assert.rejects(() => harness.behavior.callRpc("rename", { source, path: "local", newPath: linked.path }), /symlink leaves workspace/);
  await assert.rejects(() => harness.behavior.callRpc("remove", { ...linked, kind: "file" }), /symlink leaves workspace/);
});

test("host file operations require a workspace on the file's host", async t => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "editor",
    sdk: { environments: { get: async ({ environmentId }) => ({
      ...environment, path: environmentId === "no_path" ? null : "/workspace",
    }) } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  for (const [environmentId, experimental_hostId] of [[null, "host_remote"], ["no_path", "host_remote"], [environment.id, "host_other"]]) {
    const source = { kind: "host", threadId: null, projectId: null, environmentId, experimental_hostId };
    const input = { source, path: "/workspace/file.txt" };
    await assert.rejects(() => harness.behavior.callRpc("read", input), /workspace/);
    await assert.rejects(() => harness.behavior.callRpc("write", { ...input, content: "x", expectedSha256: null }), /workspace/);
    await assert.rejects(() => harness.behavior.callRpc("previewBase", input), /workspace/);
  }
  for (const method of ["files.read", "files.write", "files.createPreview"]) {
    assert.equal(harness.inspection.sdk.callsTo(method).length, 0);
  }
});
