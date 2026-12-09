import { randomUUID } from "node:crypto";
import { chmod, copyFile, cp, link, lstat, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";

/**
 * Copies one `agy` conversation from one account's app-data dir to another's,
 * so `session/resume` finds it after BB rebuilds `agy acp` under the new
 * account's environment.
 *
 * `agy` keeps a session as `conversations/<id>.db` (SQLite, with a `-wal`
 * while a process has it open) plus a `brain/<id>/` directory of scratch and
 * uploads. A session already present in the target is never overwritten.
 */

/** A provider session id that is safe to use as one path segment. */
export const PROVIDER_THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface SessionCarryoverRequest {
  providerThreadId: string;
  fromDir: string;
  toDir: string;
  /** Stops the copy before it places anything once the caller has given up on it. */
  signal?: AbortSignal;
}

export interface SessionCarryoverResult {
  /** Paths copied, relative to the app-data dir. */
  copied: string[];
  /** Why nothing (or only part) was copied, when relevant. */
  skipped: "invalid-id" | "same-dir" | "missing-source" | "target-exists" | null;
}

export type SessionCarryover = (request: SessionCarryoverRequest) => Promise<SessionCarryoverResult>;

async function kindOf(target: string): Promise<"file" | "dir" | "other" | null> {
  try {
    const info = await lstat(target);
    if (info.isFile()) return "file";
    if (info.isDirectory()) return "dir";
    return "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function tmpSibling(target: string): string {
  return path.join(path.dirname(target), `.${path.basename(target)}.tmp.${process.pid}.${randomUUID()}`);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Session copy abandoned.");
}

/** Copies `from` to a temporary sibling of `to`, mode 0600. */
async function stageFile(from: string, to: string): Promise<string> {
  const tmp = tmpSibling(to);
  try {
    await copyFile(from, tmp);
    await chmod(tmp, 0o600);
    return tmp;
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Moves a staged file into place without ever replacing an existing one: `link`
 * fails with EEXIST where `rename` would overwrite, e.g. a database `agy` created
 * after a slow copy was given up on.
 */
async function placeFile(tmp: string, to: string): Promise<void> {
  try {
    await link(tmp, to);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

async function copyDirAtomically(from: string, to: string, signal?: AbortSignal): Promise<void> {
  const tmp = tmpSibling(to);
  try {
    await cp(from, tmp, { recursive: true, errorOnExist: true, force: false });
    await chmod(tmp, 0o700);
    throwIfAborted(signal);
    if ((await kindOf(to)) !== null) return;
    await rename(tmp, to);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

export const copySessionFiles: SessionCarryover = async ({
  providerThreadId,
  fromDir,
  toDir,
  signal,
}) => {
  const copied: string[] = [];
  if (!PROVIDER_THREAD_ID_PATTERN.test(providerThreadId)) {
    return { copied, skipped: "invalid-id" };
  }
  if (path.resolve(fromDir) === path.resolve(toDir)) {
    return { copied, skipped: "same-dir" };
  }

  const db = path.join("conversations", `${providerThreadId}.db`);
  if ((await kindOf(path.join(fromDir, db))) !== "file") {
    return { copied, skipped: "missing-source" };
  }
  if ((await kindOf(path.join(toDir, db))) !== null) {
    return { copied, skipped: "target-exists" };
  }

  await mkdir(path.join(toDir, "conversations"), { recursive: true, mode: 0o700 });
  // No `.db` in the target, so any `-wal` / `-shm` there is an orphan. Drop it
  // so SQLite does not replay a stranger's WAL into the copied database.
  const wal = `${db}-wal`;
  await rm(path.join(toDir, wal), { force: true });
  await rm(path.join(toDir, `${db}-shm`), { force: true });

  // Both files are staged first, then placed back to back, database first: if
  // the WAL cannot follow, the session is merely missing its latest writes, where
  // a WAL placed beside someone else's database would corrupt it. `-shm` is not
  // copied: it is the live process's index into the WAL, which SQLite rebuilds.
  const hasWal = (await kindOf(path.join(fromDir, wal))) === "file";
  const stagedWal = hasWal ? await stageFile(path.join(fromDir, wal), path.join(toDir, wal)) : null;
  let stagedDb: string | null = null;
  try {
    stagedDb = await stageFile(path.join(fromDir, db), path.join(toDir, db));
    throwIfAborted(signal);
    await placeFile(stagedDb, path.join(toDir, db));
    copied.push(db);
    if (stagedWal) {
      await placeFile(stagedWal, path.join(toDir, wal));
      copied.push(wal);
    }
  } finally {
    for (const staged of [stagedDb, stagedWal]) {
      if (staged) await rm(staged, { force: true }).catch(() => {});
    }
  }

  const brain = path.join("brain", providerThreadId);
  if (
    (await kindOf(path.join(fromDir, brain))) === "dir" &&
    (await kindOf(path.join(toDir, brain))) === null
  ) {
    await mkdir(path.join(toDir, "brain"), { recursive: true, mode: 0o700 });
    await copyDirAtomically(path.join(fromDir, brain), path.join(toDir, brain), signal);
    copied.push(brain);
  }

  return { copied, skipped: null };
};
