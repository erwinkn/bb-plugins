import type { ProjectsDirectory } from "./projects-directory-schema";
import type { ThreadListing } from "./client-state";
import type { ThreadNode } from "./thread-tree";
import { sortTime } from "./status";

interface Repository {
  id: string;
  name: string;
  known: boolean;
  isPersonal: boolean;
}

interface ProjectGroup {
  id: string;
  name: string;
  isCrossRepoProject: boolean;
  color?: string;
  repo?: Repository;
  primaryRepoId?: string;
  pins: ThreadNode[];
  rows: ThreadNode[];
  drafts: Repository[];
  time: number;
}

// Resolve roots only: a worker stays with its parent across repository boundaries.
export function groupByProject(
  directory: ProjectsDirectory,
  repos: Map<string, Repository>,
  pins: ThreadNode[],
  rows: ThreadNode[],
  drafts: Repository[],
  { sortBy, sortDirection }: ThreadListing,
  projectOrder: readonly string[] = [],
) {
  const byId = new Map(directory.projects.map((project) => [project.id, project]));
  const byRepo = new Map<string, ProjectsDirectory["projects"][number]>();
  for (const project of directory.projects)
    for (const id of project.repoIds)
      if (!byRepo.has(id)) byRepo.set(id, project);

  const groups = new Map<string, ProjectGroup>();
  function resolve(repoId: string, threadId?: string) {
    const assigned = threadId && byId.get(directory.threadProjects[threadId]);
    const project = assigned || byRepo.get(repoId);
    const id = project ? `project:${project.id}` : `repo:${repoId}`;
    let group = groups.get(id);
    if (!group) {
      const repo = repos.get(repoId)!;
      group = {
        id,
        name: project?.name ?? repo.name,
        isCrossRepoProject: !!project,
        color: project?.color,
        repo: project ? undefined : repo,
        primaryRepoId: project
          ? project.repoIds.find((id) => repos.get(id)?.known)
          : repo.known ? repo.id : undefined,
        pins: [],
        rows: [],
        drafts: [],
        time: 0,
      };
      groups.set(id, group);
    }
    return group;
  }

  // Include hidden descendants in the group's last activity.
  function latest(node: ThreadNode): number {
    return node.children.reduce(
      (time, child) => Math.max(time, latest(child)),
      sortTime(node.thread, sortBy),
    );
  }
  for (const node of [...pins, ...rows]) {
    const group = resolve(node.thread.projectId, node.thread.id);
    (node.thread.isPinned ? group.pins : group.rows).push(node);
    group.time = Math.max(group.time, latest(node));
  }
  for (const draft of drafts) resolve(draft.id).drafts.push(draft);
  const rank = new Map(projectOrder.map((id, index) => [id, index]));
  return [...groups.values()].sort((a, b) =>
    (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size) ||
    Number(!!a.repo?.isPersonal) - Number(!!b.repo?.isPersonal) ||
    Number(!!b.pins.length) - Number(!!a.pins.length) ||
    (sortDirection === "ascending" ? a.time - b.time : b.time - a.time) ||
    a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

// Keep slots belonging to temporarily absent projects, e.g. while Drive is
// reconnecting or every thread in a project is snoozed.
export function mergeProjectOrder(saved: string[], visible: readonly string[]) {
  const present = new Set(visible);
  let index = 0;
  const order = saved.map(id => present.has(id) ? visible[index++]! : id);
  return [...order, ...visible.slice(index)];
}
