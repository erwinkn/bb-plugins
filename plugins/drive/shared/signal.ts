import type { DriveScope } from "./files";

/** Realtime channel: a drive's files changed on disk, from any writer. No zod here: the tab imports it. */
export const DRIVE_CHANGED = "drive-changed";
export type DriveChanged = { scope: DriveScope; scopeId: string };

export function parseDriveChanged(payload: unknown): DriveChanged | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { scope, scopeId } = payload as Record<string, unknown>;
  return (scope === "thread" || scope === "project") && typeof scopeId === "string" ? { scope, scopeId } : null;
}

export const PROJECTS_CHANGED = "drive-projects-changed";
