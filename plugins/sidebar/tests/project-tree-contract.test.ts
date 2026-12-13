import { expect, it } from "vitest";
import { initiativeThreadIds } from "../lib/initiative-threads";
import { treeSchema } from "../lib/project-tree-schema";
import { treeSchema as initiativesTreeSchema } from "../../initiatives/shared/contract";

// A tree as Initiatives serves it; both schemas must accept it, so the
// sidebar keeps reading what Initiatives writes without a runtime dependency.
const tree = {
  version: 1,
  projects: [
    {
      id: "p1", name: "Search", objective: "Find work", paused: false, coordinatorThreadId: "c",
      memberProjectIds: ["project-1"], inFlight: 1, remaining: 2, opinions: 0, revisit: 0, needsYou: 0,
      generation: 3, appearance: { icon: "Layers", color: "teal" }, retired: 1, formerThreadIds: ["old"],
      nodes: [
        { threadId: "c", label: "Coordinator", role: "coordinator", worker: null, parentWorker: null, state: "coordinating", bbProjectId: "project-1" },
        { threadId: "w", label: "Build", role: "work", worker: "W1", parentWorker: null, state: "active", bbProjectId: "project-1" },
        { threadId: null, label: "Talk", role: "adhoc", worker: null, parentWorker: null, state: "member", bbProjectId: "project-1" },
      ],
    },
  ],
};

it("reads the tree Initiatives serves, by both plugins' schemas", () => {
  expect(initiativesTreeSchema.parse(tree)).toEqual(tree);
  const parsed = treeSchema.parse(tree);
  expect(initiativeThreadIds(parsed).sort()).toEqual(["c", "old", "w"]);
  expect(parsed.projects[0]!.nodes.map((n) => n.threadId)).toEqual(["c", "w", null]);
});
