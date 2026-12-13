import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { TEXT_MAX_BYTES, UPLOAD_MAX_BYTES } from "./files";
import { bbRepo, driveProject, projectId, projectsConfig, threadAppearance, threadProject } from "./projects";
export type { DriveProject, ProjectsConfig } from "./projects";

const empty = z.object({}).optional().nullable();
const threadId = z.string().min(1).max(200);
const scope = z.enum(["thread", "project"]);
const path = z.string().min(1).max(1024);

const entry = z.object({
  path: z.string(),
  kind: z.enum(["file", "dir"]),
  size: z.number(),
  mtimeMs: z.number(),
  /** A markdown file's first `#` heading. */
  title: z.string().nullable(),
});
export type DriveEntry = z.infer<typeof entry>;

const scopes = z.object({
  rootThreadId: z.string(),
  threadPath: z.string(),
  projectId: z.string().nullable(),
  projectPath: z.string().nullable(),
  projectName: z.string().nullable(),
  isCrossRepoProject: z.boolean(),
});
export type DriveScopes = z.infer<typeof scopes>;

const list = z.object({
  rootPath: z.string(),
  entries: z.array(entry),
  /** True when the walk stopped at its cap. */
  truncated: z.boolean(),
});
export type DriveList = z.infer<typeof list>;

const file = z.object({
  path: z.string(),
  size: z.number(),
  mtimeMs: z.number(),
  /** What a save must still find on disk; a content hash for any file the editor can open. */
  version: z.string(),
  kind: z.enum(["text", "image", "binary"]),
  mimeType: z.string(),
  /** Null for images, binary files and text over TEXT_MAX_BYTES. */
  text: z.string().nullable(),
});
export type DriveFile = z.infer<typeof file>;

const save = z.union([
  z.object({ saved: file }),
  /** The file as it now is, or null once it is gone. */
  z.object({ conflict: file.nullable() }),
]);
export type DriveSave = z.infer<typeof save>;

const change = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("mkdir"), path }),
  z.object({ kind: z.literal("move"), from: path, to: path }),
  z.object({ kind: z.literal("delete"), path }),
  z.object({
    kind: z.literal("upload"),
    path,
    // base64 is 4/3 the bytes; the server checks the decoded size exactly.
    base64: z.string().max(Math.ceil((UPLOAD_MAX_BYTES * 4) / 3) + 4),
    replace: z.boolean(),
  }),
]);
export type DriveChange = z.infer<typeof change>;

// Pin requests from the tab to the project it showed when the action began.
const target = { threadId, scope, expectedProjectId: z.string().optional() };

export const contract = defineRpcContract({
  listProjects: { input: empty, output: projectsConfig },
  listBbRepos: { input: empty, output: z.object({ repos: z.array(bbRepo) }) },
  saveProject: { input: driveProject, output: projectsConfig },
  deleteProject: { input: z.strictObject({ id: projectId }), output: projectsConfig },
  setThreadProject: { input: threadProject, output: projectsConfig },
  setThreadAppearance: { input: threadAppearance, output: projectsConfig },
  resolveScopes: { input: z.object({ threadId }).strict(), output: scopes },
  list: { input: z.strictObject(target), output: list },
  read: { input: z.object({ ...target, path }).strict(), output: file },
  save: {
    input: z
      .object({
        ...target,
        path,
        // Characters, not bytes: the server checks the UTF-8 size.
        text: z.string().max(TEXT_MAX_BYTES),
        /** The version the edit started from; null for a new file. */
        base: z.string().nullable(),
      })
      .strict(),
    output: save,
  },
  change: { input: z.object({ ...target, change }).strict(), output: z.null() },
});
