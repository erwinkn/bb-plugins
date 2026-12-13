import { useEffect, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { insertAtEdge, type Insertion } from "./thread-dnd";
import { compareThreads } from "./status";
import type { ThreadNode } from "./thread-tree";

const idOf = (node: ThreadNode) => node.thread.id;
interface PinMove extends Insertion {
  previousThreadId: string | null;
  nextThreadId: string | null;
}

type SavedPin = { pinSortKey: string | null; updatedAt: number };

// Use the returned BB sort key until the host list catches up. Apply any
// outstanding gestures over those confirmed keys, in submission order.
export function usePinOrder(roots: ThreadNode[], report: (cause: unknown) => void) {
  const sdk = useSdk();
  const [moves, setMoves] = useState<PinMove[]>([]);
  const [saved, setSaved] = useState<ReadonlyMap<string, SavedPin>>(() => new Map());
  useEffect(() => {
    if (!saved.size) return;
    const pending = new Map(saved);
    const live = new Map(roots.map(({ thread }) => [thread.id, thread]));
    for (const [id, pin] of saved) {
      const row = live.get(id);
      if (!row || row.pinSortKey === pin.pinSortKey || row.updatedAt > pin.updatedAt)
        pending.delete(id);
    }
    if (pending.size !== saved.size) setSaved(pending);
  }, [roots, saved]);

  const pinned = useMemo(() => {
    let order = roots;
    if (saved.size) {
      order = roots.map(node => {
        const pin = saved.get(node.thread.id);
        if (!pin || node.thread.updatedAt > pin.updatedAt) return node;
        return { ...node, thread: { ...node.thread, pinSortKey: pin.pinSortKey } };
      }).sort((a, b) => compareThreads(a.thread, b.thread));
    }
    for (const move of moves) order = insertAtEdge(order, move, idOf);
    return order;
  }, [roots, moves, saved]);

  const { mutate } = useMutation({
    scope: { id: "sidebar-pin-order" },
    mutationFn: (move: PinMove) => sdk.threads.reorderPinned({
      threadId: move.activeId,
      previousThreadId: move.previousThreadId,
      nextThreadId: move.nextThreadId,
    }),
    onSuccess: (rows, move) => {
      const pin = rows.find(row => row.id === move.activeId);
      if (pin) setSaved(current => new Map(current).set(pin.id, {
        pinSortKey: pin.pinSortKey, updatedAt: pin.updatedAt,
      }));
    },
    onError: report,
    onSettled: (_rows, _error, move) => {
      setMoves(current => current.filter(item => item !== move));
    },
  });

  function reorderPin(move: Insertion, groups: ReadonlyMap<string, string>) {
    // BB owns one global sequence. A project's immediate visual neighbours
    // can have other projects' pins between them. Use the actual neighbours
    // at the target, skipping pins BB excludes from its root list.
    const all = pinned.filter(node => groups.has(node.thread.id));
    const group = groups.get(move.activeId);
    const local = all.filter(node => groups.get(node.thread.id) === group);
    if (insertAtEdge(local, move, idOf) === local) return;
    const next = insertAtEdge(all, move, idOf);
    const at = next.findIndex(node => node.thread.id === move.activeId);
    const request = {
      ...move,
      previousThreadId: next[at - 1]?.thread.id ?? null,
      nextThreadId: next[at + 1]?.thread.id ?? null,
    };
    setMoves(current => [...current, request]);
    mutate(request);
  }

  return { pinned, reorderPin };
}
