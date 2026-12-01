import { useEffect, useSyncExternalStore } from "react";
import { useLiveStatus } from "../hooks/useLiveStatus";
import { toast } from "sonner";
import { experimental_useAppPanel, useRealtime, type ExperimentalThreadHeaderRowProps, type PluginThreadActionRegistration } from "@get-bb/plugin-sdk/app";
import { usePlanList } from "../hooks/usePlanList";
import { STATUS_LABEL } from "../lib/plan-model";


export const PLAN_SUBMITTED = "plan-submitted";

function submittedPayload(payload: unknown): { id: string; threadId: string } | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  return typeof record.id === "string" && typeof record.threadId === "string"
    ? { id: record.id, threadId: record.threadId }
    : null;
}

/**
 * Thread header control: opens the review tab for this thread's plan and,
 * when an agent submits or revises a plan for the thread currently in view,
 * opens it without being asked. Other threads are never navigated.
 */
export function PlanHeaderState({ threadId }: ExperimentalThreadHeaderRowProps) {
  const liveStatus = useLiveStatus(threadId);
  const panel = experimental_useAppPanel();
  const list = usePlanList(threadId);
  const plan = list.plans?.find(plan => plan.threadId === threadId) ?? null;

  const open = (planId: string) =>
    panel.openTab({
      tab: PLAN_TAB,
      title: "Plan",
      params: { threadId, planId },
    });

  // The host deduplicates identical action+params opens, so every signal for
  // this thread may pass through: a rapid revision refocuses the same tab.
  useRealtime(PLAN_SUBMITTED, (payload) => {
    const submitted = submittedPayload(payload);
    if (submitted === null || submitted.threadId !== threadId) return;
    if (open(submitted.id)) toast("A plan is ready for review");
  });

  const planId = plan?.id;
  const label = plan && `Plan: ${plan.status === "approved" ? "Approved" : liveStatus ?? STATUS_LABEL[plan.status]}`;
  useEffect(() => {
    if (planId && label) return publish(threadId, { planId, label });
  }, [threadId, planId, label]);
  return null;
}

export const PLAN_TAB = { id: "review-plan", context: { kind: "thread" }, availability: "action" } as const;

// A pane owns its live reads and auto-opens its own tab. The host evaluates
// header actions together, so expose the latest item for each mounted pane.
type HeaderItem = { threadId: string; value: { planId: string; label: string } };
let items: readonly HeaderItem[] = [];
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(threadId: string, value: HeaderItem["value"]) {
  const item = { threadId, value };
  items = [item, ...items];
  listeners.forEach(listener => listener());
  return () => {
    items = items.filter(other => other !== item);
    listeners.forEach(listener => listener());
  };
}

export const headerAction: PluginThreadActionRegistration<readonly HeaderItem[]> = {
  id: "plan-status", title: "Plan", icon: "ListTodo", group: "review", placement: "header",
  useData: () => useSyncExternalStore(subscribe, () => items),
  item: ({ thread, data, experimental_panel }) => {
    const state = data.find(item => item.threadId === thread.id)?.value;
    return state === undefined ? null : {
      label: state.label, icon: "ListTodo",
      run: () => { experimental_panel.openTab({ tab: PLAN_TAB, params: { threadId: thread.id, planId: state.planId }, title: "Plan" }); },
    };
  },
};
