import { z } from "zod";

import { PROJECT_COLORS, PROJECT_ID } from "./project-options";

export const projectId = z.string().regex(PROJECT_ID, "Use a lowercase project ID like equisafe.");
const bbId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,120}$/)
  .refine((id) => id !== "__proto__");
const color = z.union([
  z.enum(Object.keys(PROJECT_COLORS) as Array<keyof typeof PROJECT_COLORS>),
  z.string().regex(/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i),
]);
const icon = z.string().trim().min(1).max(100);
const appearance = z.strictObject({ color: color.optional(), icon: icon.optional() });
export const driveProject = appearance.extend({
  id: projectId,
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
  repoIds: z.array(bbId),
});
export type DriveProject = z.infer<typeof driveProject>;

export const projectsConfig = z
  .strictObject({
    version: z.literal(1),
    projects: z.array(driveProject),
    threadProjects: z.record(bbId, projectId).default({}),
    threadAppearance: z.record(bbId, appearance).default({}),
  })
  .superRefine(({ projects }, ctx) => {
    const ids = new Set<string>();
    const repos = new Set<string>();
    for (const project of projects) {
      if (ids.has(project.id)) ctx.addIssue({ code: "custom", message: `Duplicate project ID: ${project.id}` });
      ids.add(project.id);
      for (const id of project.repoIds) {
        if (repos.has(id)) ctx.addIssue({ code: "custom", message: `Duplicate repo: ${id}` });
        repos.add(id);
      }
    }
  });
export type ProjectsConfig = z.infer<typeof projectsConfig>;

export const threadProject = z.strictObject({ threadId: bbId, projectId: projectId.nullable() });
export const threadAppearance = z.strictObject({ threadId: bbId, color: color.nullish(), icon: icon.nullish() });
export const bbRepo = z.object({ id: z.string(), name: z.string(), path: z.string().nullish() });
export type BbRepo = z.infer<typeof bbRepo>;
