import { randomUUID } from "node:crypto";
import { chmod, cp, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Copies one fx session from one profile to another, so `session/resume`
 * finds it after BB restarts `fx acp` under the new account's `FX_HOME`.
 *
 * fx 0.0.20 keeps a session in `$FX_HOME/sessions/v2/<id>/`: `log.jsonl`,
 * `blobs/`, and a `lock` file holding the pid of the process that has it open.
 * Verified by hand: a copied directory resumes in another profile without
 * `sessions/v2/index.jsonl` (the index only feeds `fx sessions` listings), as
 * long as a `lock` file exists. The copy gets an empty `lock` rather than the
 * source's pid. A session already present in the target is never replaced.
 */

/**
 * fx session ids are base64url, e.g. `nJ_nzCOt7Esn` or `_x9…`; anything else
 * is refused as a path segment. No dots, so never `.` or `..`.
 */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface SessionCarryoverRequest {
  sessionId: string;
  fromHome: string;
  toHome: string;
  signal?: AbortSignal;
}

export interface SessionCarryoverResult {
  copied: boolean;
  skipped: "invalid-id" | "same-home" | "missing-source" | "target-exists" | null;
}

export type SessionCarryover = (request: SessionCarryoverRequest) => Promise<SessionCarryoverResult>;

export function sessionDir(fxHome: string, sessionId: string): string {
  return path.join(fxHome, "sessions", "v2", sessionId);
}

async function exists(target: string): Promise<"dir" | "other" | null> {
  try {
    return (await lstat(target)).isDirectory() ? "dir" : "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export const copyFxSession: SessionCarryover = async ({ sessionId, fromHome, toHome, signal }) => {
  if (!SESSION_ID_PATTERN.test(sessionId)) return { copied: false, skipped: "invalid-id" };
  if (path.resolve(fromHome) === path.resolve(toHome)) return { copied: false, skipped: "same-home" };
  const source = sessionDir(fromHome, sessionId);
  const target = sessionDir(toHome, sessionId);
  if ((await exists(source)) !== "dir") return { copied: false, skipped: "missing-source" };
  if ((await exists(target)) !== null) return { copied: false, skipped: "target-exists" };

  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const staging = path.join(parent, `.${sessionId}.bb-copy.${randomUUID()}`);
  try {
    await cp(source, staging, {
      recursive: true,
      errorOnExist: true,
      force: false,
      filter: (from) => path.relative(source, from) !== "lock",
    });
    await writeFile(path.join(staging, "lock"), "", { mode: 0o600 });
    await chmod(staging, 0o700);
    if (signal?.aborted) return { copied: false, skipped: null };
    // fx may have created the session meanwhile. `rename` onto a non-empty
    // directory fails (ENOTEMPTY), so a live session is never replaced.
    if ((await exists(target)) !== null) return { copied: false, skipped: "target-exists" };
    await rename(staging, target);
    return { copied: true, skipped: null };
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
};
