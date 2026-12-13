// Port of bb apps/app/src/components/sidebar/useSectionThreadDnd.ts at
// desktop-v0.43.0 (MIT), with project and pin insertion previews.
import { pointerWithin } from "@dnd-kit/core";
import type {
  CollisionDetection,
  DragEndEvent,
  DragMoveEvent,
  DragOverEvent,
  DragStartEvent,
} from "@dnd-kit/core";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  DROP_SETTLE_MS,
  GROUP_AUTO_EXPAND_MS,
  NEST_BAND_ARMED_FRACTION,
  NEST_BAND_FRACTION,
  NEST_HOVER_DELAY_MS,
  PINNED_NEST_BAND_ARMED_FRACTION,
  PINNED_NEST_BAND_FRACTION,
  ThreadDndProjectionGate,
  decisionForEvent,
  isProjectGroup,
  projectCollisions,
  resolveRowDropState,
  resolveThreadRowNestCollisions,
} from "./thread-dnd";
import type {
  Insertion,
  ThreadDndLookup,
  ThreadDropDecision,
  ThreadNestTargetState,
} from "./thread-dnd";
import { reorderCollisionDetection, useReorderDnd } from "./use-reorder-dnd";

interface NestCandidate {
  threadId: string;
  ready: boolean;
  timeoutId: number | null;
}

function isCoarseActivatorEvent(event: Event | null | undefined): boolean {
  if (!event || typeof window === "undefined" || !("TouchEvent" in window))
    return false;
  return event instanceof (window as typeof window & { TouchEvent: typeof TouchEvent }).TouchEvent;
}

export interface ThreadDndRenderState {
  insertion: Insertion | null;
  dragMoved: boolean;
  nestTarget: { threadId: string; state: ThreadNestTargetState } | null;
  dragOverGroupKey: string | null;
  consumeClickSuppression: () => boolean;
}

export interface UseThreadDndOptions {
  enabled: boolean;
  lookup: ThreadDndLookup;
  onDrop: (decision: ThreadDropDecision) => void;
  onExpandGroup: (groupKey: string) => void;
  onExpandThread: (threadId: string) => void;
}

