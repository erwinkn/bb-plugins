import type { Profile, ProfileKey } from "../shared/types";
import { reviewerCommand } from "./settings";

export type ModelFamily = "gemini" | "claude" | "codex" | "other";
export type HostCandidate = { id: string; name: string; type?: string; machineProviderId?: string | null; route?: unknown | null };
export type ReviewerOpts = { fxAvailable: (model: string) => boolean; isOut: (profile: { providerId: string; model: string }) => boolean };
const NEON_AGY: Profile = { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" };
const sameProfile = (a: { providerId: string; model: string }, b: { providerId: string; model: string }) =>
  a.providerId === b.providerId && a.model === b.model;
export const modelFamily = (providerId: string, model: string): ModelFamily =>
  /claude/i.test(model) ? "claude"
    : /^gpt-/i.test(model) ? "codex"
      : /gemini/i.test(model) ? "gemini"
        : providerId === "acp-fx" || providerId === "acp-antigravity" ? "gemini"
          : providerId === "claude-code" ? "claude"
            : providerId === "codex" ? "codex"
              : "other";
export function isLocalHostEntry(h: HostCandidate): boolean {
  if ((h.route !== undefined && h.route !== null) || (h.machineProviderId !== undefined && h.machineProviderId !== null)) return false;
  if (h.type !== undefined && h.type !== "persistent") return false;
  return h.route === null || h.machineProviderId === null;
}
export function isTargetHostLocal(hosts: readonly HostCandidate[], targetHostId?: string): boolean {
  if (!targetHostId) return false;
  const target = hosts.find((h) => h.id === targetHostId);
  return target ? isLocalHostEntry(target) : false;
}
export const routeProfile = (p: Profile, fxAvailable: (model: string) => boolean): Profile =>
  p.providerId === "acp-fx" && !fxAvailable(p.model) ? { ...p, providerId: "acp-antigravity" } : p;
function resolveGeminiReviewer(configured: Profile, opts: ReviewerOpts): { primary: Profile; fallback: Profile | null } {
  const base = modelFamily(configured.providerId, configured.model) === "gemini" ? configured : { ...NEON_AGY, providerId: "acp-fx" };
  if (base.providerId !== "acp-fx" && base.providerId !== "acp-antigravity") return { primary: base, fallback: null };
  const fx: Profile = { ...base, providerId: "acp-fx" }, agy: Profile = { ...base, providerId: "acp-antigravity" };
  const canFx = opts.fxAvailable(base.model), canAgy = !opts.isOut(agy);
  if (base.providerId === "acp-fx") return canFx ? { primary: fx, fallback: agy } : { primary: agy, fallback: null };
  return !canAgy && canFx ? { primary: fx, fallback: null } : { primary: agy, fallback: canFx ? fx : null };
}
export function resolveReviewerPair(
  worker: { providerId: string; model: string },
  profiles: Record<ProfileKey, Profile>,
  opts: ReviewerOpts,
): { mode: "gemini-only" | "standard" | "codex"; primary: Profile; fallback: Profile | null } {
  const family = modelFamily(worker.providerId, worker.model);
  if (family === "gemini" || family === "codex")
    return { mode: family === "gemini" ? "gemini-only" : "codex", ...resolveGeminiReviewer(profiles.reviewer, opts) };
  const p0 = routeProfile(profiles.reviewer, opts.fxAvailable), f0 = routeProfile(profiles.reviewFallback, opts.fxAvailable);
  const primary = opts.isOut(p0) ? f0 : p0;
  return { mode: "standard", primary, fallback: sameProfile(primary, f0) ? null : f0 };
}
export function formatReviewerGuidance(
  worker: { providerId: string; model: string },
  profiles: Record<ProfileKey, Profile>,
  opts: ReviewerOpts,
): string {
  const { mode, primary, fallback } = resolveReviewerPair(worker, profiles, opts);
  if (mode === "codex")
    return "Review policy: Self-review thoroughly before reporting; do not spawn a reviewer subagent by default. If you genuinely need a second opinion on a tricky or high-risk change, use:\n" + reviewerCommand(primary);
  const lines = mode === "gemini-only" ? ["Review with Gemini 4 Neon only (never another model family)."] : [];
  lines.push("Reviewer command\n" + reviewerCommand(primary));
  if (fallback) lines.push("Fallback reviewer command\n" + reviewerCommand(fallback));
  return lines.join("\n\n");
}
export function runtimeFallbackTarget(
  worker: { providerId: string; model: string },
  current: { providerId: string; model: string },
  profiles: Record<ProfileKey, Profile>,
  fxAvailable: (model: string) => boolean,
  isOut: (profile: { providerId: string; model: string }) => boolean = () => false,
): Profile | null {
  const family = modelFamily(worker.providerId, worker.model);
  let secondary: Profile | null = null;
  if (family === "gemini" || family === "codex") {
    const base = modelFamily(profiles.reviewer.providerId, profiles.reviewer.model) === "gemini" ? profiles.reviewer : NEON_AGY;
    if (current.model !== base.model) return null;
    if (current.providerId === "acp-fx") secondary = { ...base, providerId: "acp-antigravity" };
    else if (current.providerId === "acp-antigravity" && fxAvailable(base.model)) secondary = { ...base, providerId: "acp-fx" };
  } else {
    const cfg = profiles.reviewer, routed = cfg.providerId === "acp-fx" ? { ...cfg, providerId: "acp-antigravity" } : cfg;
    if (!sameProfile(current, cfg) && !sameProfile(current, routed)) return null;
    secondary = routeProfile(profiles.reviewFallback, fxAvailable);
  }
  return !secondary || sameProfile(secondary, current) || isOut(secondary) ? null : secondary;
}

export type ReviewerFailure = { reason: "quota" | "auth" | "unavailable" | "out"; detail: string };

/** The structured classification BB stores with a provider error (`provider/error.errorInfo`). */
export interface ErrorInfo {
  category: string;
  providerCode: string | null;
}

/** What the failure events tell beyond the stored error. */
export interface FailureHint {
  error?: string | null;
  errorInfo?: ErrorInfo | null;
  /** `turn.failed`'s rate-limit snapshot: a blocked window is a quota, not a passing 429. */
  rateLimitBlocked?: boolean;
  /** When the latest of the snapshot's blocked windows resets. */
  resetsAtMs?: number | null;
  /** `thread.failed`'s DTO parent: a thread whose parent is no worker is dropped before any RPC. */
  parentThreadId?: string | null;
  /** True when triggered by `turn.failed` (as opposed to terminal `thread.failed`). */
  fromTurnFailed?: boolean;
}

const QUOTA_CATEGORIES = new Set(["billing", "budget-exceeded"]);
// Provider phrasing for an exhausted subscription or balance (Muse, Claude Code, Codex), not a
// passing per-minute limit, Claude's server throttle ("… (not your usage limit)") or an
// unrelated quota ("Disk quota exceeded").
const QUOTA_TEXT =
  /(?<!not your )usage limit|(?:subscription|usage|account|plan) quota|quota (?:exhausted|has been exhausted)|exceeded your (?:current )?quota|hit your (?:(?:usage|session|weekly|daily|monthly|\d+-hour) )?limit|out of credits|insufficient (?:credits|balance|funds)|credit balance is too low|spend(?:ing)? limit/iu;
// A per-minute limit says so even when it borrows quota words ("You exceeded your current quota … per minute").
const PER_MINUTE_TEXT = /per[ -]minute/iu;
const UNAVAILABLE_TEXT =
  /model_not_found|unknown model|no such model|\bmodel\b[^\n]{0,60}\b(?:not found|does not exist|is not supported)/iu;

/**
 * Whether a failure keeps a reviewer from running at all. A provider's own category decides
 * first: billing or budget is quota; a rate limit is quota only when the window is blocked or
 * the text says the usage limit or quota is spent (a per-minute 429 passes); any other category
 * it names (overloaded, a dropped connection, an internal error) is transient and left to BB's
 * own retry. Without a category (or with "unknown" or "bad-request"), the text decides; text
 * that names neither is transient too.
 */
export function classifyReviewerFailure(
  errorInfo: ErrorInfo | null,
  message: string | null,
  rateLimitBlocked = false,
): ReviewerFailure | null {
  const detail = (message ?? errorInfo?.category ?? "").trim().replace(/\s+/gu, " ").slice(0, 300);
  if (rateLimitBlocked) return { reason: "quota", detail };
  const quotaText = !!message && QUOTA_TEXT.test(message) && !PER_MINUTE_TEXT.test(message);
  if (errorInfo && QUOTA_CATEGORIES.has(errorInfo.category)) return { reason: "quota", detail };
  if (errorInfo?.category === "rate-limit")
    return rateLimitBlocked || quotaText ? { reason: "quota", detail } : null;
  if (errorInfo?.category === "unauthorized") return { reason: "auth", detail };
  if (errorInfo?.providerCode === "model_not_found") return { reason: "unavailable", detail };
  if (errorInfo && errorInfo.category !== "unknown" && errorInfo.category !== "bad-request") return null;
  if (message && UNAVAILABLE_TEXT.test(message)) return { reason: "unavailable", detail };
  return quotaText ? { reason: "quota", detail } : null;
}

/** How long a reviewer stays out when its error names no reset time. */
export const OUTAGE_DEFAULT_MS = 60 * 60_000;
/** A reset further out than this (a weekly window plus a day) is misread text: the default applies. */
const OUTAGE_MAX_MS = 8 * 24 * 60 * 60_000;
// The plugin_flags row's time is the reset time, not when it was set.
const ISO_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/gu;
const EPOCH_SECONDS = /\|(\d{10})\b/gu;
const RELATIVE =
  /\b(?:try again|resets?|retry) in ((?:\d+ ?(?:days?|d|hours?|hrs?|h|minutes?|mins?|m)\b[ ,]*(?:and )?)+)/giu;
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000 };

