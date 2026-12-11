import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** BB 0.51.0's built-in `provider-acp` registers fx (`fx acp`) as `acp-fx`. */
export const PROVIDER_ID = "acp-fx";
export const POOL_CHANGED_CHANNEL = "fx:changed";

/**
 * What the last `fx status --json` said about an account's Google sign-in.
 * `unknown` until the first check; `error` when the check itself failed (it
 * never takes an account out of rotation on its own).
 */
export const authStateSchema = z.enum(["ok", "missing", "expired", "error", "unknown"]);
export type AuthState = z.infer<typeof authStateSchema>;

export const accountSummarySchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  fxHome: z.string(),
  /** `fxHome` with the home directory shortened to `~`. */
  fxHomeDisplay: z.string(),
  /** False for the imported `~/.fx` account, which can be disabled but not removed. */
  managed: z.boolean(),
  enabled: z.boolean(),
  /** A Google credential is on disk and fx has not reported it missing or expired. */
  signedIn: z.boolean(),
  auth: authStateSchema,
  authMessage: z.string().nullable(),
  checkedAt: z.number().int().nonnegative().nullable(),
  lastSignedInAt: z.number().int().nonnegative().nullable(),
  /** True when `lastSignedInAt` comes from the credential file's mtime, not a sign-in BB watched. */
  signedInAtEstimated: z.boolean(),
  /** Exact refresh-token expiry read from `google-auth.json`, when present. */
  refreshExpiresAt: z.number().int().nonnegative().nullable().optional(),
  cooldownUntil: z.number().int().nonnegative().nullable(),
  pinnedThreadCount: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  lastAssignedAt: z.number().int().nonnegative().nullable(),
});
export type AccountSummary = z.infer<typeof accountSummarySchema>;

export const signInFlowSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  label: z.string(),
  phase: z.enum(["starting", "waiting", "verifying", "succeeded", "failed"]),
  authorizationUrl: z.string().nullable(),
  message: z.string().nullable(),
  active: z.boolean(),
});
export type SignInFlow = z.infer<typeof signInFlowSchema>;

export const poolStatusSchema = z.object({
  installed: z.boolean(),
  accounts: z.array(accountSummarySchema),
  flow: signInFlowSchema.nullable(),
});
export type PoolStatus = z.infer<typeof poolStatusSchema>;

const accountId = z.string().min(1);
const label = z.string().max(80);

export const appContract = defineRpcContract({
  // `bb plugin rpc call` sends null when given no input.
  status: {
    input: z.object({}).strict().nullable(),
    output: poolStatusSchema,
  },
  refreshStatus: {
    input: z.object({ accountId: accountId.optional() }).strict().nullable(),
    output: poolStatusSchema,
  },
  addAccount: {
    input: z.object({ label, signIn: z.boolean().optional() }).strict(),
    output: poolStatusSchema,
  },
  signInStart: {
    input: z.object({ accountId }).strict(),
    output: poolStatusSchema,
  },
  signInSubmit: {
    input: z.object({ flowId: z.string().min(1), callbackUrl: z.string().max(8192) }).strict(),
    output: poolStatusSchema,
  },
  signInCancel: {
    input: z.object({ flowId: z.string().min(1) }).strict(),
    output: poolStatusSchema,
  },
  updateAccount: {
    input: z.object({ accountId, label: label.optional(), enabled: z.boolean().optional() }).strict(),
    output: poolStatusSchema,
  },
  removeAccount: {
    input: z.object({ accountId }).strict(),
    output: poolStatusSchema,
  },
});
