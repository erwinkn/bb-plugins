import type { ProjectsDirectory } from "./projects-directory-schema";
import type { ThreadNode } from "./thread-tree";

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
}

// Resolve roots only: a worker stays with its parent across repository boundaries.
export function groupByProject(
  directory: ProjectsDirectory,
  repos: Map<string, Repository>,
  pins: ThreadNode[],
  rows: ThreadNode[],
  drafts: Repository[],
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
      };
      groups.set(id, group);
    }
    return group;
  }

  for (const node of [...pins, ...rows]) {
    const group = resolve(node.thread.projectId, node.thread.id);
    (node.thread.isPinned ? group.pins : group.rows).push(node);
  }
  for (const draft of drafts) resolve(draft.id).drafts.push(draft);

  const manual = new Map(projectOrder.map((id, index) => [id, index]));
  // The SDK exposes list order but no project creation date. Unknown
  // repositories came from the live thread list, so only their IDs are stable.
  const added = new Map<string, number>();
  for (const project of directory.projects)
    added.set(`project:${project.id}`, added.size);
  for (const repo of repos.values())
    if (repo.known) added.set(`repo:${repo.id}`, added.size);

  return [...groups.values()].sort((a, b) =>
    (manual.get(a.id) ?? manual.size) - (manual.get(b.id) ?? manual.size) ||
    Number(!!a.repo?.isPersonal) - Number(!!b.repo?.isPersonal) ||
    (added.get(a.id) ?? added.size) - (added.get(b.id) ?? added.size) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}
