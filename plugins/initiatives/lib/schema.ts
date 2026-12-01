import { z } from "zod";

// Shared value schemas. Server code validates with them; frontend code imports
// only their inferred types.

export const REASONING_LEVELS = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "ultracode",
] as const;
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

export const PROFILE_KEYS = [
  "coordinator",
  ...WORK_KINDS,
  "reviewer",
  "reviewFallback",
] as const;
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

/**
 * Profiles by key. Older settings and policies read cleanly: the `experiment` and `investigation`
 * keys are ignored (R9), and `reviewOfClaude`, else `reviewOfGpt`, becomes `reviewer` unless that
 * is set. Every supplied legacy value is validated first, even when another one wins: a malformed one is carried over as `reviewer`, so editing the JSON still rejects it.
 */
const profilesSchema = z.preprocess(
  (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const stored = value as Record<string, unknown>;
    const retired: readonly string[] = [...LEGACY_WORK_KINDS, ...LEGACY_REVIEWER_KEYS];
    const profiles = Object.fromEntries(Object.entries(stored).filter(([key]) => !retired.includes(key)));
    const supplied = LEGACY_REVIEWER_KEYS.map((key) => stored[key]).filter((entry) => entry !== undefined && entry !== null);
    const malformed = supplied.find((entry) => !profileSchema.safeParse(entry).success);
    if (malformed !== undefined) profiles.reviewer = malformed;
    else if (profiles.reviewer === undefined || profiles.reviewer === null) {
      if (supplied.length) profiles.reviewer = supplied[0];
    }
    return profiles;
  },
  z.partialRecord(z.enum(PROFILE_KEYS), profileSchema).default({}),
);

/**
 * Only profiles remain tunable; batching, retention and warming are gone —
 * BB owns message delivery and native lifecycle. Old stored policies carrying
 * the removed keys are normalized on read by `storedPolicySchema`.
 */
export const policySchema = z
  .object({ profiles: profilesSchema })
  .strict();
export type Policy = z.infer<typeof policySchema>;
export const DEFAULT_POLICY: Policy = policySchema.parse({});
/** Reads historical policy blobs; unknown removed keys are dropped. */
export const storedPolicySchema = z.object({ profiles: profilesSchema });

const line = (max: number) => z.string().trim().min(1).max(max);

/**
 * The options of a question for the user (initiative_question, a blocked report): each a label
 * and what picking it means. The answer names its option by label, so labels are unique, as
 * decisionSchema checks them.
 */
export const answerOptionsSchema = z.array(z.object({ label: line(200), consequences: z.string().max(1000) }).strict()).max(6)
  .superRefine((options, ctx) => {
    const seen = new Set<string>();
    options.forEach((option, index) => {
      const key = option.label.replace(/\s+/g, " ").toLowerCase();
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: [index, "label"], message: `Option labels must be unique; "${option.label}" repeats an earlier option.` });
      seen.add(key);
    });
  });

/** User-editable project framing, shown in the panel and seeds a fresh coordinator. */
export const projectContextSchema = z
  .object({
    vision: z.string().trim().max(2000).default(""),
    objectives: z.array(line(500)).max(12).default([]),
    ideas: z.array(line(500)).max(12).default([]),
  })
  .strict();
export type ProjectContext = z.infer<typeof projectContextSchema>;
export const EMPTY_PROJECT_CONTEXT: ProjectContext = {
  vision: "",
  objectives: [],
  ideas: [],
};

export const briefSchema = z
  .object({
    objective: line(4000),
    acceptanceCriteria: z.array(line(1000)).min(1).max(20),
    contextRefs: z.array(line(500)).max(30).default([]),
    areas: z
      .array(
        z
          .object({
            bbProjectId: line(80),
            paths: z.array(line(300)).max(20).default([]),
          })
          .strict(),
      )
      .min(1)
      .max(10),
    constraints: z.array(line(1000)).max(20).default([]),
    verification: z.array(line(1000)).min(1).max(20),
  })
  .strict();
export type Brief = z.infer<typeof briefSchema>;

export const handoffSchema = z
  .object({
    summary: line(4000),
    workspaceRevision: line(200),
    files: z.array(line(300)).max(30).default([]),
    openQuestions: z.array(line(500)).max(10).default([]),
    nextSteps: z.array(line(500)).max(10).default([]),
    dirtyFiles: z.array(line(300)).max(30).default([]),
    recoveryArtifacts: z.array(line(500)).max(10).default([]),
    pendingCommands: z.array(line(1000)).max(10).default([]),
    verificationRevision: line(200).optional(),
  })
  .strict();
export type Handoff = z.infer<typeof handoffSchema>;

/** A final message is stored up to this length; longer ones keep their head and tail. */
export const FINAL_MESSAGE_MAX = 20000;

export const reportSchema = z
  .object({
    outcome: z.enum(["succeeded", "blocked", "failed"]),
    summary: line(2000),
    evidence: z
      .array(
        z
          .object({
            kind: z.enum(["check", "artifact", "observation"]),
            label: line(300),
            result: z.enum(["passed", "failed", "skipped"]).optional(),
            detail: z.string().max(1000).optional(),
            ref: z.string().max(500).optional(),
          })
          .strict(),
      )
      .max(30)
      .default([]),
    blocker: z
      .object({
        question: line(1000),
        context: line(2000),
        /** W476: what the user can pick, which the coordinator asks them (W555), and the worker's pick; stored beside the report (assignments.blocker_options). */
        options: answerOptionsSchema.optional(),
        recommendation: z.string().max(1000).optional(),
      })
      .strict()
      .optional(),
    handoff: handoffSchema,
    pendingBackgroundWork: z.array(line(300)).max(10).default([]),
    /** The report text (T136, D417): the worker's initiative_report text, else its final message captured when its turn ends. */
    finalMessage: z.string().max(FINAL_MESSAGE_MAX).optional(),
    /** D417: recorded from the final message of a worker that never filed it; never sent. */
    captured: z.literal(true).optional(),
  })
  // W492: a blocked report without a blocker waits on its lead; W555: one with a blocker too, and the lead asks the user.
  .strict();
