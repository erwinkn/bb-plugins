import { z } from "zod";

export const PROJECTS_CHANGED = "projects-changed";

const appearance = z.object({
  color: z.string().optional(),
  icon: z.string().optional(),
});

export const projectsSnapshotSchema = z.object({
  version: z.literal(1),
  projects: z.array(appearance.extend({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().optional(),
    repoIds: z.array(z.string()),
  })),
  threadProjects: z.record(z.string(), z.string()).default({}),
  threadAppearance: z.record(z.string(), appearance).default({}),
});

export const directorySchema = projectsSnapshotSchema
  .omit({ version: true })
  .extend({ available: z.boolean() });
export type ProjectsDirectory = z.infer<typeof directorySchema>;
export const EMPTY_DIRECTORY: ProjectsDirectory = {
  available: false,
  projects: [],
  threadProjects: {},
  threadAppearance: {},
};
