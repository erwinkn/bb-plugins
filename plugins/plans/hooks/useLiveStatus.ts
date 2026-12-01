import { experimental_useSidebarThreads } from "@get-bb/plugin-sdk/app";

export function useLiveStatus(threadId: string | null): string | null {
  const state = experimental_useSidebarThreads();
  const thread = state.threads.find((item) => item.id === threadId);
  if (!thread) return null;
  if (thread.hasPendingInteraction || thread.indicator === "waiting-for-input") return "Waiting for you";
  if (["runtime", "background-agent", "working-draft"].includes(thread.indicator)) return "Agent is working";
  return null;
}
