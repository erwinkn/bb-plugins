/**
 * Pure helpers shared by the server, the CLI and the Settings UI. No zod and
 * no Node imports, so the app bundle stays small.
 */

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** Google's third-party OAuth pilot drops fx's refresh token 7 days after sign-in. */
export const OAUTH_LIFETIME_MS = 7 * DAY_MS;
/** Past this age an account is flagged for re-authentication, half a day before it lapses. */
export const REAUTH_AFTER_MS = 6.5 * DAY_MS;

export type AccountState = "ready" | "signin" | "cooldown" | "disabled";

interface StateInput {
  enabled: boolean;
  signedIn: boolean;
  cooldownUntil: number | null;
}

export function accountState(account: StateInput, now: number): AccountState {
  if (!account.enabled) return "disabled";
  if (!account.signedIn) return "signin";
  if (account.cooldownUntil !== null && account.cooldownUntil > now) return "cooldown";
  return "ready";
}

export const ACCOUNT_STATE_LABEL: Record<AccountState, string> = {
  ready: "Ready",
  signin: "Sign in needed",
  cooldown: "Cooldown",
  disabled: "Disabled",
};

export interface ReauthInfo {
  /** True once the sign-in is missing, expired, or older than {@link REAUTH_AFTER_MS}. */
  needed: boolean;
  /** Short human text, e.g. "Re-auth due in ~6d" or "Re-auth needed". */
  text: string;
}

/** Rounds a positive duration to "~3d", "~5h", "~20m" or "<1m". */
export function roughDuration(ms: number): string {
  if (ms >= DAY_MS) return `~${Math.round(ms / DAY_MS)}d`;
  if (ms >= HOUR_MS) return `~${Math.round(ms / HOUR_MS)}h`;
  if (ms >= 60_000) return `~${Math.round(ms / 60_000)}m`;
  return "<1m";
}

/**
 * How soon an account needs a new Google sign-in. Example: signed in 1 day
 * ago gives "Re-auth due in ~6d"; signed in 6.6 days ago, or reported
 * expired by fx, gives "Re-auth needed".
 */
const REAUTH_LEAD_MS = OAUTH_LIFETIME_MS - REAUTH_AFTER_MS;

export function reauthInfo(
  account: {
    signedIn: boolean;
    lastSignedInAt: number | null;
    signedInAtEstimated?: boolean;
    refreshExpiresAt?: number | null;
  },
  now: number,
): ReauthInfo {
  if (!account.signedIn) return { needed: true, text: "Sign in needed" };
  if (account.refreshExpiresAt != null) {
    const left = account.refreshExpiresAt - now;
    if (left <= REAUTH_LEAD_MS) return { needed: true, text: "Re-auth needed" };
    return { needed: false, text: `Re-auth due in ${roughDuration(left)}` };
  }
  if (account.lastSignedInAt === null) return { needed: false, text: "Sign-in age unknown" };
  const age = Math.max(0, now - account.lastSignedInAt);
  if (age >= REAUTH_AFTER_MS) return { needed: true, text: "Re-auth needed" };
  const left = OAUTH_LIFETIME_MS - age;
  const approx = account.signedInAtEstimated ? " (estimated)" : "";
  return { needed: false, text: `Re-auth due in ${roughDuration(left)}${approx}` };
}

export function formatClock(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
