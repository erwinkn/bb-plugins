import { z } from "zod";

// The subset of the Initiatives v1 tree needed for one row. The host's
// live threads supply activity timestamps without a second request.
export const initiativeSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string(),
  paused: z.boolean(),
  coordinatorThreadId: z.string().nullable(),
  appearance: z.object({ color: z.string().nullable() }).optional(),
  inFlight: z.number(),
  needsYou: z.number().optional(),
  opinions: z.number(),
  nodes: z.array(z.object({ threadId: z.string().nullable() })),
});
export type Initiative = z.infer<typeof initiativeSchema>;

export const treeSchema = z.object({
  version: z.literal(1),
  projects: z.array(
    initiativeSchema.extend({
      formerThreadIds: z.array(z.string()).optional(),
    }),
  ),
});
export type ProjectTree = z.infer<typeof treeSchema>;

export const snapshotSchema = z.object({
  threadIds: z.array(z.string().min(1).max(80)),
  projects: z.array(initiativeSchema),
});
export type InitiativeSnapshot = z.infer<typeof snapshotSchema>;
