import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { withQueries } from "./lib/queries";
import { SettingsSection } from "./app/settings";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "servers",
    title: "MCP Servers",
    icon: "Plug02",
    path: "servers",
    component: withQueries(() => (
      <main className="h-full overflow-y-auto p-4 md:p-5">
        <div className="mx-auto w-full max-w-3xl"><SettingsSection /></div>
      </main>
    )),
  });
  app.slots.settingsSection({
    id: "servers",
    title: "Servers",
    component: withQueries(SettingsSection),
  });
});
