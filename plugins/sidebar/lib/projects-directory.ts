import { isDeepStrictEqual } from "node:util";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  directorySchema,
  EMPTY_DIRECTORY,
  PROJECTS_CHANGED,
  projectsSnapshotSchema,
} from "./projects-directory-schema";
import { withReadTimeout } from "./read-timeout";

export const directoryContract = defineRpcContract({
  getProjectsDirectory: { input: z.null(), output: directorySchema },
  projectsChanged: { input: z.object({}).nullable(), output: z.object({ ok: z.literal(true) }) },
});

export function registerProjectsDirectory(bb: BbPluginApi) {
  let directory = EMPTY_DIRECTORY;
  let reading = false;
  let pending = false;

  // Serialize reads. Changes arriving during one read need just one follow-up.
  async function refresh() {
    if (reading) {
      pending = true;
      return;
    }
    reading = true;
    try {
      do {
        pending = false;
        let next = EMPTY_DIRECTORY;
        try {
          const { projects, threadProjects, threadAppearance } = await withReadTimeout(
            bb.sdk.plugins.callRpc({
              pluginId: "drive",
              method: "listProjects",
              input: {},
              outputSchema: projectsSnapshotSchema,
            }),
          );
          next = { available: true, projects, threadProjects, threadAppearance };
        } catch {
          // Drive is optional. Its next change can restore the directory.
        }
        if (!isDeepStrictEqual(next, directory)) {
          directory = next;
          bb.realtime.publish(PROJECTS_CHANGED, {});
        }
      } while (pending);
    } finally {
      reading = false;
    }
  }

  bb.rpc.register(directoryContract, {
    getProjectsDirectory: () => directory,
    projectsChanged: () => {
      void refresh();
      return { ok: true as const };
    },
  });
  void refresh();
}
