import { z } from "zod";

// Shared value schemas. Server code validates with them; frontend code imports
// only their inferred types.

export const REASONING_LEVELS = ["none", "low", "medium", "high", "xhigh", "max", "ultra", "ultracode"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

export const profileSchema = z
  .object({
    providerId: z.string().min(1).max(80),
    model: z.string().min(1).max(120),
    reasoningLevel: z.enum(REASONING_LEVELS),
    // Omitted preserves native defaults/inheritance; explicit choices travel
    // with the profile, including user task overrides.
    serviceTier: z.enum(["default", "fast"]).optional(),
  })
  .strict();
export type Profile = z.infer<typeof profileSchema>;

/** What a work assignment is for; selects its default profile. */
export const WORK_KINDS = ["implementation", "ui", "philosopher", "straightforward", "mechanical"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];
/** Profile keys and stored work kinds retired by R9 (W538): read as implementation, never errors. */
export const LEGACY_WORK_KINDS = ["experiment", "investigation"] as const;
export const canonicalWorkKind = (kind: string): WorkKind =>
  (WORK_KINDS as readonly string[]).includes(kind) ? (kind as WorkKind) : "implementation";

/**
 * What a coordinator asks for when it spawns work: a role, not a model. Settings map
 * each kind to a profile key, so swapping models is a settings change only.
 */
export const WORKER_KINDS = ["worker", "ui", "philosopher", "fast", "very-fast"] as const;
export type WorkerKind = (typeof WORKER_KINDS)[number];
/** A stored kind from before R9 (explorer, experimenter, investigator, analyst) is history, not input: it reads back as worker, with no migration. */
export const canonicalWorkerKind = (kind: string): WorkerKind =>
  (WORKER_KINDS as readonly string[]).includes(kind) ? (kind as WorkerKind) : "worker";
export const workerKindSchema = z.enum(WORKER_KINDS);
export const DEFAULT_WORKER_KIND: WorkerKind = "worker";

/** Immutable for the life of a worker, across reuse, forks, and generations. */
export const ROLES = ["work", "review"] as const;
export type Role = (typeof ROLES)[number];

/** Checkout coordination metadata, independent of native permissions. */
export const ASSIGNMENT_ACCESS = ["read-only", "write"] as const;
export type AssignmentAccess = (typeof ASSIGNMENT_ACCESS)[number];

export const PROFILE_KEYS = ["coordinator", ...WORK_KINDS, "reviewer", "reviewFallback"] as const;
export type ProfileKey = (typeof PROFILE_KEYS)[number];
/** Reviewer keys from before one reviewer role served every worker model: read as `reviewer` (the Claude one wins), never errors. */
export const LEGACY_REVIEWER_KEYS = ["reviewOfClaude", "reviewOfGpt"] as const;

/** The stored profile key behind each worker kind (the JSON keys predate the roles). */
export const WORKER_KIND_PROFILE: Record<WorkerKind, WorkKind> = {
  worker: "implementation",
  ui: "ui",
  philosopher: "philosopher",
  fast: "straightforward",
  "very-fast": "mechanical",
};

/** How Settings names each stored key; the JSON keys predate the roles and stay as they are. */
export const PROFILE_ROLE_LABELS: Record<ProfileKey, string> = {
  coordinator: "Coordinator",
  implementation: "Worker",
  ui: "UI worker",
  philosopher: "Philosopher",
  straightforward: "Fast worker",
  mechanical: "Very fast worker",
  reviewer: "Reviewer",
  reviewFallback: "Fallback reviewer",
};

export const DEFAULT_PROFILES: Record<ProfileKey, Profile> = {
  coordinator: {
    providerId: "acp-antigravity",
    model: "gemini-4-neon",
    reasoningLevel: "high",
  },
  implementation: {
    providerId: "codex",
    model: "gpt-6.2-astra",
    reasoningLevel: "high",
  },
  ui: {
    providerId: "claude-code",
    model: "claude-opus-5-5",
    reasoningLevel: "high",
  },
  philosopher: {
    providerId: "acp-antigravity",
    model: "gemini-4-neon",
    reasoningLevel: "high",
  },
  // Fast: Sonnet for small, well-specified changes.
  straightforward: {
    providerId: "claude-code",
    model: "claude-sonnet-5-5",
    reasoningLevel: "high",
  },
  // Very fast: Haiku for lookups, scans, renames and simple scripted checks.
  mechanical: {
    providerId: "claude-code",
    model: "claude-haiku-5-5",
    reasoningLevel: "high",
  },
  // One reviewer for every worker model; pair a complementary one per Initiative in its Models section.
  reviewer: {
    providerId: "acp-antigravity",
    model: "gemini-4-neon",
    reasoningLevel: "high",
  },
  // Opus, not Fable: an ordinary review round is general work (Erwin, 2026-11-13). Runs a round the reviewer above can't (usage limit, model unavailable, W537).
  reviewFallback: {
    providerId: "claude-code",
    model: "claude-opus-5-5",
    reasoningLevel: "high",
  },
};

export const PR_STAGES = ["working", "in-review", "ready-for-review", "ready-for-erwin", "experiment"] as const;
export type WorkerGroup = "needs" | "working" | "waiting" | "done" | "stopped" | "idle";

export function parsePolicy(json: string): Partial<Record<ProfileKey, Profile>> {
  return parseProfiles(JSON.parse(json).profiles ?? {}, false);
}
export function parseProfiles(
  profiles: Record<string, unknown>,
  validate = true,
): Partial<Record<ProfileKey, Profile>> {
  const known: Partial<Record<ProfileKey, Profile>> = {};
  for (const key of PROFILE_KEYS) {
    const value =
      profiles[key] ?? (key === "reviewer" ? (profiles.reviewOfClaude ?? profiles.reviewOfGpt) : undefined);
    if (value !== undefined) known[key] = validate ? profileSchema.parse(value) : (value as Profile);
  }
  return known;
}

export interface Report {
  outcome: "done" | "failed" | "blocked";
  summary: string;
  report: string;
  question?: string;
  options?: { label: string; consequences: string }[];
  recommendation?: string;
}

export function parseReport(raw: string | null, options: string | null = null, onLead = false): Report | null {
  if (!raw) return null;
  const r = JSON.parse(raw);
  const parsedOpts = options ? JSON.parse(options) : null;
  const question = onLead ? undefined : (r.question ?? r.blocker?.question);
  const opts = parsedOpts ? parsedOpts.options : r.options;
  const recommendation = parsedOpts ? parsedOpts.recommendation : r.recommendation;
  return {
    outcome: r.outcome === "succeeded" ? "done" : r.outcome,
    summary: r.summary ?? "",
    report: r.report ?? r.finalMessage ?? r.handoff?.summary ?? r.summary ?? "",
    ...(question !== undefined && question !== null ? { question } : {}),
    ...(opts !== undefined && opts !== null ? { options: opts } : {}),
    ...(recommendation !== undefined && recommendation !== null ? { recommendation } : {}),
  };
}
