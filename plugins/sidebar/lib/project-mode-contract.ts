import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { snapshotSchema } from "./project-tree-schema";

const projectId = z.string().min(1).max(80);

/**
 * What the sidebar asks its own server about Initiatives: which threads they
 * own, so the thread list can leave them to the Initiatives panel.
 */
export const projectModeContract = defineRpcContract({
  /**
   * Active Initiative rows and the ids of every thread the list hides: the ones the Initiatives
   * tree names (coordinators, workers, reviewers, member threads) and all
   * their descendants, archived or not. Answers at once from the server's
   * last snapshot and refreshes it in the background (a change is announced
   * on INITIATIVE_THREADS_CHANGED). `status` is "loading" until the first
   * read finishes, "failed" when that first read failed (no snapshot exists;
   * the client must not treat it as an answer), and "ready" once a snapshot
   * exists. `available` is false when Initiatives is confirmed not running.
   */
  initiativeThreads: {
    input: z.null(),
    output: snapshotSchema.extend({
      available: z.boolean(),
      status: z.enum(["loading", "failed", "ready"]),
    }),
  },
  /**
   * Initiatives announces a ledger change: the thread ids are read again
   * (within the walk interval).
   */
  initiativesChanged: {
    input: z.object({ projectId: projectId.optional() }),
    output: z.object({ ok: z.literal(true) }),
  },
});
