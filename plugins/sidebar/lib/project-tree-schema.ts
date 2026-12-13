import { z } from "zod";

/**
 * The part of the Initiatives `tree` RPC (version 1) the sidebar reads: which
 * threads each Initiative names. Other fields pass through unchecked, so the
 * sidebar keeps working as Initiatives adds to the tree.
 */
export const treeSchema = z.object({
  version: z.literal(1),
  projects: z.array(
    z.object({
      id: z.string().min(1).max(80),
      coordinatorThreadId: z.string().nullable(),
      nodes: z.array(z.object({ threadId: z.string().nullable() })),
    }),
  ),
});
export type ProjectTree = z.infer<typeof treeSchema>;
