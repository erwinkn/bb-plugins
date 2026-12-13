import { randomUUID } from "node:crypto";
import { readFileSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";

import {
  projectsConfig,
  projectId,
  threadProject,
  threadAppearance,
  type DriveProject,
  type ProjectsConfig,
} from "../shared/projects";

/** One registry per plugin load. Only committed snapshots are visible to synchronous agent configuration. */
export class Projects {
  private current?: ProjectsConfig;
  private pending = Promise.resolve();
  private readonly path: string;

  constructor(
    private readonly directory: string,
    private readonly changed: () => void,
  ) {
    this.path = join(directory, "projects.json");
  }

  read(): ProjectsConfig {
    if (!this.current) {
      try {
        this.current = projectsConfig.parse(JSON.parse(readFileSync(this.path, "utf8")));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          throw new Error(`Cannot read projects.json: ${String(error)}`);
        this.current = { version: 1, projects: [], threadProjects: {}, threadAppearance: {} };
      }
    }
    return this.current;
  }

  /** Serialize read-modify-write across CLI and RPC. A failed write leaves the previous snapshot intact. */
  private update(edit: (draft: ProjectsConfig) => void) {
    const write = this.pending.then(async () => {
      const current = this.read();
      const draft = structuredClone(current);
      edit(draft);
      const next = projectsConfig.parse(draft);
      if (isDeepStrictEqual(next, current)) return current;
      await fs.mkdir(this.directory, { recursive: true });
      const tmp = `${this.path}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        await fs.rename(tmp, this.path);
      } catch (error) {
        await fs.unlink(tmp).catch(() => {});
        throw error;
      }
      this.current = next;
      this.changed();
      return next;
    });
    this.pending = write.then(
      () => {},
      () => {},
    );
    return write;
  }

  // CLI edits preserve omitted fields, whereas a form save replaces the full project.
  save(input: Pick<DriveProject, "id" | "name"> & Partial<DriveProject>, merge = false) {
    return this.update(({ projects }) => {
      const index = projects.findIndex((p) => p.id === input.id);
      const previous = merge ? projects[index] : undefined;
      const claimed = new Set(input.repoIds ?? previous?.repoIds);
      for (const p of projects) p.repoIds = p.repoIds.filter((id) => !claimed.has(id));
      const project = { ...previous, ...input, repoIds: [...claimed] };
      projects[index < 0 ? projects.length : index] = project;
    });
  }

  delete(id: string) {
    projectId.parse(id);
    return this.update((draft) => {
      draft.projects = draft.projects.filter((p) => p.id !== id);
      for (const [thread, assigned] of Object.entries(draft.threadProjects))
        if (assigned === id) delete draft.threadProjects[thread];
    });
  }

  assign(input: z.infer<typeof threadProject>) {
    const { threadId, projectId } = threadProject.parse(input);
    return this.update((draft) => {
      if (projectId === null) delete draft.threadProjects[threadId];
      else {
        if (!draft.projects.some((p) => p.id === projectId)) throw new Error(`Unknown project: ${projectId}`);
        draft.threadProjects[threadId] = projectId;
      }
    });
  }

  appearance(input: z.infer<typeof threadAppearance>) {
    const patch = threadAppearance.parse(input);
    return this.update(({ threadAppearance }) => {
      const { threadId } = patch;
      const next = { ...threadAppearance[threadId] };
      for (const key of ["color", "icon"] as const) {
        const value = patch[key];
        if (value === null) delete next[key];
        else if (value !== undefined) next[key] = value;
      }
      if (next.color || next.icon) threadAppearance[threadId] = next;
      else delete threadAppearance[threadId];
    });
  }
}
