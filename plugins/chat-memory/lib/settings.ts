import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** D431: Regular compacts near 300k tokens (OptChat, the coordinators' mode, never compacts). */
export const REGULAR_COMPACT_TOKENS = 300_000;

export const settingsDescriptors = {
  retentionDays: {
    type: "number" as const,
    label: "Archived private memory retention (days)",
    description: "Expire personal and private worker logs after this many days archived and inactive. Shared memories stay available. Set to 0 to keep all history.",
    default: 30,
    experimental_schema: z.number().int().min(0),
  },
  regularCompactTokens: {
    type: "number" as const,
    label: "Regular compaction limit (tokens)",
    description: "When a turn of a thread with Regular memory ends with its context larger than this, the thread is compacted in place (BB's /compact) while idle, never mid-turn. Every request re-reads the whole context, so this caps what each one costs. A scope's own limit wins. 0 turns it off.",
    default: REGULAR_COMPACT_TOKENS,
    experimental_schema: z.number().int().min(0),
  },
  summarizerEffort: {
    type: "string" as const,
    label: "Summarizer effort",
    description: "GPT-6 Luna's reasoning effort when it builds the memory trees: high (D484: good lines, 90% of calls within 8 s) or xhigh (a little better, 90% within 26 s).",
    default: "high",
    experimental_schema: z.enum(["high", "xhigh"]),
  },
  summarizerConcurrency: {
    type: "number" as const,
    label: "Summarizer calls at once",
    description: "Maximum memory-tree summarizer calls running in parallel globally, shared fairly across all scopes.",
    default: 8,
    experimental_schema: z.number().int().min(1),
  },
};
export interface Settings {
  retentionDays: number;
  regularCompactTokens: number;
  summarizerEffort: "high" | "xhigh";
  summarizerConcurrency: number;
}
export const DEFAULT_SETTINGS: Settings = {
  retentionDays: 30,
  regularCompactTokens: REGULAR_COMPACT_TOKENS,
  summarizerEffort: "high",
  summarizerConcurrency: 8,
};

/** The settings as a synchronous snapshot, kept current on every change; the defaults until the first read lands. */
export function defineSettings(bb: BbPluginApi) {
  const handle = bb.settings.define(settingsDescriptors);
  const decode = (raw: Awaited<ReturnType<typeof handle.get>>): Settings => ({
    retentionDays: raw.retentionDays,
    regularCompactTokens: raw.regularCompactTokens,
    summarizerEffort: raw.summarizerEffort === "xhigh" ? "xhigh" : "high",
    summarizerConcurrency: raw.summarizerConcurrency,
  });
  // Wait for the saved retention setting before the first destructive sweep.
  let current = { ...DEFAULT_SETTINGS, retentionDays: 0 };
  let changed = false;
  handle.onChange((next) => {
    changed = true;
    current = decode(next);
  });
  const ready = handle.get().then(
    (raw) => {
      if (!changed) current = decode(raw);
    },
    (error) => bb.log.error(`Chat memory settings could not load: ${String(error)}`),
  );
  return { ready, current: () => current };
}
