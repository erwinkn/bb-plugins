import { join } from "node:path";

import type { DriveScope } from "../shared/files";
import type { DriveProject, ProjectsConfig } from "../shared/projects";
import { DriveError } from "./drive-fs";

/**
 * Where a thread's two drives live:
 *
 * - Thread Drive: its root thread's BB storage folder, `<dataDir>/thread-storage/<rootThreadId>/`.
 *   A coordinator and every child and grandchild it spawns resolve to the same root, so they
 *   share one folder.
 * - Project Drive: `<dataDir>/project-drives/<projectId>/`, shared by every thread of the project.
 */

/** Parent hops at most; a deeper chain resolves to the thread reached there. */
export const MAX_DEPTH = 20;
/** How long a resolution serves RPCs before it is walked again (a thread can be moved under another). */
const FRESH_MS = 60_000;
const ID = /^[A-Za-z0-9_-]{1,120}$/u;

export type ThreadFacts = { parentThreadId: string | null; projectId: string | null };
export type Resolution = { rootThreadId: string; projectId: string | null };
type Known = Resolution & { parentThreadId: string | null; at: number };

export class Scopes {
  private known = new Map<string, Known>();
  private pending = new Map<string, Promise<Resolution>>();
  /** Bumped by `forget`: a walk that started before it must not write its answers back. */
  private generation = 0;

  constructor(
    readonly dataDir: string,
    private readonly getThread: (threadId: string) => Promise<ThreadFacts>,
    private readonly projects: () => ProjectsConfig,
  ) {}

  // Cache only BB ancestry and repo IDs. Every lookup overlays the latest registry,
  // so even a walk in flight sees changes without losing a grandchild's known root.
  projectFor(threadId: string, resolution: Resolution): DriveProject | null {
    const { projects, threadProjects } = this.projects();
    const override = (id: string) => Object.hasOwn(threadProjects, id) ? threadProjects[id] : undefined;
    const assigned = override(resolution.rootThreadId) ?? override(threadId);
    return projects.find((p) => p.id === assigned)
      ?? projects.find((p) => resolution.projectId && p.repoIds.includes(resolution.projectId))
      ?? null;
  }

  threadRoot(rootThreadId: string) {
    if (!ID.test(rootThreadId)) throw new DriveError("Unknown thread.");
    return join(this.dataDir, "thread-storage", rootThreadId);
  }

  projectRoot(projectId: string) {
    if (!ID.test(projectId)) throw new DriveError("Unknown project.");
    return join(this.dataDir, "project-drives", projectId);
  }

  /** A drive's folder and the id its change signals carry. */
  async drive(threadId: string, scope: DriveScope, expectedProjectId?: string): Promise<{ root: string; scopeId: string }> {
    const resolution = await this.resolve(threadId);
    const { rootThreadId } = resolution;
    if (scope === "thread") return { root: this.threadRoot(rootThreadId), scopeId: rootThreadId };
    const projectId = this.projectFor(threadId, resolution)?.id ?? resolution.projectId;
    if (expectedProjectId !== undefined && expectedProjectId !== projectId)
      throw new DriveError("This thread’s Project Drive changed. Reopen the Drive tab.");
    if (!projectId) throw new DriveError("This thread has no project.");
    return { root: this.projectRoot(projectId), scopeId: projectId };
  }

  /**
   * A resolution walked within FRESH_MS, or a new walk; `fresh` walks again from the thread up,
   * trusting no cached ancestor. Concurrent callers share one walk.
   */
  resolve(threadId: string, fresh = false): Promise<Resolution> {
    if (!ID.test(threadId)) return Promise.reject(new DriveError("Unknown thread."));
    const cached = this.known.get(threadId);
    if (cached && !fresh && Date.now() - cached.at < FRESH_MS)
      return Promise.resolve({ rootThreadId: cached.rootThreadId, projectId: cached.projectId });
    const running = this.pending.get(threadId);
    if (running) return running;
    const walk = this.walk(threadId, fresh).finally(() => {
      if (this.pending.get(threadId) === walk) this.pending.delete(threadId);
    });
    this.pending.set(threadId, walk);
    return walk;
  }

  /** Drops every resolution: a thread moved, and with it everything below it. */
  forget() {
    this.generation++;
    this.known.clear();
    this.pending.clear();
  }

  /**
   * Follows `parentThreadId` up to the root, stopping at a cycle, a missing parent, or MAX_DEPTH.
   * Every thread passed on the way learns the same root, unless the cap cut the walk short.
   */
  private async walk(threadId: string, fresh: boolean): Promise<Resolution> {
    const generation = this.generation;
    let start: ThreadFacts;
    try {
      start = await this.getThread(threadId);
    } catch {
      throw new DriveError("Unknown thread.");
    }
    const chain: { id: string; parentThreadId: string | null; projectId: string | null }[] = [
      { id: threadId, ...start },
    ];
    let parent = start.parentThreadId,
      root = threadId,
      capped = false;
    const seen = new Set([threadId]);
    for (let depth = 0; parent && !seen.has(parent); depth++) {
      if (depth >= MAX_DEPTH) {
        capped = true;
        break;
      }
      seen.add(parent);
      // A parent resolved recently already knows its root.
      const cached = fresh ? undefined : this.known.get(parent);
      if (cached && Date.now() - cached.at < FRESH_MS) {
        root = cached.rootThreadId;
        break;
      }
      let facts: ThreadFacts;
      try {
        facts = await this.getThread(parent);
      } catch {
        break; // A deleted or unreadable parent: the last thread reached is the root.
      }
      chain.push({ id: parent, ...facts });
      root = parent;
      parent = facts.parentThreadId;
    }
    if (generation !== this.generation) return { rootThreadId: root, projectId: start.projectId };
    if (this.known.size > 10_000) this.known.clear();
    const at = Date.now();
    for (const thread of capped ? chain.slice(0, 1) : chain)
      this.known.set(thread.id, { rootThreadId: root, projectId: thread.projectId, parentThreadId: thread.parentThreadId, at });
    return { rootThreadId: root, projectId: start.projectId };
  }

  /**
   * For `bb.agents.configure`, which is synchronous: the last resolution, whatever its age, while
   * the thread's parent is the one it was resolved with; else a best guess from the context. A
   * thread with no parent is its own root; a child whose parent is known takes the parent's root;
   * otherwise its parent stands for the root until a walk finishes (`guessed`).
   */
  peek(
    thread: { id: string; parentThreadId: string | null },
    projectId: string | null,
  ): Resolution & { guessed: boolean } {
    if (!thread.parentThreadId) return { rootThreadId: thread.id, projectId, guessed: false };
    const known = this.known.get(thread.id);
    if (known && known.parentThreadId === thread.parentThreadId)
      return { rootThreadId: known.rootThreadId, projectId: projectId ?? known.projectId, guessed: false };
    const parent = this.known.get(thread.parentThreadId);
    return { rootThreadId: parent?.rootThreadId ?? thread.parentThreadId, projectId, guessed: !parent };
  }
}
