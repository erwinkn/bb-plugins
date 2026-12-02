import { z } from "zod";

// Versioned public data contract used by the optional Threads integration.
const id = z.string().min(1).max(80);
export const treeNodeSchema = z.object({
  threadId: z.string().nullable(),
  label: z.string(),
  role: z.enum(["coordinator", "work", "review", "adhoc"]),
  worker: z.string().nullable(),
  parentWorker: z.string().nullable(),
  state: z.string(),
  bbProjectId: z.string(),
});
/**
 * Optional Initiative appearance, chosen by the user from a small palette:
 * one of BB's own icons and one of the sidebar's eight identity hues (in hue
 * step order). Readers treat null, or a value they do not know, as the
 * default (the Target icon and the hue derived from the name), so a newer
 * palette never breaks an older reader.
 */
export const PROJECT_ICONS = [
  "Target",
  "Layers",
  "Workflow",
  "Code",
  "Terminal",
  "Bug",
  "Beaker",
  "Brain",
  "Bot",
  "Globe",
  "Cloud",
  "Zap",
  "Star",
  "Puzzle",
  "Palette",
  "ChartColumn",
] as const;
export const PROJECT_COLORS = ["blue", "violet", "pink", "red", "orange", "yellow", "green", "teal"] as const;
export const appearanceSchema = z.object({
  icon: z.string().max(40).nullable(),
  color: z.string().max(40).nullable(),
});
export type ProjectAppearance = z.infer<typeof appearanceSchema>;
export const projectSummarySchema = z.object({
  id,
  name: z.string(),
  objective: z.string(),
  paused: z.boolean(),
  coordinatorThreadId: z.string().nullable(),
  memberProjectIds: z.array(z.string()),
  inFlight: z.number(),
  remaining: z.number(),
  opinions: z.number(),
  revisit: z.number(),
  /**
   * What waits on the user: open questions plus blocked reports awaiting a
   * decision. Readers rank it above everything else; trees from before it
   * existed omit it, and `opinions` stands in.
   */
  needsYou: z.number().optional(),
  generation: z.number().optional(),
  appearance: appearanceSchema.optional(),
});
export type ProjectSummary = z.infer<typeof projectSummarySchema>;
export const treeSchema = z.object({
  version: z.literal(1),
  projects: z.array(
    projectSummarySchema.extend({
      nodes: z.array(treeNodeSchema),
      retired: z.number(),
      /**
       * D532: thread ids that belonged to the Initiative and are no longer nodes (retired
       * workers, earlier coordinator and worker generations). Absent in trees from older builds.
       */
      formerThreadIds: z.array(z.string()).optional(),
    }),
  ),
});
export type ProjectTree = z.infer<typeof treeSchema>;

import { defineRpcContract } from "@get-bb/plugin-sdk";
import type { Profile, ProfileKey, WorkerGroup, Report } from "./types";
import { profileSchema } from "./types";
import type { DriveFile, DriveList, DriveSave } from "./drive";
import { UPLOAD_MAX_BYTES } from "./drive";
import type { NewThreadRequest } from "@get-bb/plugin-sdk/app";
import type { GithubPrs } from "../server/prs";
const ref = z.string().min(1).max(80),
  projectInput = z.object({ projectId: ref });
const path = z.string().min(1).max(1024);
export const summarySchema = z.object({
  workers: z.object({ current: z.array(z.object({ ref: z.string(), profile: z.string().nullable() })) }),
  workerGroups: z.record(
    z.string(),
    z.object({
      group: z.enum(["needs", "working", "waiting", "done", "stopped", "idle"]),
      quiet: z.enum(["needs", "working", "waiting", "done", "stopped", "idle"]),
      errored: z.enum(["needs", "working", "waiting", "done", "stopped", "idle"]),
    }),
  ),
});
export type Summary = z.infer<typeof summarySchema>;
export interface FullOverview extends Summary {
  project: {
    id: string;
    name: string;
    objective: string;
    paused: boolean;
    housekeeper?: boolean;
    profiles: Partial<Record<ProfileKey, Profile>>;
    memberProjectIds: string[];
    coordinatorThreadId: string | null;
    generation: number;
    appearance: ProjectAppearance;
  };
  workers: {
    current: {
      ref: string;
      profile: string | null;
      label: string;
      threadId: string | null;
      kind: string;
      report: Report | null | undefined;
    }[];
  };
  questions: { num: number; title: string; body: string }[];
  answeredQuestions?: { num: number; title: string; body: string }[];
  tasks: { num: number; title: string; summary: string; status: string; progress?: string | null; worker?: string | null }[];
  updates: { thread_id?: string | null; num: number; summary: string; body: string }[];
}
const driveInput = projectInput.extend({ path });
const change = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("mkdir"), path }),
  z.object({ kind: z.literal("move"), from: path, to: path }),
  z.object({ kind: z.literal("delete"), path }),
  z.object({
    kind: z.literal("upload"),
    path,
    base64: z.string().max(Math.ceil(UPLOAD_MAX_BYTES / 3) * 4),
    replace: z.boolean(),
  }),
]);
export const contract = defineRpcContract({
  tree: { input: z.null(), output: treeSchema },
  overview: {
    input: projectInput.extend({ detail: z.enum(["summary", "full"]).optional() }),
    output: z.custom<Summary | FullOverview>(),
  },
  panel: { input: z.object({ threadId: ref }), output: z.object({ projectId: ref.nullable() }) },
  command: {
    input: z.object({
      projectId: ref.optional(),
      key: z.string().min(1).max(100).optional(),
      command: z.record(z.string(), z.unknown()),
    }),
    output: z.unknown(),
  },
  prs: {
    input: projectInput.extend({ refresh: z.boolean().optional() }),
    output: z.custom<ReturnType<GithubPrs["list"]>>(),
  },
  prDetail: {
    input: projectInput.extend({ pr: z.string().min(1).max(300) }),
    output: z.custom<ReturnType<GithubPrs["detail"]>>(),
  },
  childPage: {
    input: projectInput.extend({ threadId: ref, offset: z.number().int().nonnegative().default(0) }),
    output: z.custom<{
      rows: { id: string; title: string; status: string }[];
      next: number | null;
      error?: string;
      loading: boolean;
    }>(),
  },
  driveList: { input: projectInput, output: z.custom<DriveList>() },
  driveFile: { input: driveInput, output: z.custom<DriveFile>() },
  driveSave: {
    input: driveInput.extend({ text: z.string().max(1024 * 1024), base: z.string().nullable() }),
    output: z.custom<DriveSave>(),
  },
  driveChange: { input: projectInput.extend({ change }), output: z.null() },
  inventory: { input: z.null(), output: z.array(z.object({ id: ref, name: z.string() })) },
  defaults: {
    input: z.null(),
    output: z.object({
      coordinatorInstructions: z.string(),
      workerInstructions: z.string(),
      executionProfiles: z.string(),
    }),
  },
  saveDefaults: {
    input: z.object({
      coordinatorInstructions: z.string().nullable().optional(),
      workerInstructions: z.string().nullable().optional(),
      executionProfiles: z.string().nullable().optional(),
    }),
    output: z.unknown(),
  },
  draft: { input: projectInput, output: z.object({ threadId: ref }) },
  draftResult: { input: projectInput.extend({ threadId: ref }), output: z.string().nullable() },
  compose: {
    input: projectInput.extend({
      request: z.custom<NewThreadRequest>((v) => !!v && typeof v === "object" && "projectId" in v && "input" in v),
    }),
    output: z.object({ threadId: ref }),
  },
});
