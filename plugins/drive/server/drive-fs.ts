import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join, sep } from "node:path";

import type { DriveChange, DriveEntry, DriveFile, DriveList, DriveSave } from "../shared/contract";
import {
  TEXT_MAX_BYTES,
  UPLOAD_MAX_BYTES,
  humanSize,
  isHidden,
  isImage,
  mimeTypeOf,
  type FileKind,
} from "../shared/files";

/**
 * One drive is a plain folder on the server host (`root`), shared outside git by every thread
 * that can see it. Agents use it with their normal file tools; the Drive tab browses and edits it
 * through this class. The filesystem is the only record: a drive appears on its first write.
 *
 * Every path from a caller is relative to the root and refused when it, or a symlink on its way,
 * leads outside. The root itself must be a plain folder, never a link: a link there would move
 * the boundary.
 */

/** Entries a listing walks at most. */
export const WALK_MAX = 2000;
export const TMP_PREFIX = ".drive-tmp-";
const COALESCE_MS = 250;

/** A refusal: the caller's own mistake, shown as is. */
export class DriveError extends Error {}

/** A drive-relative path as given: "notes/plan.md". No absolute path, `.`/`..`, empty segment or backslash. */
export function cleanPath(path: string): string {
  const segments = path.split("/");
  if (
    !path ||
    path.length > 1024 ||
    path.includes("\0") ||
    path.includes("\\") ||
    segments.some((s) => s === "" || s === "." || s === ".." || s.startsWith(TMP_PREFIX))
  )
    throw new DriveError(`"${path.slice(0, 200)}" is not a path inside the drive: use a relative path like notes/plan.md.`);
  return segments.join("/");
}

