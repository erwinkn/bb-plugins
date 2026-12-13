import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { MIGRATIONS, PrWatchStore } from "./server/store";
import { PrWatchService } from "./server/service";
import { POLL_INTERVAL_MS } from "./server/watch-state";
import type { GraphQl } from "./server/github";

const watchSummarySchema = z.object({
  url: z.string(),
  watcherThreadId: z.string(),
  repo: z.string(),
  number: z.number().int().positive(),
  muted: z.boolean(),
  ended: z.enum(["MERGED", "CLOSED"]).nullable(),
  title: z.string().nullable(),
  isDraft: z.boolean().nullable(),
  head: z.string().nullable(),
  passed: z.boolean().nullable(),
  failing: z.array(z.string()),
  mergeable: z.enum(["mergeable", "conflicting", "unknown"]).nullable(),
  lastReadAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const rpcContract = defineRpcContract({
  list: {
    input: z.object({
      threadId: z.string().min(1).optional(),
      includeMuted: z.boolean().optional(),
    }),
    output: z.object({ watches: z.array(watchSummarySchema) }),
  },
  watch: {
    input: z.object({
      pr: z.string().min(1),
      threadId: z.string().min(1),
    }),
    output: z.object({ watch: watchSummarySchema }),
  },
  unwatch: {
    input: z.object({
      pr: z.string().min(1),
      threadId: z.string().min(1),
    }),
    output: z.object({ ok: z.boolean(), url: z.string() }),
  },
});

export interface PrWatchPluginOptions {
  graph?: GraphQl;
  pollIntervalMs?: number;
  now?: () => number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

const USAGE = [
  "Usage:",
  "  bb pr-watch watch <pr> [--thread <id>] [--json]",
  "  bb pr-watch unwatch <pr> [--thread <id>] [--json]",
  "  bb pr-watch list [--thread <id>] [--all] [--json]",
  "  bb pr-watch poll [--json]",
  "",
  "<pr> may be a GitHub PR URL (https://github.com/owner/repo/pull/123) or owner/repo#123.",
].join("\n");

interface ParsedCliArgs {
  flags: Map<string, string>;
  booleans: Set<string>;
  positionals: string[];
}

function parseCliArgs(argv: string[]): ParsedCliArgs {
  const flags = new Map<string, string>();
  const booleans = new Set<string>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const raw = arg.slice(2);
    const eq = raw.indexOf("=");
    const name = eq === -1 ? raw : raw.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : raw.slice(eq + 1);
    if (name === "thread") {
      const value = inlineValue ?? argv[i + 1];
      if (!value || (inlineValue === undefined && value.startsWith("--"))) {
        throw new Error("--thread requires a value.");
      }
      flags.set(name, value);
      if (inlineValue === undefined) i += 1;
    } else if (inlineValue === undefined && (name === "json" || name === "all" || name === "help")) {
      booleans.add(name);
    } else {
      throw new Error(`Unknown option --${name}.`);
    }
  }
  return { flags, booleans, positionals };
}

export function createPlugin(options: PrWatchPluginOptions = {}) {
  return async function plugin(bb: BbPluginApi) {
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS);
    const store = new PrWatchStore(db);
    const service = new PrWatchService(store, {
      sdk: bb.sdk,
      log: bb.log,
      graph: options.graph,
      now: options.now,
    });

    bb.rpc.register(rpcContract, {
      list: ({ threadId, includeMuted }) => ({ watches: service.list({ threadId, includeMuted }) }),
      watch: ({ pr, threadId }) => ({ watch: service.watch(pr, threadId) }),
      unwatch: ({ pr, threadId }) => {
        const result = service.unwatch(pr, threadId);
        return { ok: result.removed, url: result.url };
      },
    });

    bb.agents.configure(() => ({
      tools: ["pr_watch", "pr_unwatch", "pr_watches"],
      skills: [],
    }));

    bb.agents.registerTool({
      name: "pr_watch",
      description:
        "Subscribe this thread to a GitHub pull request so BB wakes the thread automatically when CI checks, reviews, comments, merge conflicts, draft status, or merge/close state change.",
      parameters: z.object({
        pr: z
          .string()
          .min(1)
          .describe("GitHub PR URL (https://github.com/owner/repo/pull/123) or owner/repo#123."),
      }),
      presentation: {
        label: { pending: "Watching PR", completed: "Watching PR" },
        icon: { glyph: "GitPullRequest" },
      },
      execute({ pr }, ctx) {
        try {
          const watch = service.watch(pr, ctx.threadId);
          return JSON.stringify({ ok: true, watch });
        } catch (error) {
          return { content: [{ type: "text", text: errorMessage(error) }], isError: true };
        }
      },
    });

    bb.agents.registerTool({
      name: "pr_unwatch",
      description: "Stop watching a GitHub pull request in this thread.",
      parameters: z.object({
        pr: z
          .string()
          .min(1)
          .describe("GitHub PR URL (https://github.com/owner/repo/pull/123) or owner/repo#123."),
      }),
      presentation: {
        label: { pending: "Unwatching PR", completed: "Unwatched PR" },
        icon: { glyph: "GitPullRequest" },
      },
      execute({ pr }, ctx) {
        try {
          const result = service.unwatch(pr, ctx.threadId);
          return JSON.stringify({ ok: true, removed: result.removed, url: result.url });
        } catch (error) {
          return { content: [{ type: "text", text: errorMessage(error) }], isError: true };
        }
      },
    });

    bb.agents.registerTool({
      name: "pr_watches",
      description: "List active GitHub pull request watches for this thread, or for all threads when all is true.",
      parameters: z.object({
        all: z.boolean().optional().describe("When true, list active PR watches across all threads."),
      }),
      presentation: {
        label: { pending: "Listing PR watches", completed: "Listed PR watches" },
        icon: { glyph: "GitPullRequest" },
        suppress: true,
      },
      execute({ all }, ctx) {
        const watches = service.list(all ? {} : { threadId: ctx.threadId });
        return JSON.stringify({ watches });
      },
    });

    bb.cli.register({
      name: "pr-watch",
      summary: "Watch GitHub PRs and wake BB threads on CI, review, comment, conflict, or merge changes",
      commands: [
        { name: "watch", summary: "Subscribe a thread to a PR", usage: "bb pr-watch watch <pr> [--thread <id>]" },
        { name: "unwatch", summary: "Stop watching a PR", usage: "bb pr-watch unwatch <pr> [--thread <id>]" },
        { name: "list", summary: "List active PR watches", usage: "bb pr-watch list [--thread <id>] [--all]" },
        { name: "poll", summary: "Poll active PR watches immediately", usage: "bb pr-watch poll" },
      ],
      async run(argv, ctx) {
        try {
          const parsed = parseCliArgs(argv);
          const json = parsed.booleans.has("json");
          const [command, ...rest] = parsed.positionals;
          if (!command || command === "help" || parsed.booleans.has("help")) {
            return { exitCode: 0, stdout: USAGE };
          }
          const resolvedThread = parsed.flags.get("thread") ?? ctx.threadId;
          switch (command) {
            case "watch": {
              const pr = rest[0];
              if (!pr) return { exitCode: 1, stderr: USAGE };
              if (!resolvedThread) {
                return { exitCode: 1, stderr: "No thread. Pass --thread <id> or run inside a BB thread." };
              }
              const watch = service.watch(pr, resolvedThread);
              return {
                exitCode: 0,
                stdout: json
                  ? JSON.stringify(watch)
                  : `Watching ${watch.repo}#${watch.number} (${watch.url}) for thread ${watch.watcherThreadId}.`,
              };
            }
            case "unwatch": {
              const pr = rest[0];
              if (!pr) return { exitCode: 1, stderr: USAGE };
              if (!resolvedThread) {
                return { exitCode: 1, stderr: "No thread. Pass --thread <id> or run inside a BB thread." };
              }
              const result = service.unwatch(pr, resolvedThread);
              return {
                exitCode: 0,
                stdout: json
                  ? JSON.stringify(result)
                  : result.removed
                    ? `Unwatched ${result.url} for thread ${resolvedThread}.`
                    : `No active watch found for ${result.url} on thread ${resolvedThread}.`,
              };
            }
            case "list": {
              const all = parsed.booleans.has("all");
              const filterThread = all ? undefined : resolvedThread;
              const watches = service.list(filterThread ? { threadId: filterThread } : {});
              return {
                exitCode: 0,
                stdout: json
                  ? JSON.stringify(watches)
                  : watches.length === 0
                    ? "No active PR watches."
                    : watches
                        .map(
                          (w) =>
                            `${w.repo}#${w.number}  ${w.watcherThreadId}  ${w.passed === true ? "ci:pass" : w.failing.length ? `ci:fail(${w.failing.join(",")})` : "ci:pending"}  ${w.url}`,
                        )
                        .join("\n"),
              };
            }
            case "poll": {
              const report = await service.poll({ force: true });
              return {
                exitCode: 0,
                stdout: json
                  ? JSON.stringify(report)
                  : `Polled ${report.polledPrs} PR(s): ${report.wakesSent} wake(s) sent, ${report.wakesFailed} failed.`,
              };
            }
            default:
              return { exitCode: 1, stderr: USAGE };
          }
        } catch (error) {
          return { exitCode: 1, stderr: errorMessage(error) };
        }
      },
    });

    bb.events.on("thread.archived", ({ thread }) => {
      service.cleanupThread(thread.id);
    });
    bb.events.on("thread.deleted", ({ thread }) => {
      service.cleanupThread(thread.id);
    });

    const intervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
    bb.background.service("pr-watch", {
      async start(signal) {
        while (!signal.aborted) {
          try {
            await service.poll();
          } catch (error) {
            bb.log.warn(`PR watch poll loop error: ${errorMessage(error)}`);
          }
          await sleepAbortable(intervalMs, signal);
        }
      },
    });

    bb.onDispose(() => {
      service.dispose();
    });
  };
}

export default createPlugin();
