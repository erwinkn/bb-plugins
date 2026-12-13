import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { parseArgs } from "node:util";
import { ZodError } from "zod";

import type { Projects } from "./projects";

const usage =
  [
    "bb drive projects list [--json]",
    "bb drive projects set <id> --name <name> [--repos <id1,id2,...>] [--color <color>] [--description <text>]",
    "bb drive projects delete <id>",
    "bb drive projects assign-thread <threadId> <projectId|none>",
    "bb drive projects thread-appearance <threadId> [--color <color|none>] [--icon <icon|none>]",
  ].join("\n") + "\n";

export function registerProjectsCli(bb: BbPluginApi, registry: () => Projects) {
  bb.cli.register({
    name: "drive",
    summary: "Manage shared Project Drives",
    commands: [{ name: "projects", summary: "Group repos and assign threads", usage }],
    async run([group, command, ...args]) {
      try {
        const invalid = { exitCode: 2, stderr: usage };
        if (group !== "projects") return invalid;
        const store = registry();
        const string = { type: "string" } as const;
        if (command === "list") {
          const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
          const config = store.read();
          const rows = config.projects.map((p) => [p.id, p.name, p.repoIds.join(", ")].join("\t"));
          const text = values.json ? JSON.stringify(config, null, 2) : rows.join("\n") || "No projects.";
          return { exitCode: 0, stdout: text + "\n" };
        }
        const [id, ...flags] = args;
        if (!id || id.startsWith("-")) return invalid;
        if (command === "set") {
          const { name, repos, color, description } = parseArgs({
            args: flags,
            options: { name: string, repos: string, color: string, description: string },
          }).values;
          if (!name) return invalid;
          await store.save(
            {
              id,
              name,
              ...(repos !== undefined && { repoIds: repos === "" ? [] : repos.split(",").map((r) => r.trim()) }),
              ...(color !== undefined && { color }),
              ...(description !== undefined && { description }),
            },
            true,
          );
        } else if (command === "delete" && !flags.length) {
          await store.delete(id);
        } else if (command === "assign-thread" && flags.length === 1 && flags[0]) {
          await store.assign({ threadId: id, projectId: flags[0] === "none" ? null : flags[0] });
        } else if (command === "thread-appearance") {
          const { color, icon } = parseArgs({ args: flags, options: { color: string, icon: string } }).values;
          if (!color && !icon) return invalid;
          await store.appearance({
            threadId: id,
            color: color === "none" ? null : color,
            icon: icon === "none" ? null : icon,
          });
        } else return invalid;
        return { exitCode: 0, stdout: `${command} ${id}\n` };
      } catch (error) {
        const message = error instanceof ZodError ? error.issues[0]?.message : String(error);
        return { exitCode: 1, stderr: `${message}\n` };
      }
    },
  });
}
