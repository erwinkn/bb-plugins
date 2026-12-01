import type {
  Account,
  AccountQuota,
  AccountSummary,
  FamilyQuota,
  LimitWindow,
  ModelFamily,
} from "./contracts.js";
import type { QuotaRejection } from "./provider-adapter.js";

const PREFIX = "anthropic-ratelimit-unified-";
const SCOPED_HEADER =
  /^anthropic-ratelimit-unified-7d_(.+)-(utilization|reset|status)$/u;

interface ScopedHeaderValues {
  utilization: number | null;
  resetAt: number | null;
  status: string | null;
}

function parseNumber(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function epochMilliseconds(value: number): number {
  return Math.round(value < 1_000_000_000_000 ? value * 1_000 : value);
}

export function parseReset(value: string | number | null): number | null {
  if (value === null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return epochMilliseconds(value);
  }
  if (value.trim() === "") return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return epochMilliseconds(numeric);
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export function modelFamily(model: string | null): ModelFamily {
  if (model === null) return "other";
  const normalized = model.toLowerCase();
  if (normalized.includes("fable")) return "fable";
  if (normalized.includes("sonnet")) return "sonnet";
  if (normalized.includes("opus")) return "opus";
  if (normalized.includes("haiku")) return "haiku";
  return "other";
}

function scopedHeaderValues(headers: Headers): ScopedHeaderValues | null {
  const buckets = new Map<string, ScopedHeaderValues>();
  for (const [name, value] of headers) {
    const match = SCOPED_HEADER.exec(name.toLowerCase());
    const bucket = match?.[1];
    const field = match?.[2];
    if (bucket === undefined || field === undefined) continue;
    const current = buckets.get(bucket) ?? {
      utilization: null,
      resetAt: null,
      status: null,
    };
    if (field === "utilization") current.utilization = parseNumber(value);
    if (field === "reset") current.resetAt = parseReset(value);
    if (field === "status") current.status = value;
    buckets.set(bucket, current);
  }
  return [...buckets.values()][0] ?? null;
}

export function quotaFromHeaders(
  accountId: string,
  headers: Headers,
  previous: AccountQuota,
  family: ModelFamily,
  now: number,
): AccountQuota {
  const sevenDayUtilization = parseNumber(
    headers.get(`${PREFIX}7d-utilization`),
  );
  const sevenDayResetAt = parseReset(headers.get(`${PREFIX}7d-reset`));
  const sevenDayStatus = headers.get(`${PREFIX}7d-status`);
  const representativeClaim = headers.get(`${PREFIX}representative-claim`);
  const scoped = scopedHeaderValues(headers);
  const priorFamily = previous.familyWeekly[family];
  const familyWeekly: AccountQuota["familyWeekly"] =
    scoped === null
      ? previous.familyWeekly
      : {
          ...previous.familyWeekly,
          [family]: {
            utilization: scoped.utilization ?? priorFamily?.utilization ?? null,
            resetAt: scoped.resetAt ?? priorFamily?.resetAt ?? null,
            status: scoped.status ?? priorFamily?.status ?? null,
            observedAt: now,
            source: "header",
          },
        };
  const observed =
    sevenDayUtilization !== null ||
    sevenDayResetAt !== null ||
    sevenDayStatus !== null ||
    representativeClaim !== null ||
    scoped !== null;
  return {
    accountId,
    sevenDayUtilization: sevenDayUtilization ?? previous.sevenDayUtilization,
    sevenDayResetAt: sevenDayResetAt ?? previous.sevenDayResetAt,
    sevenDayStatus: sevenDayStatus ?? previous.sevenDayStatus,
    representativeClaim: representativeClaim ?? previous.representativeClaim,
    familyWeekly,
    limitWindows: previous.limitWindows,
    observedAt: observed ? now : previous.observedAt,
    heldUntil: previous.heldUntil,
    ...(previous.pacingHold && { pacingHold: true }),
    rejectedUntil: previous.rejectedUntil,
    rejectedAt: previous.rejectedAt,
    rejectedLimit: previous.rejectedLimit,
    error: previous.error,
  };
}

export function activeWindow(
  utilization: number | null,
  status: string | null,
  resetAt: number | null,
  threshold: number,
  now: number,
): boolean {
  if (resetAt !== null && resetAt <= now) return false;
  return (
    status?.toLowerCase() === "rejected" ||
    (utilization !== null && utilization >= threshold)
  );
}

function activeFamilyWindow(
  quota: FamilyQuota | null,
  threshold: number,
  now: number,
): boolean {
  return (
    quota !== null &&
    activeWindow(quota.utilization, quota.status, quota.resetAt, threshold, now)
  );
}

function activeRejection(
  quota: AccountQuota | AccountSummary,
  now: number,
): number | null {
  return quota.rejectedUntil !== null && quota.rejectedUntil > now
    ? quota.rejectedUntil
    : null;
}

export function blockingResetAt(
  quota: AccountQuota | AccountSummary,
  family: ModelFamily | null,
  threshold: number,
  now: number,
): number | null {
  let latest = activeRejection(quota, now);
  let unknown = false;
  const include = (
    utilization: number | null,
    status: string | null,
    resetAt: number | null,
  ) => {
    if (!activeWindow(utilization, status, resetAt, threshold, now)) return;
    if (resetAt === null) unknown = true;
    else latest = Math.max(latest ?? resetAt, resetAt);
  };
  include(
    quota.sevenDayUtilization,
    quota.sevenDayStatus,
    quota.sevenDayResetAt,
  );
  for (const window of quota.limitWindows)
    include(window.utilization, window.status, window.resetAt);
  if (family !== null) {
    const familyQuota = quota.familyWeekly[family];
    if (familyQuota !== null)
      include(familyQuota.utilization, familyQuota.status, familyQuota.resetAt);
  }
  return unknown ? null : latest;
}

// When an account can serve again: its hold has ended and so have its exhausted windows (the
// shared ones, and the family's when given). null when an exhausted window's reset is unknown; at
// or before now when nothing blocks it.
export function usableAt(
  quota: AccountQuota,
  family: ModelFamily | null,
  threshold: number,
  now: number,
): number | null {
  const resetAt = blockingResetAt(quota, family, threshold, now);
  const exhausted =
    family === null
      ? isSharedQuotaExhausted(quota, threshold, now)
      : isQuotaExhausted(quota, family, threshold, now);
  if (resetAt === null && exhausted) return null;
  return Math.max(quota.heldUntil ?? 0, resetAt ?? 0);
}

export function isSharedQuotaExhausted(
  quota: AccountQuota,
  threshold: number,
  now: number,
): boolean {
  return (
    activeRejection(quota, now) !== null ||
    activeWindow(
      quota.sevenDayUtilization,
      quota.sevenDayStatus,
      quota.sevenDayResetAt,
      threshold,
      now,
    ) ||
    quota.limitWindows.some((window) =>
      activeWindow(
        window.utilization,
        window.status,
        window.resetAt,
        threshold,
        now,
      ),
    )
  );
}

export function longestLimitWindow(
  windows: readonly LimitWindow[],
): LimitWindow | null {
  let longest: LimitWindow | null = null;
  for (const window of windows) {
    if (
      longest === null ||
      (window.windowMinutes ?? 0) > (longest.windowMinutes ?? 0)
    )
      longest = window;
  }
  return longest;
}

export function isQuotaExhausted(
  quota: AccountQuota,
  family: ModelFamily,
  threshold: number,
  now: number,
): boolean {
  return (
    isSharedQuotaExhausted(quota, threshold, now) ||
    activeFamilyWindow(quota.familyWeekly[family], threshold, now)
  );
}

// A 429 is a quota rejection when Anthropic says so, overall or for one of its weekly windows. The
// overall verdict may come from a window the Pooler does not track (the 5h one) and names no family,
// so it holds the whole account until its reset. A weekly verdict alone is its window's, which
// quotaFromHeaders records from the same response. The limit is the response's representative
// claim, a scoped weekly one ("seven_day_<bucket>") named by the request's family, as
// quotaFromHeaders reads the scoped headers: "seven_day_fable". Like SCOPED_HEADER, this assumes
// every scoped weekly claim is per model.
export function quotaRejection(
  headers: Headers,
  family: ModelFamily,
): QuotaRejection | null {
  if (headers.get(`${PREFIX}status`)?.toLowerCase() === "rejected") {
    const claim = headers.get(`${PREFIX}representative-claim`);
    return {
      tracked: false,
      resetAt: parseReset(headers.get(`${PREFIX}reset`)),
      limit: claim?.startsWith("seven_day_") ? `seven_day_${family}` : claim,
    };
  }
  for (const [name, value] of headers) {
    const normalized = name.toLowerCase();
    if (
      value.toLowerCase() === "rejected" &&
      (normalized === `${PREFIX}7d-status` || SCOPED_HEADER.test(normalized))
    )
      return { tracked: true };
  }
  return null;
}

export function governingWeeklyResetAt(
  quota: AccountQuota,
  family: ModelFamily,
): number | null {
  return (
    quota.familyWeekly[family]?.resetAt ??
    quota.sevenDayResetAt ??
    longestLimitWindow(quota.limitWindows)?.resetAt ??
    null
  );
}

export function accountStatus(
  account: Account,
  quota: AccountQuota,
  threshold: number,
  now: number,
): AccountSummary["status"] {
  if (!account.enabled) return "disabled";
  if (quota.error !== null) return "error";
  if (quota.heldUntil !== null && quota.heldUntil > now) return "held";
  if (isSharedQuotaExhausted(quota, threshold, now)) return "exhausted";
  return "ready";
}

export function retryAfterMilliseconds(
  value: string | null,
  now: number,
): number {
  if (value === null) return 1_000;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.ceil(seconds * 1_000));
  const date = Date.parse(value);
  return Number.isNaN(date) ? 1_000 : Math.max(0, date - now);
}
