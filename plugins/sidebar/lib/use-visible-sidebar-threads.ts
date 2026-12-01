import { experimental_useSidebarThreads, type PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { useRef } from "react";

export function useVisibleSidebarThreads() {
  const state = experimental_useSidebarThreads();
  const previous = useRef<{ all: readonly PluginSidebarThread[]; visible: readonly PluginSidebarThread[] } | null>(null);
  const { threads } = state;
  // Host updates can replace the array while keeping its rows. The SDK test
  // harness can also update the same array in place.
  if (!previous.current || previous.current.all.length !== threads.length ||
      previous.current.all.some((thread, index) => thread !== threads[index])) {
    previous.current = { all: [...threads], visible: threads.filter(thread => !thread.isHidden) };
  }
  return { ...state, threads: previous.current.visible };
}