/**
 * When a reviewer's quota comes back: the latest blocked rate-limit window's reset (the
 * provider's own account state), else the latest time the error names (an ISO time, Claude's
 * "|<epoch seconds>", "try again in 2 hours 5 minutes"), else an hour from now. A time already
 * past or over 8 days away is no reset.
 */
export function outageResetAt(text: string | null, windowResetMs: number | null = null, now = Date.now()): number {
  const valid = (at: number) => at > now && at <= now + OUTAGE_MAX_MS;
  if (windowResetMs !== null && valid(windowResetMs)) return windowResetMs;
  const times: number[] = [];
  for (const [iso] of (text ?? "").matchAll(ISO_TIME)) times.push(Date.parse(iso));
  for (const [, seconds] of (text ?? "").matchAll(EPOCH_SECONDS)) times.push(Number(seconds) * 1000);
  for (const [, span] of (text ?? "").matchAll(RELATIVE))
    times.push(
      now +
        [...span!.matchAll(/(\d+) ?([dhm])/giu)].reduce(
          (sum, [, n, unit]) => sum + Number(n) * UNIT_MS[unit!.toLowerCase()]!,
          0,
        ),
    );
  const future = times.filter(valid);
  return future.length ? Math.max(...future) : now + OUTAGE_DEFAULT_MS;
}
