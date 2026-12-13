// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetQueryClient } from "../lib/query";
import type { DriveFile, DriveSave } from "../shared/contract";
import { entry, file, files, scopes, threadEntries, threadTab, handlers } from "./fixtures";

const app = await loadPluginApp(() => import("../app"));
const tab = threadTab(app.tabs);

type Rpc = Record<string, (input: never) => unknown>;
let saves: { path: string; text: string; base: string | null }[];
let rpc: Rpc;

beforeEach(() => {
  saves = [];
  rpc = {
    resolveScopes: () => scopes,
    list: ({ scope }: { scope: string }) =>
      scope === "thread"
        ? {
            rootPath: scopes.threadPath,
            entries: [...threadEntries, ...saves.filter((s) => !files[s.path]).map((s) => entry(s.path))],
            truncated: false,
          }
        : { rootPath: scopes.projectPath, entries: [], truncated: false },
    read: ({ path }: { path: string }) => {
      const found = files[path];
      if (!found) throw new Error(`${path} is not in the drive.`);
      return found;
    },
    save: (input: { path: string; text: string; base: string | null }): DriveSave => {
      saves.push(input);
      return { saved: file(input.path, input.text) };
    },
    change: () => null,
  };
});
afterEach(() => {
  cleanup();
  resetQueryClient();
});

const render = (over: Partial<Rpc> = {}) =>
  renderSlot(tab, { threadId: "thr_child", environment: null }, { rpc: handlers({ ...rpc, ...over }), pluginId: "drive" });

const openFile = async (slot: ReturnType<typeof render>, ...clicks: string[]) => {
  for (const name of clicks) fireEvent.click(await slot.findByRole("treeitem", { name: new RegExp(`^${name}`) }));
};

