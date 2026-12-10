import { z } from "zod";
import { PROFILE_KEYS, profileSchema, workerKindSchema } from "./types";
import { prToolSchema } from "./pr";
const text = (max: number) => z.string().trim().min(1).max(max);
const ref = text(80);
const refs = z.array(ref).max(30);
const environment = z.discriminatedUnion("type", [
  z.object({ type: z.literal("project-default") }),
  z.object({ type: z.literal("reuse"), environmentId: ref }),
  z.object({ type: z.literal("worktree") }),
]);
const placement = { host: ref.optional(), worktree: z.boolean().optional(), environment: environment.optional() };
const options = z
  .array(z.object({ label: text(200), consequences: text(1000) }))
  .max(6)
  .refine(
    (rows) => new Set(rows.map((r) => r.label.toLocaleLowerCase())).size === rows.length,
    "Option labels must be unique",
  );
export const create = z.strictObject({
  action: z.literal("create"),
  name: text(200),
  objective: text(4000),
  memberProjectIds: refs.min(1),
  coordinator: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("adopt"), threadId: ref }),
    z.object({
      kind: z.literal("new"),
      bbProjectId: ref.optional(),
      environment: environment.optional(),
      profile: profileSchema.optional(),
    }),
  ]),
});
export const spawn = z.strictObject({
  label: text(200).describe("Short worker name shown in lists."),
  purpose: text(600).describe("Short one-line scope/area summary; put the full brief in text."),
  text: text(20000).describe("The full brief the worker starts from."),
  project: ref.optional(),
  tasks: refs.optional(),
  handoffs: refs.max(3).optional(),
  ...placement,
  permissionMode: z.enum(["auto", "accept-edits", "full"]).optional(),
  kind: workerKindSchema.optional(),
  profile: profileSchema.optional(),
});
export const message = z.strictObject({
  to: text(32),
  text: text(20000),
  tasks: refs.optional(),
  work: z.boolean().optional(),
});
export const report = z.strictObject({
  outcome: z.enum(["done", "blocked", "failed"]),
  summary: text(4000).describe("A few lines: the outcome at a glance."),
  report: text(20000).describe("Full handoff: changes, evidence, checks run, open points."),
  question: text(1000).optional(),
  options: options.optional(),
  recommendation: text(1000).optional(),
});
export const task = z.strictObject({
  action: z.enum(["create", "update", "status", "close", "reopen"]),
  task: ref.optional(),
  title: text(200).optional().describe("One-line task name."),
  text: text(20000).optional().describe("Task description; replaces the current one."),
  note: text(2000).optional().describe("Progress note appended to the task."),
  reason: text(2000).optional(),
  status: z.enum(["auto", "done", "cancelled", "planned", "in_progress", "blocked"]).optional(),
});
export const question = z.strictObject({
  question: text(1000).optional(),
  context: text(2000).optional(),
  options: options.optional(),
  recommendation: text(1000).optional(),
  withdraw: ref.optional(),
  reason: text(2000).optional(),
  answered: ref.optional(),
  text: text(4000).optional(),
  choice: text(200).optional(),
});
export const manage = z.strictObject({
  action: z.enum(["pause", "resume", "edit", "appearance", "stop-work", "archive", "handover"]),
  name: text(200).optional(),
  objective: text(4000).optional(),
  memberProjectIds: refs.min(1).optional(),
  housekeeper: z.boolean().optional(),
  profiles: z.partialRecord(z.enum(PROFILE_KEYS), profileSchema).optional(),
  color: text(40).nullable().optional(),
  icon: text(40).nullable().optional(),
  profile: profileSchema.optional(),
  note: text(20000).optional(),
  reason: text(2000).optional(),
});
export const worker = z.strictObject({
  action: z.enum(["retire", "stop", "reopen", "inspect"]),
  worker: ref,
  reason: text(2000).optional(),
});
export const update = z.strictObject({
  text: text(6000).optional(),
  body: text(6000).optional(),
  summary: text(1000).optional(),
});
export const watch = z.strictObject({ pr: text(300), worker: ref.optional() });
export const read = z.strictObject({
  view: z
    .enum([
      "overview",
      "records",
      "tasks",
      "workers",
      "assignments",
      "reports",
      "decisions",
      "inbox",
      "updates",
      "prs",
      "context",
      "threads",
    ])
    .optional(),
  refs: refs.optional(),
  fields: refs.optional(),
  detailed: z.boolean().optional(),
  limit: z.number().int().min(1).max(30).optional(),
  offset: z.number().int().min(0).optional(),
  category: text(40).optional(),
  stage: ref.optional(),
  unassigned: z.boolean().optional(),
});
export const schemas = {
  spawn,
  message,
  report,
  read,
  task,
  question,
  pr: prToolSchema,
  pr_watch: watch,
  pr_unwatch: watch.omit({ worker: true }),
  worker,
  manage,
  update,
  batch: z.strictObject({
    actions: z
      .array(z.looseObject({ tool: ref }))
      .min(1)
      .max(20),
  }),
};
