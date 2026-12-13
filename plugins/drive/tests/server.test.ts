import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import plugin from "../server";
import type { DriveFile, DriveList, DriveSave } from "../shared/contract";

// Thread families: root ← child ← grand; a two-thread cycle; a child whose parent is gone;
// a chain deeper than the walk's cap; a thread without a project.
const THREADS: Record<string, { parent: string | null; project: string | null }> = {
  root: { parent: null, project: "prj_a" },
  child: { parent: "root", project: "prj_a" },
  grand: { parent: "child", project: "prj_a" },
  loopA: { parent: "loopB", project: "prj_a" },
  loopB: { parent: "loopA", project: "prj_a" },
  orphan: { parent: "deleted", project: "prj_b" },
  solo: { parent: null, project: null },
};
for (let i = 0; i <= 30; i++) THREADS[`deep${i}`] = { parent: i ? `deep${i - 1}` : null, project: "prj_a" };

let dataDir: string;
let host: ReturnType<typeof createFakePluginHost>;
let gets: string[];

beforeEach(async () => {
  dataDir = fs.mkdtempSync(join(tmpdir(), "drive-test-"));
  gets = [];
  host = createFakePluginHost({
    pluginId: "drive",
    dataDir,
    sdk: {
      projects: { list: async () => [{ id: "prj_a", name: "Market", sources: [] }] },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          gets.push(threadId);
          const t = THREADS[threadId];
          if (!t) throw new Error(`thread ${threadId} not found`);
          return makeThreadResponse({ id: threadId, parentThreadId: t.parent, projectId: t.project as string });
        },
      },
    },
  });
  await plugin(host.bb);
});
afterEach(async () => {
  await host.harness.lifecycle.dispose().catch(() => {});
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const rpc = <T>(method: string, input: unknown) => host.harness.behavior.callRpc(method, input) as Promise<T>;
const threadDrive = (id: string) => join(dataDir, "thread-storage", id);
const projectDrive = (id: string) => join(dataDir, "project-drives", id);

describe("scopes", () => {
  it("a child and a grandchild share their root thread's storage folder", async () => {
    for (const threadId of ["root", "child", "grand"])
      expect(await rpc("resolveScopes", { threadId })).toEqual({
        rootThreadId: "root",
        threadPath: threadDrive("root"),
        projectId: "prj_a",
        projectName: "Market",
        isCrossRepoProject: false,
        projectPath: projectDrive("prj_a"),
      });
  });

  it("stops at a cycle, a missing parent and the depth cap", async () => {
    const loop = await rpc<{ rootThreadId: string }>("resolveScopes", { threadId: "loopA" });
    expect(["loopA", "loopB"]).toContain(loop.rootThreadId);
    expect((await rpc<{ rootThreadId: string }>("resolveScopes", { threadId: "orphan" })).rootThreadId).toBe("orphan");
    // 20 hops up from deep30 is deep10, not deep0.
    expect((await rpc<{ rootThreadId: string }>("resolveScopes", { threadId: "deep30" })).rootThreadId).toBe("deep10");
  });

  it("caches a walk for every thread on the way, so a sibling resolves without reading", async () => {
    await rpc("resolveScopes", { threadId: "grand" });
    expect(gets).toEqual(["grand", "child", "root"]);
    gets.length = 0;
    await rpc("list", { threadId: "child", scope: "thread" });
    await rpc("list", { threadId: "root", scope: "thread" });
    expect(gets).toEqual([]);
  });

  it("an unknown thread is refused, not a server fault", async () => {
    await expect(rpc("list", { threadId: "nope", scope: "thread" })).rejects.toThrow(/Unknown thread/);
    const res = await host.harness.behavior.fetchHttp("GET", "/raw?threadId=..%2Fx&scope=thread&path=a.png");
    expect(res.status).toBe(404);
  });

  it("a thread without a project has no Project Drive", async () => {
    expect(await rpc("resolveScopes", { threadId: "solo" })).toMatchObject({ projectId: null, projectPath: null });
    await expect(rpc("list", { threadId: "solo", scope: "project" })).rejects.toThrow(/no project/);
  });

  it("writes in one scope never show in the other", async () => {
    await rpc("save", { threadId: "grand", scope: "thread", path: "plan.md", text: "# Plan\n", base: null });
    await rpc("save", { threadId: "child", scope: "project", path: "docs/decisions.md", text: "# Decisions\n", base: null });
    expect(fs.readFileSync(join(threadDrive("root"), "plan.md"), "utf8")).toBe("# Plan\n");
    expect(fs.readFileSync(join(projectDrive("prj_a"), "docs/decisions.md"), "utf8")).toBe("# Decisions\n");
    const thread = await rpc<DriveList>("list", { threadId: "root", scope: "thread" });
    const project = await rpc<DriveList>("list", { threadId: "root", scope: "project" });
    expect(thread.entries.map((e) => [e.path, e.title])).toEqual([["plan.md", "Plan"]]);
    expect(project.entries.map((e) => [e.path, e.kind, e.title])).toEqual([
      ["docs", "dir", null],
      ["docs/decisions.md", "file", "Decisions"],
    ]);
    expect(project.rootPath).toBe(projectDrive("prj_a"));
  });
});

describe("path safety", () => {
  it.each(["../x.md", "/etc/passwd", "a/../../x.md", "a//b.md", "./a.md", "a\\b.md", ".drive-tmp-1"])(
    "refuses %s",
    async (path) => {
      await expect(rpc("save", { threadId: "root", scope: "thread", path, text: "x", base: null })).rejects.toThrow(
        /not a path inside the drive/,
      );
      await expect(rpc("read", { threadId: "root", scope: "thread", path })).rejects.toThrow(/not a path inside the drive/);
    },
  );

  it("refuses a symlink that leads outside, and hides it from the listing", async () => {
    const outside = fs.mkdtempSync(join(tmpdir(), "drive-outside-"));
    try {
      fs.writeFileSync(join(outside, "secret.txt"), "secret");
      fs.mkdirSync(threadDrive("root"), { recursive: true });
      fs.symlinkSync(outside, join(threadDrive("root"), "escape"));
      fs.symlinkSync(join(outside, "secret.txt"), join(threadDrive("root"), "secret.txt"));
      await expect(rpc("read", { threadId: "root", scope: "thread", path: "escape/secret.txt" })).rejects.toThrow(/outside/);
      await expect(rpc("read", { threadId: "root", scope: "thread", path: "secret.txt" })).rejects.toThrow(/outside/);
      await expect(
        rpc("save", { threadId: "root", scope: "thread", path: "escape/new.md", text: "x", base: null }),
      ).rejects.toThrow(/outside/);
      expect((await rpc<DriveList>("list", { threadId: "root", scope: "thread" })).entries).toEqual([]);
      expect(fs.readdirSync(outside)).toEqual(["secret.txt"]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a save can't probe what exists outside through a link", async () => {
    const outside = fs.mkdtempSync(join(tmpdir(), "drive-outside-"));
    try {
      fs.mkdirSync(join(outside, "dir"));
      fs.writeFileSync(join(outside, "file"), "x");
      fs.mkdirSync(threadDrive("root"), { recursive: true });
      fs.symlinkSync(outside, join(threadDrive("root"), "escape"));
      // Missing, folder and file outside all answer the same refusal.
      for (const path of ["escape/missing", "escape/dir", "escape/file"])
        await expect(rpc("save", { threadId: "root", scope: "thread", path, text: "x", base: "v1" })).rejects.toThrow(
          /leads outside the drive/,
        );
      fs.symlinkSync(join(dataDir, "nowhere"), join(threadDrive("root"), "broken"));
      await expect(
        rpc("save", { threadId: "root", scope: "thread", path: "broken/a.md", text: "x", base: null }),
      ).rejects.toThrow(/broken link/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses to create a name the tab would hide, anywhere in the path, creating nothing", async () => {
    for (const path of [".notes", "a/.cache", ".secret/plan.md", "docs/Thumbs.db"])
      await expect(rpc("save", { threadId: "root", scope: "thread", path, text: "x", base: null })).rejects.toThrow(
        /hidden names/,
      );
    await expect(
      rpc("change", { threadId: "root", scope: "thread", change: { kind: "mkdir", path: ".secret/sub" } }),
    ).rejects.toThrow(/hidden names/);
    await expect(
      rpc("change", { threadId: "root", scope: "thread", change: { kind: "mkdir", path: "../escape" } }),
    ).rejects.toThrow(/not a path inside/);
    expect(fs.existsSync(threadDrive("root"))).toBe(false);
  });

  it("refuses a FIFO without hanging", async () => {
    fs.mkdirSync(threadDrive("root"), { recursive: true });
    const { execFileSync } = await import("node:child_process");
    execFileSync("mkfifo", [join(threadDrive("root"), "pipe")]);
    await expect(rpc("read", { threadId: "root", scope: "thread", path: "pipe" })).rejects.toThrow(/not a file/);
  });

  it("refuses a drive folder that is itself a link", async () => {
    const elsewhere = fs.mkdtempSync(join(tmpdir(), "drive-elsewhere-"));
    try {
      fs.mkdirSync(join(dataDir, "thread-storage"), { recursive: true });
      fs.symlinkSync(elsewhere, threadDrive("root"));
      await expect(rpc("list", { threadId: "root", scope: "thread" })).rejects.toThrow(/link/);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("hides dotfiles and OS junk", async () => {
    fs.mkdirSync(threadDrive("root"), { recursive: true });
    for (const name of [".DS_Store", ".hidden", "Thumbs.db", "kept.txt"]) fs.writeFileSync(join(threadDrive("root"), name), "x");
    const list = await rpc<DriveList>("list", { threadId: "root", scope: "thread" });
    expect(list.entries.map((e) => e.path)).toEqual(["kept.txt"]);
  });
});

describe("reads and saves", () => {
  it("reads text, images and binary files by kind", async () => {
    const root = threadDrive("root");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(join(root, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    fs.writeFileSync(join(root, "blob.bin"), Buffer.from([1, 0, 2, 0]));
    fs.writeFileSync(join(root, "big.log"), "x".repeat(2 * 1024 * 1024 + 1));
    const read = (path: string) => rpc<DriveFile>("read", { threadId: "child", scope: "thread", path });
    expect(await read("a.ts")).toMatchObject({ kind: "text", mimeType: "text/plain", text: "export const a = 1;\n" });
    expect(await read("shot.png")).toMatchObject({ kind: "image", mimeType: "image/png", text: null, size: 7 });
    expect(await read("blob.bin")).toMatchObject({ kind: "binary", text: null });
    expect(await read("big.log")).toMatchObject({ kind: "text", text: null, size: 2 * 1024 * 1024 + 1 });
  });

  it("saves only over the version it started from", async () => {
    const save = (text: string, base: string | null) =>
      rpc<DriveSave>("save", { threadId: "child", scope: "thread", path: "notes/plan.md", text, base });
    const first = await save("v1", null);
    if (!("saved" in first)) throw new Error("expected a save");
    // A new file where one exists is a conflict, carrying what is there.
    expect(await save("other", null)).toEqual({ conflict: first.saved });
    // An agent writes meanwhile: the stale save is refused and nothing is overwritten.
    fs.writeFileSync(join(threadDrive("root"), "notes/plan.md"), "agent's v2");
    const stale = await save("mine", first.saved.version);
    expect("conflict" in stale && stale.conflict?.text).toBe("agent's v2");
    expect(fs.readFileSync(join(threadDrive("root"), "notes/plan.md"), "utf8")).toBe("agent's v2");
    // Saving over the current version wins.
    const current = (stale as { conflict: DriveFile }).conflict;
    const second = await save("mine", current.version);
    expect("saved" in second && second.saved.text).toBe("mine");
    // A file deleted meanwhile is a conflict with nothing.
    fs.rmSync(join(threadDrive("root"), "notes/plan.md"));
    expect(await save("again", current.version)).toEqual({ conflict: null });
    // No temp files are left behind.
    expect(fs.readdirSync(join(threadDrive("root"), "notes"))).toEqual([]);
  });

  it("creates folders, uploads, moves and deletes", async () => {
    const change = (c: unknown) => rpc("change", { threadId: "root", scope: "project", change: c });
    await change({ kind: "mkdir", path: "designs" });
    await expect(change({ kind: "mkdir", path: "designs" })).rejects.toThrow(/already exists/);
    const base64 = Buffer.from("png-bytes").toString("base64");
    await change({ kind: "upload", path: "designs/a.png", base64, replace: false });
    await expect(change({ kind: "upload", path: "designs/a.png", base64, replace: false })).rejects.toThrow(/already exists/);
    await change({ kind: "upload", path: "designs/a.png", base64: Buffer.from("v2").toString("base64"), replace: true });
    expect(fs.readFileSync(join(projectDrive("prj_a"), "designs/a.png"), "utf8")).toBe("v2");
    await expect(change({ kind: "move", from: "designs", to: "designs/inner" })).rejects.toThrow(/into itself/);
    await change({ kind: "move", from: "designs/a.png", to: "archive/a.png" });
    expect(fs.existsSync(join(projectDrive("prj_a"), "archive/a.png"))).toBe(true);
    await change({ kind: "delete", path: "archive" });
    await expect(change({ kind: "delete", path: "archive" })).rejects.toThrow(/not in the drive/);
    const list = await rpc<DriveList>("list", { threadId: "root", scope: "project" });
    expect(list.entries.map((e) => e.path)).toEqual(["designs"]);
  });
});

describe("raw file route", () => {
  const raw = (query: Record<string, string>) =>
    host.harness.behavior.fetchHttp("GET", `/raw?${new URLSearchParams(query)}`);

  it("serves an image inline with its type, and as an attachment on download", async () => {
    fs.mkdirSync(threadDrive("root"), { recursive: true });
    fs.writeFileSync(join(threadDrive("root"), "shot.png"), Buffer.from([1, 2, 3]));
    fs.writeFileSync(join(threadDrive("root"), "logo.svg"), "<svg/>");
    const inline = await raw({ threadId: "grand", scope: "thread", path: "shot.png" });
    expect(inline.status).toBe(200);
    expect(inline.headers.get("content-type")).toBe("image/png");
    expect(inline.headers.get("content-disposition")).toMatch(/^inline/);
    expect(new Uint8Array(await inline.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    const svg = await raw({ threadId: "root", scope: "thread", path: "logo.svg" });
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");
    const download = await raw({ threadId: "root", scope: "thread", path: "shot.png", download: "1" });
    expect(download.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''shot.png");
  });

  it("serves anything else only as a download", async () => {
    fs.mkdirSync(threadDrive("root"), { recursive: true });
    fs.writeFileSync(join(threadDrive("root"), "page.html"), "<script>alert(1)</script>");
    const res = await raw({ threadId: "root", scope: "thread", path: "page.html" });
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
  });

  it("refuses a path outside the drive or a bad scope", async () => {
    expect((await raw({ threadId: "root", scope: "thread", path: "../../etc/passwd" })).status).toBe(404);
    expect((await raw({ threadId: "root", scope: "other", path: "a.png" })).status).toBe(404);
  });
});

describe("agent instructions", () => {
  const configure = (thread: { id: string; parentThreadId: string | null }, projectId = "prj_a") =>
    host.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread, project: { id: projectId } }),
    );

  it("names both drives and lists their top level, capped", async () => {
    fs.mkdirSync(join(threadDrive("root"), "notes"), { recursive: true });
    fs.writeFileSync(join(threadDrive("root"), "handoff.md"), "x");
    fs.writeFileSync(join(threadDrive("root"), ".DS_Store"), "x");
    fs.mkdirSync(projectDrive("prj_a"), { recursive: true });
    for (let i = 0; i < 30; i++) fs.writeFileSync(join(projectDrive("prj_a"), `doc-${String(i).padStart(2, "0")}.md`), "x");
    const { instructions } = await configure({ id: "root", parentThreadId: null });
    expect(instructions).toContain(`Thread Drive: ${threadDrive("root")}/`);
    expect(instructions).toContain("Top level: notes/, handoff.md.");
    expect(instructions).toContain(`Project Drive: ${projectDrive("prj_a")}/`);
    expect(instructions).toContain("doc-00.md, doc-01.md");
    expect(instructions).toContain("(+18 more)");
    expect(instructions).not.toContain("DS_Store");
    expect(instructions!.length).toBeLessThan(1500);
  });

  it("a sibling of a resolved thread gets the real root at once; a root is its own root", async () => {
    await rpc("resolveScopes", { threadId: "grand" });
    expect((await configure({ id: "grand2", parentThreadId: "child" })).instructions).toContain(
      `Thread Drive: ${threadDrive("root")}/`,
    );
    expect((await configure({ id: "grand", parentThreadId: null })).instructions).toContain(
      `Thread Drive: ${threadDrive("grand")}/`,
    );
  });

  it("a thread moved under another parent takes its whole subtree to the new root", async () => {
    await rpc("list", { threadId: "grand", scope: "thread" });
    THREADS.child = { parent: "solo", project: "prj_a" };
    try {
      // Only child's parent changed; grand still names child, so only the event can tell.
      await host.harness.behavior.emitThreadEvent("experimental_thread.parentChanged", {
        thread: makeThreadResponse({ id: "child", parentThreadId: "solo", projectId: "prj_a" }),
        previousParentThreadId: "root",
      });
      expect((await rpc<DriveList>("list", { threadId: "grand", scope: "thread" })).rootPath).toBe(threadDrive("solo"));
      expect((await configure({ id: "grand", parentThreadId: "child" })).instructions).toContain(
        `Thread Drive: ${threadDrive("solo")}/`,
      );
    } finally {
      THREADS.child = { parent: "root", project: "prj_a" };
    }
  });

  it("a walk under way when a move lands doesn't write its old answer back", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    host.harness.inspection.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "root") await gate;
      const t = THREADS[threadId]!;
      return makeThreadResponse({ id: threadId, parentThreadId: t.parent, projectId: t.project as string });
    });
    const stale = rpc<{ rootThreadId: string }>("resolveScopes", { threadId: "grand" });
    await new Promise((r) => setTimeout(r, 20));
    THREADS.child = { parent: "solo", project: "prj_a" };
    try {
      await host.harness.behavior.emitThreadEvent("experimental_thread.parentChanged", {
        thread: makeThreadResponse({ id: "child", parentThreadId: "solo", projectId: "prj_a" }),
        previousParentThreadId: "root",
      });
      release();
      expect((await stale).rootThreadId).toBe("root");
      expect((await configure({ id: "grand", parentThreadId: "child" })).instructions).not.toContain(threadDrive("root"));
      expect((await rpc<DriveList>("list", { threadId: "grand", scope: "thread" })).rootPath).toBe(threadDrive("solo"));
    } finally {
      THREADS.child = { parent: "root", project: "prj_a" };
    }
  });

  it("an empty drive says so", async () => {
    const { instructions } = await configure({ id: "root", parentThreadId: null });
    expect(instructions).toContain("Empty so far.");
  });

  it("a grandchild gets its root's folder once the family is known, and a best guess before", async () => {
    // Nothing resolved yet: the parent stands for the root, synchronously.
    expect((await configure({ id: "grand", parentThreadId: "child" })).instructions).toContain(
      `Thread Drive: ${threadDrive("child")}/`,
    );
    // The thread becoming active resolves its family in the background.
    await host.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "grand", parentThreadId: "child", projectId: "prj_a" }),
    });
    await expect
      .poll(async () => (await configure({ id: "grand", parentThreadId: "child" })).instructions)
      .toContain(`Thread Drive: ${threadDrive("root")}/`);
  });
});

describe("watcher", () => {
  it("announces a change an agent makes to a drive the tab is showing", async () => {
    await rpc("list", { threadId: "child", scope: "thread" });
    const signals = () => host.harness.inspection.realtimeSignals.filter((s) => s.channel === "drive-changed");
    await new Promise((r) => setTimeout(r, 50));
    fs.writeFileSync(join(threadDrive("root"), "from-agent.md"), "# Hi");
    await expect.poll(signals, { timeout: 3000 }).toEqual([{ channel: "drive-changed", payload: { scope: "thread", scopeId: "root" } }]);
    // A new subfolder is watched too.
    fs.mkdirSync(join(threadDrive("root"), "sub"));
    await expect.poll(() => signals().length, { timeout: 3000 }).toBe(2);
    await new Promise((r) => setTimeout(r, 400));
    fs.writeFileSync(join(threadDrive("root"), "sub", "deep.md"), "x");
    await expect.poll(() => signals().length, { timeout: 3000 }).toBe(3);
  });

  it("re-arms after the drive folder is deleted and made again", async () => {
    const signals = () => host.harness.inspection.realtimeSignals.filter((s) => s.channel === "drive-changed").length;
    await rpc("list", { threadId: "root", scope: "thread" });
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(threadDrive("root"), { recursive: true });
    await expect.poll(signals, { timeout: 3000 }).toBe(1);
    await new Promise((r) => setTimeout(r, 400));
    // The tab's next read arms a new watch.
    await rpc("list", { threadId: "root", scope: "thread" });
    await new Promise((r) => setTimeout(r, 50));
    fs.writeFileSync(join(threadDrive("root"), "again.md"), "x");
    await expect.poll(signals, { timeout: 3000 }).toBe(2);
  });

  it("closes every watch on dispose", async () => {
    const watching = () => process.getActiveResourcesInfo().filter((r) => r === "FSEventWrap").length;
    // Handles the previous test closed leave the list a moment later.
    await new Promise((r) => setTimeout(r, 50));
    const before = watching();
    fs.mkdirSync(join(projectDrive("prj_a"), "a/b"), { recursive: true });
    await rpc("list", { threadId: "root", scope: "project" });
    await expect.poll(watching).toBe(before + 3);
    await host.harness.lifecycle.dispose();
    // A closed handle leaves the active list on the next turn of the loop.
    await expect.poll(watching).toBe(before);
    fs.writeFileSync(join(projectDrive("prj_a"), "late.md"), "x");
    await new Promise((r) => setTimeout(r, 500));
    expect(host.harness.inspection.realtimeSignals).toEqual([]);
  });
});
