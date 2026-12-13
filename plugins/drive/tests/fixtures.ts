import type { ExperimentalTabRegistration, ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import type { ComponentType } from "react";
import type { DriveEntry, DriveFile } from "../shared/contract";

export const scopes = {
  rootThreadId: "thr_root",
  threadPath: "/data/thread-storage/thr_root",
  projectId: "prj_1",
  projectName: "Market",
  isCrossRepoProject: false,
  projectPath: "/data/project-drives/prj_1",
};

export const entry = (path: string, kind: "file" | "dir" = "file", title: string | null = null): DriveEntry => ({
  path,
  kind,
  size: kind === "dir" ? 0 : 120,
  mtimeMs: Date.UTC(2026, 11, 1),
  title,
});

export const file = (path: string, text: string | null, over: Partial<DriveFile> = {}): DriveFile => ({
  path,
  size: text?.length ?? 2048,
  mtimeMs: Date.UTC(2026, 11, 1),
  version: `v-${text}`,
  kind: "text",
  mimeType: "text/plain",
  text,
  ...over,
});

export const threadEntries = [
  entry("docs", "dir"),
  entry("docs/deep", "dir"),
  entry("docs/deep/notes.md", "file", "Notes"),
  entry("docs/plan.md", "file", "The plan"),
  entry("shot.png"),
  entry("app.ts"),
];

export const files: Record<string, DriveFile> = {
  "docs/plan.md": file("docs/plan.md", "# The plan\n\nShip it."),
  "docs/deep/notes.md": file("docs/deep/notes.md", "# Notes"),
  "app.ts": file("app.ts", "export const answer = 42;\n"),
  "shot.png": file("shot.png", null, { kind: "image", mimeType: "image/png", size: 4096 }),
};

/** The Drive tab's registration, narrowed to a fixed thread tab as renderSlot wants it. */
export function threadTab(tabs: ExperimentalTabRegistration[]) {
  const tab = tabs[0];
  if (!tab || tab.context.kind !== "thread" || tab.availability !== "fixed") throw new Error("expected a fixed thread tab");
  // The checks above hold at runtime; TypeScript can't narrow the registration union by them.
  return tab as typeof tab & { component: ComponentType<ExperimentalThreadTabProps> };
}

/** RPC fakes typed by their own inputs, handed to renderSlot, which types every input as unknown. */
export const handlers = (map: Record<string, ((input: never) => unknown) | undefined>) =>
  map as Record<string, (input: unknown) => unknown>;
