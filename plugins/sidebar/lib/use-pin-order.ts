import { useMutation } from "@tanstack/react-query";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { updateState } from "./client-state";
import {
  insertAtEdge,
  mergeVisibleOrder as mergePinOrder,
  type Insertion,
  type ThreadDndLookup,
} from "./thread-dnd";
import type { ThreadNode } from "./thread-tree";

const idOf = (node: ThreadNode) => node.thread.id;

export function usePinOrder(pinned: ThreadNode[], { pinGroups, threadById }: ThreadDndLookup) {
  const sdk = useSdk();
  // Mirror eligible moves to BB in gesture order. Its keys and responses
  // never override the sidebar's revisioned preference.
  const { mutate } = useMutation({
    scope: { id: "sidebar-pin-order" },
    mutationFn: (args: Parameters<typeof sdk.threads.reorderPinned>[0]) =>
      sdk.threads.reorderPinned(args),
  });

  return (move: Insertion) => {
    // Two pins can be adjacent in a project but separated in the global list.
    const group = pinGroups.get(move.activeId);
    const local = pinned.filter(node => pinGroups.get(idOf(node)) === group);
    if (insertAtEdge(local, move, idOf) === local) return;
    const next = insertAtEdge(pinned, move, idOf);
    updateState(current => ({
      ...current,
      pinOrder: mergePinOrder(current.pinOrder, next.map(idOf)),
    }));

    // BB excludes direct children of pins from its reorder API.
    const roots = next.filter(({ thread }) =>
      !thread.parentThreadId || !threadById.get(thread.parentThreadId)?.isPinned,
    ).map(idOf);
    const at = roots.indexOf(move.activeId);
    if (at < 0 || !roots.includes(move.targetId)) return;
    mutate({
      threadId: move.activeId,
      previousThreadId: roots[at - 1] ?? null,
      nextThreadId: roots[at + 1] ?? null,
    });
  };
}
