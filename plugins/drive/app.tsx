import { definePluginApp, type ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import { QueryClientProvider } from "@tanstack/react-query";

import { driveQueryClient } from "./lib/query";
import { ProjectsSettings } from "./ui/projects-settings";
import { DriveTab } from "./ui/drive-tab";

function DrivePanel({ threadId }: ExperimentalThreadTabProps) {
  return (
    <QueryClientProvider client={driveQueryClient()}>
      <DriveTab key={threadId} threadId={threadId} />
    </QueryClientProvider>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "projects",
    title: "Projects",
    description: "Group repos to share a Project Drive and give their threads the same project context.",
    component: () => (
      <QueryClientProvider client={driveQueryClient()}>
        <ProjectsSettings />
      </QueryClientProvider>
    ),
  });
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
