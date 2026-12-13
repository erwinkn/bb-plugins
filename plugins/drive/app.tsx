import { definePluginApp, type ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import { QueryClientProvider } from "@tanstack/react-query";

import { driveQueryClient } from "./lib/query";
import { DriveTab } from "./ui/drive-tab";

function DrivePanel({ threadId }: ExperimentalThreadTabProps) {
  return (
    <QueryClientProvider client={driveQueryClient()}>
      <DriveTab key={threadId} threadId={threadId} />
    </QueryClientProvider>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_tab({
    id: "drive",
    context: { kind: "thread" },
    availability: "fixed",
    title: "Drive",
    icon: "FolderOpen",
    tooltip: "Files this thread's family and project share",
    layout: "flush",
    component: DrivePanel,
  });
});
