import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const PROVIDER_ID = "acp-antigravity";
export const POOL_CHANGED_CHANNEL = "antigravity:changed";

export const usageWindowKindSchema = z.enum(["five-hour", "weekly", "custom"]);
export const usageWindowGroupSchema = z.enum(["gemini", "third-party", "other"]);

export const usageWindowSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: usageWindowKindSchema,
  group: usageWindowGroupSchema,
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
});

export type UsageWindow = z.infer<typeof usageWindowSchema>;

export const usageSnapshotSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    accountEmail: z.string().nullable(),
    windows: z.array(usageWindowSchema),
    fetchedAt: z.string(),
  }),
  z.object({ status: z.literal("not_installed") }),
  z.object({ status: z.literal("unauthenticated") }),
  z.object({ status: z.literal("expired") }),
  z.object({
    status: z.literal("error"),
    message: z.string(),
    // A link agy asks the user to open (Google account verification). Absent
    // from caches persisted before it existed.
    verificationUrl: z.string().nullable().optional(),
  }),
]);

export type UsageSnapshot = z.infer<typeof usageSnapshotSchema>;

export const signInFlowSchema = z.object({
  id: z.string(),
  mode: z.enum(["add", "reauth"]),
  accountId: z.string(),
  label: z.string().nullable(),
  phase: z.enum(["starting", "waiting", "verifying", "succeeded", "failed"]),
  authorizationUrl: z.string().nullable(),
  message: z.string().nullable(),
  active: z.boolean(),
});

export type SignInFlow = z.infer<typeof signInFlowSchema>;

export const accountSummarySchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  email: z.string().nullable(),
  managed: z.boolean(),
  enabled: z.boolean(),
  signedIn: z.boolean(),
  exhausted: z.boolean(),
  pinnedThreadCount: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  lastUsedAt: z.number().int().nonnegative().nullable(),
  lastAssignedAt: z.number().int().nonnegative().nullable(),
  usage: usageSnapshotSchema.nullable(),
  observedAt: z.number().int().nonnegative().nullable(),
});

export type AccountSummary = z.infer<typeof accountSummarySchema>;

export const poolStatusSchema = z.object({
  installed: z.boolean(),
  accounts: z.array(accountSummarySchema),
  flow: signInFlowSchema.nullable(),
});

export type PoolStatus = z.infer<typeof poolStatusSchema>;

export const appContract = defineRpcContract({
  // `bb plugin rpc call` sends null when given no input, so read-only methods
  // accept null as well as an object.
  status: {
    input: z.object({}).strict().nullable(),
    output: poolStatusSchema,
  },
  refreshUsage: {
    input: z
      .object({
        accountId: z.string().min(1).optional(),
        force: z.boolean().optional(),
      })
      .strict()
      .nullable(),
    output: poolStatusSchema,
  },
  signInStart: {
    input: z
      .object({
        accountId: z.string().min(1).optional(),
        label: z.string().max(80).optional(),
      })
      .strict(),
    output: poolStatusSchema,
  },
  signInSubmit: {
    input: z.object({ flowId: z.string().min(1), response: z.string() }).strict(),
    output: poolStatusSchema,
  },
  signInCancel: {
    input: z.object({ flowId: z.string().min(1) }).strict(),
    output: poolStatusSchema,
  },
  updateAccount: {
    input: z
      .object({
        accountId: z.string().min(1),
        label: z.string().max(80).optional(),
        enabled: z.boolean().optional(),
      })
      .strict(),
    output: poolStatusSchema,
  },
  removeAccount: {
    input: z.object({ accountId: z.string().min(1) }).strict(),
    output: poolStatusSchema,
  },
});