export function useThreadDnd({
  enabled,
  lookup,
  onDrop,
  onExpandGroup,
  onExpandThread,
}: UseThreadDndOptions) {
  const lookupRef = useRef<ThreadDndLookup>(lookup);
  lookupRef.current = lookup;
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;
  const onExpandGroupRef = useRef(onExpandGroup);
  onExpandGroupRef.current = onExpandGroup;
  const onExpandThreadRef = useRef(onExpandThread);
  onExpandThreadRef.current = onExpandThread;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const [activeId, setActiveId] = useState<string | null>(null);
  const [insertion, setInsertion] = useState<Insertion | null>(null);
  const [dragMoved, setDragMoved] = useState(false);
  const [dragOverGroupKey, setDragOverGroupKey] = useState<string | null>(null);
  const [nestTarget, setNestTarget] = useState<{
    threadId: string;
    state: ThreadNestTargetState;
  } | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const dragMovedRef = useRef(false);
  const armedNestThreadIdRef = useRef<string | null>(null);
  const coarsePointerRef = useRef(false);
  const dropSettleTimerRef = useRef<number | null>(null);
  const nestCandidateRef = useRef<NestCandidate | null>(null);
  const dwellTargetKeyRef = useRef<string | null>(null);
  const dwellTimerRef = useRef<number | null>(null);
  const projectionGateRef = useRef<ThreadDndProjectionGate | null>(null);
  if (!projectionGateRef.current)
    projectionGateRef.current = new ThreadDndProjectionGate();

  const [readyNestCandidate, setReadyNestCandidate] = useState<{
    threadId: string;
    generation: number;
  } | null>(null);
  const nestGenerationRef = useRef(0);

  const clearNestCandidate = useCallback(() => {
    const candidate = nestCandidateRef.current;
    if (candidate?.timeoutId != null)
      window.clearTimeout(candidate.timeoutId);
    nestCandidateRef.current = null;
    armedNestThreadIdRef.current = null;
    setReadyNestCandidate(null);
  }, []);

  const clearDropDwell = useCallback(() => {
    if (dwellTimerRef.current != null) {
      window.clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
    dwellTargetKeyRef.current = null;
  }, []);

  const clearDropSettle = useCallback(() => {
    if (dropSettleTimerRef.current != null) {
      window.clearTimeout(dropSettleTimerRef.current);
      dropSettleTimerRef.current = null;
    }
  }, []);

  const clearDropState = useCallback(() => {
    clearDropSettle();
    clearNestCandidate();
    clearDropDwell();
    setInsertion(null);
    setActiveId(null);
    setDragMoved(false);
    activeIdRef.current = null;
    dragMovedRef.current = false;
    armedNestThreadIdRef.current = null;
    setDragOverGroupKey(null);
    setNestTarget(null);
    projectionGateRef.current?.teardown();
  }, [clearDropSettle, clearNestCandidate, clearDropDwell]);

  const getNestBandFraction = useCallback(
    (threadId: string): number | null => {
      const activeThreadId = activeIdRef.current;
      if (!activeThreadId || threadId === activeThreadId) return null;
      const thread = lookupRef.current.threadById.get(threadId);
      if (!thread || thread.isArchived) return null;
      if (coarsePointerRef.current &&
          !(thread.isPinned && lookupRef.current.threadById.get(activeThreadId)?.isPinned))
        return 1;
      const armed =
        (readyNestCandidate?.threadId === threadId && nestCandidateRef.current?.ready) ||
        armedNestThreadIdRef.current === threadId;
      if (thread.isPinned)
        return armed
          ? PINNED_NEST_BAND_ARMED_FRACTION
          : PINNED_NEST_BAND_FRACTION;
      return armed ? NEST_BAND_ARMED_FRACTION : NEST_BAND_FRACTION;
    },
    [readyNestCandidate],
  );

  const holdNestCandidate = useCallback(
    (threadId: string | null): boolean => {
      const candidate = nestCandidateRef.current;
      if (threadId === null) {
        if (candidate?.timeoutId != null) window.clearTimeout(candidate.timeoutId);
        nestCandidateRef.current = null;
        return false;
      }
      if (!candidate || candidate.threadId !== threadId) {
        if (candidate?.timeoutId != null)
          window.clearTimeout(candidate.timeoutId);
        const timeoutId = window.setTimeout(() => {
          const pending = nestCandidateRef.current;
          if (!pending || pending.threadId !== threadId) return;
          pending.timeoutId = null;
          pending.ready = true;
          nestGenerationRef.current += 1;
          setReadyNestCandidate({
            threadId,
            generation: nestGenerationRef.current,
          });
        }, NEST_HOVER_DELAY_MS);
        nestCandidateRef.current = { threadId, ready: false, timeoutId };
        return false;
      }
      return candidate.ready;
    },
    [],
  );

  const collisionDetection = useCallback<CollisionDetection>(
    (args) => {
      const id = String(args.active.id);
      if (isProjectGroup(id)) return projectCollisions(args);
      const lookup = lookupRef.current;
      const pin = lookup.threadById.get(id)?.isPinned;
      return resolveThreadRowNestCollisions({
        collisions: pin ? pointerWithin(args) : reorderCollisionDetection(args),
        isPinnedTarget: target => !!pin && !!lookup.threadById.get(target)?.isPinned,
        droppableRects: args.droppableRects,
        pointerCoordinates: args.pointerCoordinates,
        getBandFraction: getNestBandFraction,
        holdNestCandidate,
      });
    },
    [getNestBandFraction, holdNestCandidate],
  );

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      if (!enabledRef.current) return;
      const id = String(event.active.id);
      clearDropSettle();
      clearNestCandidate();
      clearDropDwell();
      activeIdRef.current = id;
      dragMovedRef.current = false;
      setInsertion(null);
      setActiveId(id);
      setDragMoved(false);
      setDragOverGroupKey(null);
      setNestTarget(null);
      coarsePointerRef.current = isCoarseActivatorEvent(
        event.activatorEvent,
      );
      projectionGateRef.current?.bind();
    },
    [clearDropSettle, clearNestCandidate, clearDropDwell],
  );

  const handleDragOver = useCallback(
    (event: DragOverEvent) => {
      if (!enabledRef.current) return;
      const decision = decisionForEvent(lookupRef.current, event);
      const nextInsertion = decision?.kind === "project" || decision?.kind === "reorder-pin"
        ? decision : null;
      const nextRowDrop = resolveRowDropState(decision);
      const nextGroupKey =
        decision && "groupKey" in decision ? decision.groupKey : null;
      const nextKey = nextInsertion
        ? `insert:${nextInsertion.targetId}:${nextInsertion.edge}`
        : nextRowDrop
        ? `row:${nextRowDrop.threadId}:${nextRowDrop.state}`
        : nextGroupKey;
      if (nextKey === dwellTargetKeyRef.current) return;
      if (
        !projectionGateRef.current?.allow(
          dwellTargetKeyRef.current,
          nextKey,
        )
      )
        return;
      clearDropDwell();
      dwellTargetKeyRef.current = nextKey;
      armedNestThreadIdRef.current = nextRowDrop?.threadId ?? null;
      setDragOverGroupKey(nextGroupKey);
      setInsertion(nextInsertion);
      setNestTarget(nextRowDrop);
      const expand = (() => {
        if (decision?.kind === "nest" && nextRowDrop?.state === "valid")
          return () => onExpandThreadRef.current(decision.parentThreadId);
        if (nextGroupKey)
          return () => onExpandGroupRef.current(nextGroupKey);
        return null;
      })();
      if (expand) {
        dwellTimerRef.current = window.setTimeout(() => {
          dwellTimerRef.current = null;
          expand();
        }, GROUP_AUTO_EXPAND_MS);
      }
    },
    [clearDropDwell],
  );

  const handleDragMove = useCallback((event: DragMoveEvent) => {
    handleDragOver(event);
    if (dragMovedRef.current) return;
    dragMovedRef.current = true;
    setDragMoved(true);
    // A long-press context menu may already be open from the 450 ms row
    // long-press while the 200 ms touch drag stays armed; dismiss it on the
    // first move. The synthetic event lacks code === "Escape" so the dnd
    // Escape-to-cancel binding ignores it.
    if (typeof document !== "undefined")
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape" }),
      );
  }, [handleDragOver]);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (!enabledRef.current) {
        clearDropState();
        return;
      }
      const decision = dragMovedRef.current
        ? decisionForEvent(lookupRef.current, event)
        : null;
      if (decision?.kind === "reorder-pin" || decision?.kind === "project") {
        clearDropState();
        onDropRef.current(decision);
        return;
      }
      clearDropSettle();
      dropSettleTimerRef.current = window.setTimeout(() => {
        dropSettleTimerRef.current = null;
        clearDropState();
      }, DROP_SETTLE_MS);
      if (decision && decision.kind !== "rejected")
        onDropRef.current(decision);
    },
    [clearDropSettle, clearDropState],
  );

  const handleDragCancel = useCallback(() => {
    clearDropState();
  }, [clearDropState]);

  const { consumeClickSuppression, dndContextProps, onClickCapture, onEscape } =
    useReorderDnd(
      {
        onDragCancel: handleDragCancel,
        onDragEnd: handleDragEnd,
        onDragMove: handleDragMove,
        onDragOver: handleDragOver,
        onDragStart: handleDragStart,
      },
      {
        collisionDetection,
        isActive: () => activeIdRef.current != null,
      },
    );

  useEffect(
    () => () => {
      clearDropState();
    },
    [clearDropState],
  );

  return {
    activeId,
    dndContextProps,
    onClickCapture,
    onEscape,
    state: {
      insertion,
      dragMoved,
      nestTarget,
      dragOverGroupKey,
      consumeClickSuppression,
    } satisfies ThreadDndRenderState,
  };
}

export type { ThreadDropDecision };