const isInside = (root: string, real: string) => real === root || real.startsWith(root + sep);
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function lstatOrNull(path: string) {
  try {
    return await fs.promises.lstat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

const versionOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex").slice(0, 32);

/** Text when the head has no NUL byte and the whole is valid UTF-8; null otherwise. */
function decodeText(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8192).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export class DriveFs {
  private titles = new Map<string, { key: string; title: string | null }>();
  private writes = new Map<string, Promise<unknown>>();

  /**
   * The root's real path, or null before its first write (`create` makes it). It must sit, as a
   * plain folder, right in its parent's real folder.
   */
  private async realRoot(root: string, create = false): Promise<string | null> {
    if (create) await fs.promises.mkdir(root, { recursive: true });
    let real: string;
    try {
      real = await fs.promises.realpath(root);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    if (real !== join(await fs.promises.realpath(dirname(root)), basename(root)))
      throw new DriveError("This drive's folder is a link; it must be a plain folder.");
    return real;
  }

  /** An existing entry's absolute path; refused when it, or a symlink on its way, leads outside the drive. */
  async resolve(root: string, path: string): Promise<string> {
    return (await this.locate(root, path)).abs;
  }

  /** An existing entry's path as given (`abs`) and its checked real path (`target`). */
  private async locate(root: string, path: string): Promise<{ abs: string; target: string }> {
    const abs = join(root, cleanPath(path));
    const real = await this.realRoot(root);
    let target: string;
    try {
      if (!real) throw Object.assign(new Error(), { code: "ENOENT" });
      target = await fs.promises.realpath(abs);
    } catch (error) {
      if (isMissing(error)) throw new DriveError(`${path} is not in the drive.`);
      throw error;
    }
    if (!isInside(real, target)) throw new DriveError(`${path} leads outside the drive.`);
    return { abs, target };
  }

  /**
   * Opens an existing file for reading: its checked real path, never through a final symlink
   * (O_NOFOLLOW) nor blocking on a FIFO (O_NONBLOCK), and only if what opened is a regular file.
   * Reading from the handle, not the path, means a swap after this check can't redirect the read.
   * (A same-user process racing intermediate folders can still win; agents here already have
   * the user's whole filesystem, so the check guards against mistaken paths, not them.)
   */
  async open(root: string, path: string): Promise<{ handle: fs.promises.FileHandle; stat: fs.Stats }> {
    const { target } = await this.locate(root, path);
    const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(target, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    } catch (error) {
      if (isMissing(error) || (error as NodeJS.ErrnoException).code === "ELOOP")
        throw new DriveError(`${path} is not in the drive.`);
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new DriveError(`${path} is not a file.`);
      return { handle, stat };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  /**
   * Checks where a new entry would go without creating anything: the drive folder is no link and
   * the deepest existing folder above the entry is inside it. Runs before any look at the entry
   * itself, so a link leading out can't be used to probe what exists outside.
   */
  private async checkPlace(root: string, path: string): Promise<string> {
    const abs = join(root, cleanPath(path));
    const real = await this.realRoot(root);
    if (!real) return abs;
    let existing = dirname(abs);
    while (!(await lstatOrNull(existing))) existing = dirname(existing);
    let target: string;
    try {
      target = await fs.promises.realpath(existing);
    } catch (error) {
      if (isMissing(error)) throw new DriveError(`${path} leads through a broken link.`);
      throw error;
    }
    if (!isInside(real, target)) throw new DriveError(`${path} leads outside the drive.`);
    return abs;
  }

  /**
   * Where a new entry goes: its parent folders are created (the drive folder too, on its first
   * write) once the deepest existing one is checked to be inside. The entry itself may be a
   * symlink: rename and unlink replace the link, never what it points to.
   */
  private async place(root: string, path: string): Promise<string> {
    // Every check that needs no disk first, so a refused path creates nothing, not even the drive.
    const hidden = cleanPath(path).split("/").find(isHidden);
    if (hidden) throw new DriveError(`${hidden}: hidden names don't show in the Drive tab; pick another.`);
    if (!(await this.realRoot(root, true))) throw new DriveError("Drive folder unavailable.");
    const abs = await this.checkPlace(root, path);
    await fs.promises.mkdir(dirname(abs), { recursive: true });
    return abs;
  }

  /** Every visible entry, folders first within a folder, at most WALK_MAX. */
  async list(root: string): Promise<DriveList> {
    const entries: DriveEntry[] = [];
    const truncated = await this.walk(root, WALK_MAX, async (abs, path, stat) => {
      const kind = stat.isDirectory() ? "dir" : "file";
      entries.push({
        path,
        kind,
        size: kind === "dir" ? 0 : stat.size,
        mtimeMs: Math.round(stat.mtimeMs),
        title: kind === "file" ? await this.title(abs, stat) : null,
      });
    });
    return { rootPath: root, entries, truncated };
  }

  /**
   * Visits at most `max` visible entries, folders first within a folder; true when it stopped
   * early. A symlink is visited only when it stays inside, and the walk never descends through one.
   */
  async walk(
    root: string,
    max: number,
    visit: (abs: string, path: string, stat: fs.Stats, link: boolean) => void | Promise<void>,
  ): Promise<boolean> {
    const real = await this.realRoot(root);
    if (!real) return false;
    let count = 0,
      truncated = false;
    const walk = async (dir: string, prefix: string) => {
      let names: fs.Dirent[] = [];
      try {
        names = (await fs.promises.readdir(dir, { withFileTypes: true })).filter((d) => !isHidden(d.name));
      } catch (error) {
        if (dir === real) throw error; // An unreadable folder inside is skipped, like an unreadable entry.
      }
      names.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const d of names) {
        if (count >= max) {
          truncated = true;
          return;
        }
        const abs = join(dir, d.name);
        let link: boolean;
        let stat: fs.Stats;
        try {
          const target = await fs.promises.realpath(abs);
          if (!isInside(real, target)) continue;
          link = d.isSymbolicLink() || target !== abs;
          stat = await fs.promises.stat(target);
          if (!stat.isFile() && !stat.isDirectory()) continue;
        } catch {
          continue;
        }
        count++;
        await visit(abs, prefix + d.name, stat, link);
        if (stat.isDirectory() && !link) await walk(abs, `${prefix}${d.name}/`);
      }
    };
    await walk(real, "");
    return truncated;
  }

  /** A markdown file's first `#` heading, remembered while the file is unchanged. */
  private async title(abs: string, stat: fs.Stats): Promise<string | null> {
    if (!/\.(md|mdx|markdown)$/iu.test(abs)) return null;
    const key = `${stat.size}:${stat.mtimeMs}`;
    const known = this.titles.get(abs);
    if (known?.key === key) return known.title;
    const head = Buffer.alloc(Math.min(stat.size, 4096));
    try {
      const fd = await fs.promises.open(abs, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      try {
        const opened = await fd.stat();
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return null;
        await fd.read(head, 0, head.length, 0);
      } finally {
        await fd.close();
      }
    } catch {
      return null;
    }
    const title = /^#[ \t]+(.+)$/mu.exec(head.toString("utf8"))?.[1]?.trim().slice(0, 120) ?? null;
    if (this.titles.size > 5000) this.titles.clear();
    this.titles.set(abs, { key, title });
    return title;
  }

  /** A file's facts and, for text up to TEXT_MAX_BYTES, its content. Images are read raw over HTTP. */
  async read(root: string, path: string): Promise<DriveFile> {
    const { handle, stat } = await this.open(root, path);
    try {
      // Read to the end, not to the stat's size: a file written in place may have grown since.
      // One chunk past the cap is enough to know it is too large.
      const chunks: Buffer[] = [];
      let length = 0;
      for (;;) {
        const chunk = Buffer.alloc(Math.max(64 * 1024, Math.min(stat.size, TEXT_MAX_BYTES) + 1));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, length);
        if (bytesRead === 0) break;
        chunks.push(chunk.subarray(0, bytesRead));
        length += bytesRead;
        if (length > TEXT_MAX_BYTES) break;
      }
      const bytes = Buffer.concat(chunks, length);
      const facts = { path, mtimeMs: Math.round(stat.mtimeMs) };
      if (bytes.length > TEXT_MAX_BYTES) {
        const kind: FileKind = isImage(path) ? "image" : bytes.subarray(0, 8192).includes(0) ? "binary" : "text";
        return {
          ...facts,
          size: Math.max(stat.size, bytes.length),
          version: `${stat.size}:${stat.mtimeMs}`,
          kind,
          mimeType: mimeTypeOf(path, kind),
          text: null,
        };
      }
      const text = isImage(path) ? null : decodeText(bytes);
      const kind: FileKind = isImage(path) ? "image" : text === null ? "binary" : "text";
      return { ...facts, size: bytes.length, version: versionOf(bytes), kind, mimeType: mimeTypeOf(path, kind), text };
    } finally {
      await handle.close();
    }
  }

  /** Writes to one drive run one at a time, so a save's check and its rename see the same disk. */
  private mutate<T>(root: string, operation: () => Promise<T>): Promise<T> {
    const next = (this.writes.get(root) ?? Promise.resolve()).catch(() => {}).then(operation);
    this.writes.set(root, next);
    return next.finally(() => {
      if (this.writes.get(root) === next) this.writes.delete(root);
    });
  }

  /**
   * Saves text, but only over the version it was loaded at (`base`; null: a new file). Anything
   * else is a conflict that carries the file as it now is (null once it is gone), never an overwrite.
   */
  save(root: string, path: string, text: string, base: string | null): Promise<DriveSave> {
    return this.mutate(root, async () => {
      const bytes = Buffer.from(text, "utf8");
      if (bytes.length > TEXT_MAX_BYTES) throw new DriveError(`The editor saves at most ${humanSize(TEXT_MAX_BYTES)}.`);
      // Conflicts first: a refused save creates nothing, not even the parent folders. The place is
      // checked before the entry is looked at, so a save can't probe outside the drive.
      const existing = await lstatOrNull(await this.checkPlace(root, path));
      if (existing?.isDirectory()) throw new DriveError(`${path} is a folder.`);
      if (existing ? base === null : base !== null) return { conflict: existing ? await this.read(root, path) : null };
      if (existing) {
        const current = await this.read(root, path);
        if (current.version !== base) return { conflict: current };
      }
      await atomicWrite(await this.place(root, path), bytes);
      return { saved: await this.read(root, path) };
    });
  }

  change(root: string, change: DriveChange): Promise<void> {
    return this.mutate(root, async () => {
      if (change.kind === "mkdir") {
        const abs = await this.place(root, change.path);
        if (await lstatOrNull(abs)) throw new DriveError(`${change.path} already exists.`);
        await fs.promises.mkdir(abs);
      } else if (change.kind === "upload") {
        const bytes = Buffer.from(change.base64, "base64");
        if (bytes.length > UPLOAD_MAX_BYTES) throw new DriveError(`An upload is at most ${humanSize(UPLOAD_MAX_BYTES)}.`);
        const abs = await this.place(root, change.path);
        const existing = await lstatOrNull(abs);
        if (existing?.isDirectory()) throw new DriveError(`${change.path} is a folder.`);
        if (existing && !change.replace) throw new DriveError(`${change.path} already exists.`);
        await atomicWrite(abs, bytes);
      } else if (change.kind === "move") {
        if (`${cleanPath(change.to)}/`.startsWith(`${cleanPath(change.from)}/`))
          throw new DriveError("A folder can't move into itself.");
        const from = await this.entry(root, change.from);
        const to = await this.place(root, change.to);
        if (await lstatOrNull(to)) throw new DriveError(`${change.to} already exists.`);
        await fs.promises.rename(from, to);
      } else await fs.promises.rm(await this.entry(root, change.path), { recursive: true });
    });
  }

  /** An entry to move or delete: the entry itself may be a symlink (only the link is touched); its folder must be inside. */
  private async entry(root: string, path: string) {
    const clean = cleanPath(path);
    const abs = join(root, clean);
    if (clean.includes("/")) await this.resolve(root, clean.slice(0, clean.lastIndexOf("/")));
    else if (!(await this.realRoot(root))) throw new DriveError(`${path} is not in the drive.`);
    if (!(await lstatOrNull(abs))) throw new DriveError(`${path} is not in the drive.`);
    return abs;
  }

  /**
   * Calls `changed` once per burst of changes under `root` (COALESCE_MS). One plain watch per real
   * folder (a recursive one would follow symlinks out of the drive), resynced from a walk after each
   * burst so a new folder gets its watch. A root that does not exist yet is created, so the first
   * write an agent makes is seen.
   */
  async watch(
    root: string,
    changed: () => void,
    warn: (message: string) => void,
    gone: () => void = () => {},
  ): Promise<() => void> {
    const watches = new Map<string, { id: string; watcher: fs.FSWatcher }>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false,
      syncing = false,
      dirty = false,
      warned = false;
    const missed = (error: unknown) => {
      if (!warned && !stopped) warn(`The drive watcher missed a folder under ${root} (${(error as Error).message}).`);
      warned = true;
    };
    const signal = () => {
      if (stopped || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void sync(true);
      }, COALESCE_MS);
    };
    const add = (dir: string, stat: fs.Stats) => {
      // A folder replaced in place (`rm -rf x && mkdir x`) can keep its inode: birth time tells them apart.
      const id = `${stat.ino}:${stat.birthtimeMs}`;
      const known = watches.get(dir);
      if (stopped || known?.id === id) return;
      known?.watcher.close();
      try {
        const watcher = fs.watch(dir, signal);
        watcher.on("error", (error) => {
          watcher.close();
          if (watches.get(dir)?.watcher === watcher) watches.delete(dir);
          missed(error);
          signal();
        });
        watches.set(dir, { id, watcher });
      } catch (error) {
        missed(error);
      }
    };
    const sync = async (notify: boolean) => {
      if (syncing) {
        dirty ||= notify;
        return;
      }
      syncing = true;
      const seen = new Set<string>();
      try {
        const stat = await fs.promises.lstat(root);
        if (stat.isDirectory() && !stopped) {
          seen.add(root);
          add(root, stat);
          await this.walk(root, WALK_MAX, (abs, _path, stat, link) => {
            if (stat.isDirectory() && !link) {
              seen.add(abs);
              add(abs, stat);
            }
          });
        }
      } catch (error) {
        if (!isMissing(error)) missed(error);
      } finally {
        // The folder itself is gone (deleted whole): nothing is left to watch. The owner hears it
        // and arms a new watch on its next read, which recreates the folder.
        if ((!seen.has(root) || !watches.has(root)) && !stopped) {
          stopped = true;
          gone();
          if (notify) changed();
        }
        for (const [dir, { watcher }] of watches)
          if (!seen.has(dir)) {
            watcher.close();
            watches.delete(dir);
          }
        syncing = false;
        if (!stopped && notify) changed();
        if (!stopped && dirty) {
          dirty = false;
          void sync(true);
        }
      }
    };
    try {
      await this.realRoot(root, true);
    } catch (error) {
      missed(error);
    }
    await sync(false);
    return () => {
      stopped = true;
      clearTimeout(timer);
      for (const { watcher } of watches.values()) watcher.close();
      watches.clear();
    };
  }
}

/** The top level of a drive for an agent's instructions: visible names, folders first with a `/`. Sync and cheap: one readdir. */
export function topLevel(root: string): string[] | null {
  let names: fs.Dirent[];
  try {
    names = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  return names
    .filter((d) => !isHidden(d.name))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .map((d) => (d.isDirectory() ? `${d.name}/` : d.name));
}

/** Temp file in the same folder, then rename: a reader sees the old file or the new one, never half. */
async function atomicWrite(abs: string, bytes: Buffer) {
  const tmp = join(dirname(abs), `${TMP_PREFIX}${randomBytes(6).toString("hex")}`);
  try {
    await fs.promises.writeFile(tmp, bytes, { flag: "wx" });
    await fs.promises.rename(tmp, abs);
  } catch (error) {
    await fs.promises.rm(tmp, { force: true });
    throw error;
  }
}