describe("Drive tab", () => {
  it("registers one fixed, flush thread tab", () => {
    expect(app.tabs).toHaveLength(1);
    expect(tab).toMatchObject({ id: "drive", title: "Drive", icon: "FolderOpen", layout: "flush", context: { kind: "thread" } });
  });

  it("fills the panel's height, with the tree and the file pane scrolling on their own", async () => {
    const slot = render();
    await openFile(slot, "docs", "plan.md");
    const root = await slot.findByTestId("drive-tab");
    for (const cls of ["h-full", "min-h-0", "flex", "flex-col", "overflow-hidden"]) expect(root.className).toContain(cls);
    const tree = slot.getByTestId("drive-tree");
    for (const cls of ["flex-1", "min-h-0", "overflow-y-auto"]) expect(tree.className).toContain(cls);
    const view = await slot.findByTestId("file-view");
    for (const cls of ["h-full", "min-h-0", "flex-1", "flex-col"]) expect(view.className).toContain(cls);
    const preview = await slot.findByTestId("markdown-preview");
    expect(preview.className).toContain("h-full");
    expect(preview.className).toContain("overflow-y-auto");
    // Side by side from 40rem of panel width; one pane at a time below it.
    expect(slot.getByTestId("drive-sidebar").className).toContain("@min-[40rem]:w-64");
    expect(slot.getByTestId("drive-sidebar").className).toMatch(/(^| )hidden( |$)/);
    expect(root.className).toContain("@container");
  });

  it("nests folders and opens them on click", async () => {
    const slot = render();
    await slot.findByRole("treeitem", { name: /^docs/ });
    expect(slot.queryByRole("treeitem", { name: /^plan\.md/ })).toBeNull();
    await openFile(slot, "docs");
    expect(slot.getByRole("treeitem", { name: /^docs/ }).getAttribute("aria-expanded")).toBe("true");
    expect(await slot.findByRole("treeitem", { name: /^plan\.md/ })).toBeTruthy();
    expect(slot.getByRole("treeitem", { name: /^deep/ }).getAttribute("aria-level")).toBe("2");
    fireEvent.click(slot.getByRole("treeitem", { name: /^docs/ }));
    expect(slot.queryByRole("treeitem", { name: /^plan\.md/ })).toBeNull();
  });

  it("filters by path or heading, opening the folders above a match", async () => {
    const slot = render();
    await slot.findByRole("treeitem", { name: /^docs/ });
    fireEvent.change(slot.getByLabelText("Filter files"), { target: { value: "notes" } });
    expect(await slot.findByRole("treeitem", { name: /^notes\.md/ })).toBeTruthy();
    expect(slot.queryByRole("treeitem", { name: /^app\.ts/ })).toBeNull();
    fireEvent.change(slot.getByLabelText("Filter files"), { target: { value: "the plan" } });
    expect(await slot.findByRole("treeitem", { name: /^plan\.md/ })).toBeTruthy();
    fireEvent.change(slot.getByLabelText("Filter files"), { target: { value: "zzz" } });
    expect(await slot.findByText(/No file matches/)).toBeTruthy();
  });

  it("navigates the tree with one tab stop and returns to the previous file on Back", async () => {
    const slot = render();
    const docs = await slot.findByRole("treeitem", { name: "docs" });
    fireEvent.keyDown(docs, { key: "ArrowRight" });
    fireEvent.keyDown(docs, { key: "ArrowRight" });
    const deep = slot.getByRole("treeitem", { name: "deep" });
    expect(document.activeElement).toBe(deep);
    fireEvent.keyDown(deep, { key: "ArrowDown" });
    const plan = slot.getByRole("treeitem", { name: "plan.md" });
    expect(document.activeElement).toBe(plan);
    expect(slot.getAllByRole("treeitem").filter((el) => el.tabIndex === 0)).toEqual([plan]);
    fireEvent.click(plan);
    fireEvent.click(await slot.findByRole("button", { name: "Back to files" }));
    expect(document.activeElement).toBe(plan);
    fireEvent.keyDown(plan, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(docs);
    fireEvent.keyDown(docs, { key: "ArrowLeft" });
    expect(docs.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(slot.getByRole("button", { name: "New file" }));
    expect((slot.getByLabelText("Path") as HTMLInputElement).value).toBe("");
  });

  it("allows collapsing filtered results without changing the unfiltered tree", async () => {
    const slot = render();
    await openFile(slot, "docs");
    const search = slot.getByLabelText("Filter files");
    fireEvent.change(search, { target: { value: "notes" } });
    await openFile(slot, "deep");
    expect(slot.queryByRole("treeitem", { name: "notes.md" })).toBeNull();
    await openFile(slot, "deep");
    expect(slot.getByRole("treeitem", { name: "notes.md" })).toBeTruthy();
    fireEvent.change(search, { target: { value: "" } });
    expect(slot.getByRole("treeitem", { name: "deep" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("shows counts per scope and disables Project for a thread without one", async () => {
    const slot = render();
    const thread = await slot.findByRole("radio", { name: /Thread/ });
    await waitFor(() => expect(thread.textContent).toBe("Thread 4"));
    expect(slot.getByRole("radio", { name: /Project/ }).hasAttribute("disabled")).toBe(false);
    cleanup();
    resetQueryClient();
    const solo = render({ resolveScopes: () => ({ ...scopes, projectId: null, projectPath: null }) });
    await waitFor(() => expect(solo.getByRole("radio", { name: /Project/ }).hasAttribute("disabled")).toBe(true));
    expect(solo.inspection.rpcCalls.filter((c) => c.method === "list").map((c) => (c.input as { scope: string }).scope)).toEqual(["thread"]);
  });

  it("shows a cross-repo name, replaces the project tree on reassignment and preserves a dirty draft", async () => {
    let id = "lab";
    const slot = render({
      resolveScopes: () => ({
        ...scopes, projectId: id, projectName: id === "lab" ? "Lab" : "Equisafe",
        isCrossRepoProject: true, projectPath: `/data/project-drives/${id}`,
      }),
      list: ({ expectedProjectId }: { expectedProjectId?: string }) => ({
        rootPath: expectedProjectId ?? "", truncated: false,
        entries: [entry(expectedProjectId === "lab" ? "app.ts" : "new.md")],
      }),
    });
    fireEvent.click(await slot.findByRole("radio", { name: /Project · Lab/ }));
    await openFile(slot, "app.ts");
    fireEvent.click(await slot.findByRole("radio", { name: "Edit" }));
    const editor = await slot.findByLabelText("Edit app.ts");
    fireEvent.change(editor, { target: { value: "unsaved" } });
    id = "eqs";
    await slot.behavior.emitRealtime("drive-projects-changed", { at: Date.now() });
    await slot.findByText(/changed projects/);
    expect((editor as HTMLTextAreaElement).value).toBe("unsaved");
    fireEvent.click(slot.getByRole("button", { name: "Discard" }));
    await slot.findByRole("radio", { name: /Project · Equisafe/ });
    await slot.findByRole("treeitem", { name: /new.md/ });
    expect(slot.queryByText("app.ts")).toBeNull();
  });

  it("previews markdown, then edits and saves it with Cmd+S", async () => {
    const slot = render();
    await openFile(slot, "docs", "plan.md");
    const preview = await slot.findByTestId("markdown-preview");
    expect(preview.textContent).toContain("Ship it.");
    expect(slot.getByRole("radio", { name: "Preview" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(slot.getByRole("radio", { name: "Edit" }));
    const editor = (await slot.findByLabelText("Edit plan.md")) as HTMLTextAreaElement;
    expect(editor.className).toContain("h-full");
    expect(editor.className).toContain("w-full");
    expect(editor.className).toContain("resize-none");
    expect(editor.value).toBe("# The plan\n\nShip it.");
    fireEvent.change(editor, { target: { value: "# The plan\n\nShip it today." } });
    expect(slot.getByText("Unsaved")).toBeTruthy();
    fireEvent.keyDown(editor, { key: "s", metaKey: true });
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]).toMatchObject({ path: "docs/plan.md", text: "# The plan\n\nShip it today.", base: "v-# The plan\n\nShip it." });
    await waitFor(() => expect(slot.queryByText("Unsaved")).toBeNull());
    // Back to the preview: it shows the saved text.
    fireEvent.click(slot.getByRole("radio", { name: "Preview" }));
    expect((await slot.findByTestId("markdown-preview")).textContent).toContain("Ship it today.");
  });

  it("preserves selection through preview and keeps dirty text when a scope switch is cancelled", async () => {
    const slot = render();
    await openFile(slot, "docs", "plan.md");
    const preview = await slot.findByRole("radio", { name: "Preview" });
    fireEvent.keyDown(preview, { key: "ArrowRight" });
    const editor = (await slot.findByLabelText("Edit plan.md")) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "Work in progress" } });
    editor.setSelectionRange(2, 5);
    fireEvent.click(preview);
    expect(slot.getByTestId("markdown-preview").textContent).toContain("Work in progress");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(slot.getByRole("radio", { name: /Project/ }));
    expect(confirm).toHaveBeenCalledWith("Discard unsaved changes?");
    confirm.mockRestore();
    fireEvent.click(slot.getByRole("radio", { name: "Edit" }));
    expect(document.activeElement).toBe(editor);
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);
    fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
    await waitFor(() => expect(saves[0]?.text).toBe("Work in progress"));
  });

  it("highlights code with bb's source viewer, keyed by path", async () => {
    const slot = render();
    await openFile(slot, "app.ts");
    const view = await slot.findByTestId("source-view");
    expect(view.textContent).toContain("export const answer = 42;");
    expect(slot.getByTestId("bb-source-code").getAttribute("data-path")).toBe("app.ts");
    expect(slot.getByRole("radio", { name: "View" }).getAttribute("aria-checked")).toBe("true");
  });

  it("shows an image from the raw route, with download", async () => {
    const slot = render();
    await openFile(slot, "shot.png");
    const img = (await slot.findByRole("img", { name: "shot.png" })) as HTMLImageElement;
    const src = new URL(img.getAttribute("src")!, "http://bb.local");
    expect(src.pathname).toBe("/api/v1/plugins/drive/http/raw");
    expect(Object.fromEntries(src.searchParams)).toMatchObject({ threadId: "thr_child", scope: "thread", path: "shot.png" });
    const download = slot.getByRole("link", { name: "Download" });
    expect(download.getAttribute("href")).toContain("download=1");
    expect(slot.queryByRole("radio", { name: "Edit" })).toBeNull();
  });

  it("refuses to overwrite a file changed on disk, and loads the current version on request", async () => {
    const onDisk = file("docs/plan.md", "# The plan\n\nAgent's version.");
    const slot = render({
      save: (input: { path: string; text: string; base: string | null }): DriveSave => {
        saves.push(input);
        return input.base === onDisk.version ? { saved: file(input.path, input.text) } : { conflict: onDisk };
      },
    });
    await openFile(slot, "docs", "plan.md");
    fireEvent.click(await slot.findByRole("radio", { name: "Edit" }));
    fireEvent.change(await slot.findByLabelText("Edit plan.md"), { target: { value: "mine" } });
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    const banner = await slot.findByRole("alert");
    expect(banner.textContent).toContain("File changed on disk");
    fireEvent.click(within(banner).getByRole("button", { name: "Load current version" }));
    await waitFor(() =>
      expect((slot.getByLabelText("Edit plan.md") as HTMLTextAreaElement).value).toBe("# The plan\n\nAgent's version."),
    );
    expect(slot.queryByRole("alert")).toBeNull();
    expect(slot.queryByText("Unsaved")).toBeNull();
  });

  it("loads the latest realtime version even after a save conflict", async () => {
    const path = "docs/plan.md";
    let current = files[path]!;
    const slot = render({
      read: () => current,
      save: (): DriveSave => ({ conflict: file(path, "first change") }),
    });
    await openFile(slot, "docs", "plan.md");
    fireEvent.click(await slot.findByRole("radio", { name: "Edit" }));
    const editor = (await slot.findByLabelText("Edit plan.md")) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "mine" } });
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await slot.findByRole("alert");
    current = file(path, "second change");
    await slot.behavior.emitRealtime("drive-changed", { scope: "thread", scopeId: "thr_root" });
    await waitFor(() => expect(slot.inspection.rpcCalls.filter((call) => call.method === "read")).toHaveLength(2));
    expect(editor.value).toBe("mine");
    fireEvent.click(slot.getByRole("button", { name: "Load current version" }));
    await waitFor(() => expect(editor.value).toBe("second change"));
    expect(slot.queryByRole("alert")).toBeNull();
  });

  it("overwrites on request after a conflict", async () => {
    const onDisk = file("docs/plan.md", "theirs");
    const slot = render({
      save: (input: { path: string; text: string; base: string | null }): DriveSave => {
        saves.push(input);
        return input.base === onDisk.version ? { saved: file(input.path, input.text) } : { conflict: onDisk };
      },
    });
    await openFile(slot, "docs", "plan.md");
    fireEvent.click(await slot.findByRole("radio", { name: "Edit" }));
    fireEvent.change(await slot.findByLabelText("Edit plan.md"), { target: { value: "mine" } });
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    fireEvent.click(await slot.findByRole("button", { name: "Overwrite with mine" }));
    await waitFor(() => expect(saves.at(-1)).toMatchObject({ text: "mine", base: onDisk.version }));
    await waitFor(() => expect(slot.queryByRole("alert")).toBeNull());
  });

  it("creates a new file in the open folder and opens it in the editor", async () => {
    const slot = render();
    await openFile(slot, "docs");
    fireEvent.click(slot.getByRole("button", { name: "New file" }));
    const input = slot.getByLabelText("Path") as HTMLInputElement;
    expect(input.value).toBe("docs/");
    fireEvent.change(input, { target: { value: "docs/handoff.md" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(saves).toEqual([{ threadId: "thr_child", scope: "thread", path: "docs/handoff.md", text: "", base: null }]));
    expect(await slot.findByLabelText("Edit handoff.md")).toBeTruthy();
  });

  it("closes an open file an agent deleted, once its read says so", async () => {
    let entries = threadEntries;
    const slot = render({
      list: () => ({ rootPath: scopes.threadPath, entries, truncated: false }),
      read: ({ path }: { path: string }) => {
        if (!entries.some((e) => e.path === path)) throw new Error(`${path} is not in the drive.`);
        return files[path];
      },
    });
    await openFile(slot, "app.ts");
    await slot.findByTestId("source-view");
    entries = threadEntries.filter((e) => e.path !== "app.ts");
    await slot.behavior.emitRealtime("drive-changed", { scope: "thread", scopeId: "thr_root" });
    await waitFor(() => expect(slot.queryByTestId("file-view")).toBeNull());
    expect(slot.getByText("Select a file")).toBeTruthy();
  });

  it("uploads into the open folder", async () => {
    const changes: unknown[] = [];
    const slot = render({ change: (input: { change: unknown }) => (changes.push(input.change), null) });
    await openFile(slot, "docs");
    const picked = new File(["hello"], "diagram.png", { type: "image/png" });
    fireEvent.change(slot.getByTestId("upload-input"), { target: { files: [picked] } });
    await waitFor(() =>
      expect(changes).toEqual([
        { kind: "upload", path: "docs/diagram.png", base64: btoa("hello"), replace: false },
      ]),
    );
  });

  it("reopens a file an agent deleted and then recreated", async () => {
    let present = true;
    const slot = render({
      read: ({ path }: { path: string }) => {
        if (path === "app.ts" && !present) throw new Error(`${path} is not in the drive.`);
        return files[path];
      },
    });
    await openFile(slot, "app.ts");
    await slot.findByTestId("source-view");
    present = false;
    await slot.behavior.emitRealtime("drive-changed", { scope: "thread", scopeId: "thr_root" });
    await waitFor(() => expect(slot.queryByTestId("file-view")).toBeNull());
    present = true;
    fireEvent.click(slot.getByRole("treeitem", { name: /^app\.ts/ }));
    expect(await slot.findByTestId("source-view")).toBeTruthy();
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(slot.queryByTestId("file-view")).toBeTruthy();
  });

  it("keeps the new-file prompt open when the name is taken", async () => {
    const slot = render({ save: (): DriveSave => ({ conflict: files["app.ts"]! }) });
    await slot.findByRole("treeitem", { name: /^docs/ });
    fireEvent.click(slot.getByRole("button", { name: "New file" }));
    fireEvent.change(slot.getByLabelText("Path"), { target: { value: "app.ts" } });
    fireEvent.submit(slot.getByLabelText("Path").closest("form")!);
    expect(await slot.findByText("app.ts already exists.")).toBeTruthy();
    expect((slot.getByLabelText("Path") as HTMLInputElement).value).toBe("app.ts");
  });

  it("asks before a rename drops unsaved edits", async () => {
    const changes: unknown[] = [];
    const slot = render({ change: (input: { change: unknown }) => (changes.push(input.change), null) });
    await openFile(slot, "docs", "plan.md");
    fireEvent.click(await slot.findByRole("radio", { name: "Edit" }));
    fireEvent.change(await slot.findByLabelText("Edit plan.md"), { target: { value: "unsaved" } });
    fireEvent.click(slot.getByRole("button", { name: "Rename or move" }));
    const input = slot.getByLabelText("Path") as HTMLInputElement;
    expect(input.value).toBe("docs/plan.md");
    fireEvent.change(input, { target: { value: "docs/plan-v2.md" } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.submit(input.closest("form")!);
    await act(async () => {});
    expect(confirm).toHaveBeenCalledWith("Discard unsaved changes?");
    expect(changes).toEqual([]);
    expect((slot.getByLabelText("Edit plan.md") as HTMLTextAreaElement).value).toBe("unsaved");
    confirm.mockReturnValue(true);
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(changes).toEqual([{ kind: "move", from: "docs/plan.md", to: "docs/plan-v2.md" }]));
    confirm.mockRestore();
  });

  it("a save over a file deleted on disk offers to save anew or discard and close", async () => {
    const slot = render({
      save: (input: { path: string; text: string; base: string | null }): DriveSave => {
        saves.push(input);
        return input.base === null ? { saved: file(input.path, input.text) } : { conflict: null };
      },
    });
    await openFile(slot, "docs", "plan.md");
    fireEvent.click(await slot.findByRole("radio", { name: "Edit" }));
    fireEvent.change(await slot.findByLabelText("Edit plan.md"), { target: { value: "mine" } });
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    const banner = await slot.findByRole("alert");
    expect(banner.textContent).toContain("deleted on disk");
    expect(within(banner).queryByRole("button", { name: "Load current version" })).toBeNull();
    fireEvent.click(within(banner).getByRole("button", { name: "Discard and close" }));
    await waitFor(() => expect(slot.queryByTestId("file-view")).toBeNull());
  });

  it.each([false, true])("keeps changes during file creation (previously dirty: %s)", async (dirty) => {
    let finish!: (result: DriveSave) => void;
    const slot = render({ save: () => new Promise<DriveSave>((resolve) => (finish = resolve)) });
    await openFile(slot, "app.ts");
    fireEvent.click(await slot.findByRole("radio", { name: "Edit" }));
    if (dirty) fireEvent.change(slot.getByLabelText("Edit app.ts"), { target: { value: "previous changes" } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(slot.getByRole("button", { name: "New file" }));
    const path = slot.getByLabelText("Path");
    fireEvent.change(path, { target: { value: "new.md" } });
    fireEvent.submit(path.closest("form")!);
    await waitFor(() => expect(finish).toBeDefined());
    expect(confirm).toHaveBeenCalledTimes(dirty ? 1 : 0);
    confirm.mockRestore();
    fireEvent.change(slot.getByLabelText("Edit app.ts"), { target: { value: "still editing" } });
    await act(async () => finish({ saved: file("new.md", "") }));
    expect((slot.getByLabelText("Edit app.ts") as HTMLTextAreaElement).value).toBe("still editing");
  });

  it("a create answered after a scope switch lands in the drive it was made in", async () => {
    let answer: (value: DriveSave) => void = () => {};
    const slot = render({
      save: (input: { path: string; text: string; base: string | null; scope: string }) => {
        saves.push(input);
        return new Promise<DriveSave>((resolve) => (answer = resolve));
      },
    });
    await slot.findByRole("treeitem", { name: /^docs/ });
    fireEvent.click(slot.getByRole("button", { name: "New file" }));
    fireEvent.change(slot.getByLabelText("Path"), { target: { value: "late.md" } });
    fireEvent.submit(slot.getByLabelText("Path").closest("form")!);
    await waitFor(() => expect(saves).toHaveLength(1));
    fireEvent.click(slot.getByRole("radio", { name: /Project/ }));
    await act(async () => answer({ saved: file("late.md", "") }));
    // Project shows nothing open; Thread has the new file open.
    expect(slot.queryByTestId("file-view")).toBeNull();
    fireEvent.click(slot.getByRole("radio", { name: /Thread/ }));
    expect(await slot.findByLabelText("Edit late.md")).toBeTruthy();
    expect(saves[0]).toMatchObject({ scope: "thread", path: "late.md" });
  });

  it("a late create cannot populate a newly assigned Project Drive", async () => {
    let finish!: (value: DriveSave) => void;
    let projectId = "lab";
    const slot = render({
      resolveScopes: () => ({ ...scopes, projectId, projectName: projectId, isCrossRepoProject: true }),
      save: () => new Promise<DriveSave>((resolve) => (finish = resolve)),
    });
    fireEvent.click(await slot.findByRole("radio", { name: /Project · lab/ }));
    fireEvent.click(slot.getByRole("button", { name: "New file" }));
    const path = slot.getByLabelText("Path");
    fireEvent.change(path, { target: { value: "late.md" } });
    fireEvent.submit(path.closest("form")!);
    await waitFor(() => expect(finish).toBeDefined());
    expect(slot.inspection.rpcCalls.find((call) => call.method === "save")?.input)
      .toMatchObject({ scope: "project", expectedProjectId: "lab" });
    projectId = "new";
    await slot.behavior.emitRealtime("drive-projects-changed", { at: Date.now() });
    await slot.findByRole("radio", { name: /Project · new/ });
    await act(async () => finish({ saved: file("late.md", "") }));
    expect(slot.queryByTestId("file-view")).toBeNull();
  });

  it("refreshes the open drive's list and file on a change signal for it, and ignores other drives", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const slot = render();
      await openFile(slot, "app.ts");
      await slot.findByTestId("source-view");
      const count = (method: string) => slot.inspection.rpcCalls.filter((c) => c.method === method).length;
      const before = { list: count("list"), read: count("read") };
      await slot.behavior.emitRealtime("drive-changed", { scope: "thread", scopeId: "other-root" });
      await act(async () => void (await vi.advanceTimersByTimeAsync(500)));
      expect({ list: count("list"), read: count("read") }).toEqual(before);
      await slot.behavior.emitRealtime("drive-changed", { scope: "thread", scopeId: "thr_root" });
      await act(async () => void (await vi.advanceTimersByTimeAsync(500)));
      expect({ list: count("list"), read: count("read") }).toEqual({ list: before.list + 1, read: before.read + 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});