export type Report = z.infer<typeof reportSchema>;

export const HUMAN_ATTENTION = [
  "none",
  "needs-opinion",
  "second-pass",
] as const;
export type HumanAttention = (typeof HUMAN_ATTENTION)[number];

export const lightweightDecisionSchema = z.object({
  description: line(2000),
  madeBy: z.enum(["user", "agent"]),
}).strict();
export type LightweightDecision = z.infer<typeof lightweightDecisionSchema>;

export const decisionFieldsSchema = z
  .object({
    title: line(200),
    humanAttention: z.enum(HUMAN_ATTENTION).default("none"),
    blocksTaskIds: z.array(line(40)).max(20).default([]),
    // An open question for the user.
    question: z.string().max(1000).optional(),
    context: z.string().max(2000).optional(),
    options: z
      .array(
        z
          .object({ label: line(200), consequences: z.string().max(1000) })
          .strict(),
      )
      .max(6)
      .default([]),
    recommendation: z.string().max(1000).optional(),
    // A decision already taken.
    outcome: z.string().max(1000).optional(),
    rationale: z.string().max(2000).optional(),
    tradeoff: z.string().max(1000).optional(),
    revisitReason: z.string().max(1000).optional(),
    deadline: z.string().datetime({ offset: true }).optional(),
  })
  .strict();
export const decisionSchema = decisionFieldsSchema.superRefine((value, ctx) => {
  const seen = new Set<string>();
  value.options.forEach((option, index) => {
    const key = option.label.replace(/\s+/g, " ").toLowerCase();
    if (seen.has(key))
      ctx.addIssue({
        code: "custom",
        path: ["options", index, "label"],
        message: `Option labels must be unique; "${option.label}" repeats an earlier option.`,
      });
    seen.add(key);
  });
  if (value.humanAttention === "needs-opinion") {
    if (!value.question?.trim())
      ctx.addIssue({
        code: "custom",
        path: ["question"],
        message: "A question for the user is required.",
      });
    if (!value.context?.trim())
      ctx.addIssue({
        code: "custom",
        path: ["context"],
        message: "Explain the context in plain words.",
      });
  } else {
    if (!value.outcome?.trim())
      ctx.addIssue({
        code: "custom",
        path: ["outcome"],
        message: "State the decision that was taken.",
      });
    if (!value.rationale?.trim())
      ctx.addIssue({
        code: "custom",
        path: ["rationale"],
        message: "Explain why.",
      });
  }
  if (value.humanAttention === "second-pass" && !value.revisitReason?.trim())
    ctx.addIssue({
      code: "custom",
      path: ["revisitReason"],
      message: "Say why it deserves a second pass.",
    });
});
export type Decision = z.infer<typeof decisionSchema>;

/** Historical only: retained workers are gone, but old rows still carry the blob. */
export const retentionSchema = z
  .object({
    reason: line(500),
    wakeCondition: line(500),
    deadline: z.string().datetime({ offset: true }),
  })
  .strict();
export type Retention = z.infer<typeof retentionSchema>;

/** Where a new native thread runs. Reuse pins a known environment id. */
export const environmentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("project-default") }).strict(),
  z.object({ type: z.literal("reuse"), environmentId: line(80) }).strict(),
  z.object({ type: z.literal("worktree") }).strict(),
]);
export type EnvironmentChoice = z.infer<typeof environmentSchema>;

/** W499: what a worker's assignment records of a host placement: the host id and its checkout or a new worktree. */
export const placementRecordSchema = z.union([
  z.object({ hostId: z.string().min(1), path: z.string().min(1) }).strict(),
  z.object({ hostId: z.string().min(1), worktree: z.literal(true) }).strict(),
]);
export type PlacementRecord = z.infer<typeof placementRecordSchema>;

export const TASK_STATUSES = [
  "planned",
  "in_progress",
  "blocked",
  "awaiting_acceptance",
  "done",
  "cancelled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const ASSIGNMENT_STATES = [
  // Recorded before the BB call; a crash here leaves an uncertain operation.
  "dispatching",
  // The brief is in BB's native queue behind a busy worker.
  "queued",
  "running",
  // Historical: idle without a report is now derived from native status, not stored.
  "idle_no_report",
  "reported",
  "accepted",
  "rejected",
  // Historical: a user stop is recorded as "cancelled" now; native Stop belongs to BB.
  "stopped",
  "cancelled",
  "failed",
] as const;
export type AssignmentState = (typeof ASSIGNMENT_STATES)[number];

export const WORKER_STATES = [
  // Live rows are written as "active" or "retired"; native status is read live.
  // "idle", "retained" and "retiring" survive only on historical rows.
  "active",
  "idle",
  "retained",
  "retiring",
  "retired",
] as const;
export type WorkerState = (typeof WORKER_STATES)[number];

export const ROUTES = ["fresh", "continue", "fork", "generation", "checkpoint"] as const;
export type Route = (typeof ROUTES)[number];
