import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, sep } from "node:path";

import {
  EDIT_MAX_BYTES,
  UPLOAD_MAX_BYTES,
  humanSize as human,
  type DriveChange,
  type DriveEntry,
  type DriveFile,
  type DriveList,
  type DriveSave,
} from "../shared/drive";

/**
 * W584: an Adventure's drive, a plain folder of files on the server host (notes, plans,
 * reference docs) that every thread of the Adventure shares, outside git. Agents use it with
 * their normal file tools; the Context tab browses and edits it through the methods below. The
 * filesystem is the only record: the folder appears on the first write and outlives an archive.
 */

/** Files a brief's index names; the rest are counted. */
export const INDEX_MAX = 30;
/** Characters the named files may take in a brief, about 400 tokens; the rest are counted. */
export const INDEX_CHARS = 1500;
const WALK_MAX = 2000;
/** Files the index's walk weighs to find the newest; past it, the count is a lower bound. */
const INDEX_WALK_MAX = 20_000;
const TMP_PREFIX = ".drive-tmp-";
const COALESCE_MS = 250;

/** A refusal: the caller's own mistake, not a fault, so it reads as an Initiative error. */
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
    throw new DriveError(
      `"${path.slice(0, 200)}" is not a path inside the drive: use a relative path like notes/plan.md.`,
    );
  return segments.join("/");
}

const PROJECT_ID = /^[A-Za-z0-9_-]{1,80}$/u;
const isInside = (root: string, real: string) => real === root || real.startsWith(root + sep);
async function lstatOrNull(path: string) {
  try {
    return await fs.promises.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function decodeText(bytes: Buffer): string | null {
  if (bytes.length > EDIT_MAX_BYTES || bytes.subarray(0, 8192).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const versionOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex").slice(0, 32);

export class Drives {
  private titles = new Map<string, { key: string; title: string | null }>();

  constructor(readonly dir: string) {}

  /** The Adventure's folder, whether or not it exists yet. Project ids are the store's own. */
  root(projectId: string) {
    if (!PROJECT_ID.test(projectId)) throw new DriveError("Unknown Initiative.");
    return join(this.dir, projectId);
  }

  /**
   * The drive folder's real path, or null before its first write (`create` makes it). It must be
   * a plain folder right in the drives folder: a link there would move the boundary itself.
   */
  private async realRoot(projectId: string, create = false) {
    const base = this.root(projectId);
    if (create) await fs.promises.mkdir(base, { recursive: true });
    let real: string;
    try {
      real = await fs.promises.realpath(base);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (real !== join(await fs.promises.realpath(this.dir), projectId))
      throw new DriveError("This Adventure's drive folder is a link; it must be a plain folder.");
    return real;
  }

  /** An existing entry's absolute path; refused when it, or a symlink on its way, leads outside the drive. */
  async resolve(projectId: string, path: string): Promise<string> {
    const root = await this.realRoot(projectId);
    const abs = join(this.root(projectId), cleanPath(path));
    let real: string;
    try {
      if (!root) throw Object.assign(new Error(), { code: "ENOENT" });
      real = await fs.promises.realpath(abs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new DriveError(`${path} is not in the drive.`);
      throw error;
    }
    if (!isInside(root, real)) throw new DriveError(`${path} leads outside the drive.`);
    return abs;
  }

  /**
   * Where a new entry goes: its parent folders are created (the drive folder too, on its first
   * write) once the deepest existing one is checked to be inside the drive. The entry itself may
   * be a symlink: rename and unlink replace the link, never what it points to.
   */
  private async place(projectId: string, path: string): Promise<string> {
    const abs = join(this.root(projectId), cleanPath(path));
    const root = await this.realRoot(projectId, true);
    if (!root) throw new DriveError("Drive folder unavailable.");
    let existing = dirname(abs);
    while (!(await lstatOrNull(existing))) existing = dirname(existing);
    if (!isInside(root, await fs.promises.realpath(existing)))
      throw new DriveError(`${path} leads outside the drive.`);
    await fs.promises.mkdir(dirname(abs), { recursive: true });
    return abs;
  }

  /** Every entry, folders first within a folder, at most WALK_MAX. */
  async list(projectId: string): Promise<DriveList> {
    const entries: DriveEntry[] = [];
    const truncated = await this.walk(projectId, WALK_MAX, async (abs, path, stat) => {
      const kind = stat.isDirectory() ? "dir" : "file";
      entries.push({
        path,
        kind,
        size: kind === "dir" ? 0 : stat.size,
        mtimeMs: Math.round(stat.mtimeMs),
        title: kind === "file" ? await this.title(abs, stat) : null,
      });
    });
    return { root: this.root(projectId), entries, truncated };
  }

  /**
   * Visits at most `max` entries, folders first within a folder; true when it stopped early. A
   * symlink is visited only when it stays inside, and the walk never descends through one.
   */
  private async walk(
    projectId: string,
    max: number,
    visit: (abs: string, path: string, stat: fs.Stats, link: boolean) => void | Promise<void>,
  ): Promise<boolean> {
    const base = this.root(projectId);
    let root: string;
    try {
      root = await fs.promises.realpath(base);
      if (root !== join(await fs.promises.realpath(this.dir), projectId))
        throw new DriveError("This Adventure's drive folder is a link; it must be a plain folder.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    let count = 0;
    const walk = async (dir: string, prefix: string) => {
      let names: fs.Dirent[] = [];
      try {
        names = (await fs.promises.readdir(dir, { withFileTypes: true })).filter(
          (d) => !d.name.startsWith(TMP_PREFIX),
        );
      } catch (error) {
        if (dir === root) throw error; // An unreadable folder inside is skipped, like an unreadable entry.
      }
      names.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const d of names) {
        if (count >= max) return;
        const abs = join(dir, d.name);
        let link: boolean;
        let stat: fs.Stats;
        try {
          const real = await fs.promises.realpath(abs);
          if (!isInside(root, real)) continue;
          link = d.isSymbolicLink() || real !== abs;
          stat = await fs.promises.stat(real);
          if (!stat.isFile() && !stat.isDirectory()) continue;
        } catch {
          continue;
        }
        count++;
        await visit(abs, prefix + d.name, stat, link);
        if (stat.isDirectory() && !link) await walk(abs, `${prefix}${d.name}/`);
      }
    };
    await walk(root, "");
    return count >= max;
  }

  /** A markdown file's first `#` heading, remembered while the file is unchanged. */
  private async title(abs: string, stat: fs.Stats): Promise<string | null> {
    if (!/\.(md|markdown)$/iu.test(abs)) return null;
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
    const title = /^#[ \t]+(.+)$/mu.exec(head.toString("utf8"))?.[1]?.trim().slice(0, 80) ?? null;
    this.titles.set(abs, { key, title });
    return title;
  }

  async read(projectId: string, path: string): Promise<DriveFile> {
    const abs = await this.resolve(projectId, path);
    const stat = await fs.promises.stat(abs);
    if (!stat.isFile()) throw new DriveError(`${path} is not a file.`);
    if (stat.size > EDIT_MAX_BYTES)
      return {
        path,
        size: stat.size,
        mtimeMs: Math.round(stat.mtimeMs),
        version: `${stat.size}:${stat.mtimeMs}`,
        text: null,
      };
    const bytes = await fs.promises.readFile(abs);
    return {
      path,
      size: bytes.length,
      mtimeMs: Math.round(stat.mtimeMs),
      version: versionOf(bytes),
      text: decodeText(bytes),
    };
  }

  /**
   * Saves text, but only over the version it was loaded at (`base`; null: a new file). Anything
   * else is a conflict that carries the file as it now is (null once it is gone), never an
   * overwrite. The check and the rename run in one synchronous step of this process.
   */
  private writes = new Map<string, Promise<unknown>>();

  private mutate<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const next = (this.writes.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
    this.writes.set(id, next);
    return next.finally(() => {
      if (this.writes.get(id) === next) this.writes.delete(id);
    });
  }

  save(projectId: string, path: string, text: string, base: string | null) {
    return this.mutate(projectId, () => this.saveFile(projectId, path, text, base));
  }

  change(projectId: string, change: DriveChange) {
    return this.mutate(projectId, () => this.changeEntry(projectId, change));
  }

  private async saveFile(projectId: string, path: string, text: string, base: string | null): Promise<DriveSave> {
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length > EDIT_MAX_BYTES) throw new DriveError(`The editor saves at most ${human(EDIT_MAX_BYTES)}.`);
    // Conflicts first: a refused save creates nothing, not even the parent folders.
    const existing = await lstatOrNull(join(this.root(projectId), cleanPath(path)));
    if (existing ? base === null : base !== null)
      return { conflict: existing ? await this.read(projectId, path) : null };
    if (existing) {
      const current = await this.read(projectId, path);
      if (current.version !== base) return { conflict: current };
    }
    await atomicWrite(await this.place(projectId, path), bytes);
    return { saved: await this.read(projectId, path) };
  }

  private async changeEntry(projectId: string, change: DriveChange): Promise<void> {
    if (change.kind === "mkdir") {
      const abs = await this.place(projectId, change.path);
      if (await lstatOrNull(abs)) throw new DriveError(`${change.path} already exists.`);
      await fs.promises.mkdir(abs);
    } else if (change.kind === "upload") {
      const bytes = Buffer.from(change.base64, "base64");
      if (bytes.length > UPLOAD_MAX_BYTES) throw new DriveError(`An upload is at most ${human(UPLOAD_MAX_BYTES)}.`);
      const abs = await this.place(projectId, change.path);
      const existing = await lstatOrNull(abs);
      if (existing?.isDirectory()) throw new DriveError(`${change.path} is a folder.`);
      if (existing && !change.replace) throw new DriveError(`${change.path} already exists.`);
      await atomicWrite(abs, bytes);
    } else if (change.kind === "move") {
      if (`${cleanPath(change.to)}/`.startsWith(`${cleanPath(change.from)}/`))
        throw new DriveError("A folder can't move into itself.");
      const from = await this.entry(projectId, change.from);
      const to = await this.place(projectId, change.to);
      if (await lstatOrNull(to)) throw new DriveError(`${change.to} already exists.`);
      await fs.promises.rename(from, to);
    } else await fs.promises.rm(await this.entry(projectId, change.path), { recursive: true });
  }

  /** An entry to move or delete: the entry itself may be a symlink (only the link is touched); its folder must be inside. */
  private async entry(projectId: string, path: string) {
    const clean = cleanPath(path);
    const abs = join(this.root(projectId), clean);
    if (clean.includes("/")) await this.resolve(projectId, clean.slice(0, clean.lastIndexOf("/")));
    else if (!(await this.realRoot(projectId))) throw new DriveError(`${path} is not in the drive.`);
    if (!(await lstatOrNull(abs))) throw new DriveError(`${path} is not in the drive.`);
    return abs;
  }

  /**
   * One line for briefs and the overview: where the drive is, how to use it, and its newest
   * files (path, size, date, a markdown file's heading), at most INDEX_MAX of them in INDEX_CHARS. Never contents.
   */
  indexLine(projectId: string): string {
    const head = `Adventure drive: ${this.root(projectId)}/, the files this Adventure's threads share (notes, plans, docs), outside git: read and write them with your file tools, no commit. It is on the BB server's machine; from another machine, ask your lead.`;
    const cached = this.summaries.get(projectId);
    // Retry missed filesystem events (or a failed watch) on a later read.
    if (!cached || Date.now() - cached.at >= 60_000) void this.refreshIndex(projectId);
    return head + " " + (cached?.text ?? "Its file list is loading: ls the folder.");
  }

  private readonly summaries = new Map<string, { text: string; at: number }>();
  private readonly scans = new Map<string, Promise<void>>();

  /** Concurrent readers share a scan. Watch events arriving during it request a fresh pass. */
  refreshIndex(projectId: string): Promise<void> {
    const running = this.scans.get(projectId);
    if (running) return running;
    const scan = this.buildSummary(projectId)
      .then((text) => {
        this.summaries.set(projectId, { text, at: Date.now() });
      })
      .finally(() => this.scans.delete(projectId));
    this.scans.set(projectId, scan);
    return scan;
  }

  private async buildSummary(projectId: string) {
    const files: { abs: string; path: string; stat: fs.Stats }[] = [];
    let truncated: boolean;
    try {
      truncated = await this.walk(
        projectId,
        INDEX_WALK_MAX,
        (abs, path, stat) => void (stat.isFile() && files.push({ abs, path, stat })),
      );
    } catch (error) {
      return `Its file list is unavailable (${(error as Error).message}): ls the folder.`;
    }
    files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    let used = 0;
    const named: string[] = [];
    for (const { abs, path, stat } of files.slice(0, INDEX_MAX)) {
      const title = await this.title(abs, stat);
      const item = `${path} (${human(stat.size)}, ${new Date(stat.mtimeMs).toISOString().slice(0, 10)}${title ? `, "${title}"` : ""})`;
      if ((used += item.length + 2) > INDEX_CHARS) break;
      named.push(item);
    }
    const more = `${files.length - named.length}${truncated ? " or more" : ""}`;
    if (!files.length) return `It is empty so far.`;
    if (!named.length) return `It holds ${more} file${more === "1" ? "" : "s"}: ls the folder.`;
    return `Files, newest first: ${named.join("; ")}${more !== "0" ? `; +${more} more: ls the folder` : ""}.`;
  }

  /**
   * Calls `changed` with the Adventure whose drive changed, once per burst (COALESCE_MS). One
   * plain watch per real folder (a recursive one would follow symlinks out of the drive), synced
   * from a walk after each burst: a new folder gets a watch, and so does one replaced in place
   * (known by inode and birth time: ext4 gives a folder recreated by `rm -rf x && mkdir x` its old inode).
   */
  async watch(changed: (projectId: string) => void, warn: (message: string) => void): Promise<() => void> {
    const watches = new Map<string, { id: string; projectId: string; watcher: fs.FSWatcher }>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const syncing = new Set<string>();
    const dirty = new Set<string>();
    let stopped = false,
      warned = false;
    const missed = (error: unknown) => {
      if (!warned && !stopped)
        warn(
          `The drive watcher missed a folder (${(error as Error).message}); the Files view refreshes every minute meanwhile.`,
        );
      warned = true;
    };
    const signal = (projectId: string) => {
      if (stopped || !PROJECT_ID.test(projectId) || timers.has(projectId)) return;
      timers.set(
        projectId,
        setTimeout(() => {
          timers.delete(projectId);
          void sync(projectId, true);
        }, COALESCE_MS),
      );
    };
    const add = (dir: string, stat: fs.Stats, projectId: string) => {
      const id = `${stat.ino}:${stat.birthtimeMs}`;
      const known = watches.get(dir);
      if (stopped || known?.id === id) return;
      known?.watcher.close();
      try {
        const watcher = fs.watch(dir, () => signal(projectId));
        watcher.on("error", (error) => {
          watcher.close();
          if (watches.get(dir)?.watcher === watcher) watches.delete(dir);
          missed(error);
        });
        watches.set(dir, { id, projectId, watcher });
      } catch (error) {
        missed(error);
      }
    };
    const sync = async (projectId: string, notify: boolean) => {
      if (syncing.has(projectId)) {
        if (notify) dirty.add(projectId);
        return;
      }
      syncing.add(projectId);
      const root = this.root(projectId),
        seen = new Set<string>();
      try {
        const stat = await fs.promises.lstat(root);
        if (stat.isDirectory() && !stopped) {
          seen.add(root);
          add(root, stat, projectId);
          await this.walk(projectId, WALK_MAX, (abs, _path, stat, link) => {
            if (stat.isDirectory() && !link) {
              seen.add(abs);
              add(abs, stat, projectId);
            }
          });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") missed(error);
      } finally {
        for (const [dir, { watcher, projectId: owner }] of watches) {
          if (owner === projectId && !seen.has(dir)) {
            watcher.close();
            watches.delete(dir);
          }
        }
        try {
          if (!stopped) {
            // A scan already underway may have passed the entry that changed.
            if (notify) {
              await this.scans.get(projectId);
              if (!stopped) await this.refreshIndex(projectId);
              if (!stopped) changed(projectId);
            } else {
              // Keep installing the remaining drives' watches while their summaries warm.
              void this.refreshIndex(projectId);
            }
          }
        } finally {
          syncing.delete(projectId);
          if (!stopped && dirty.delete(projectId)) void sync(projectId, true);
        }
      }
    };
    // Install the base watch before returning, so a first write cannot slip past startup.
    let base: fs.FSWatcher | undefined;
    try {
      await fs.promises.mkdir(this.dir, { recursive: true });
      base = fs.watch(this.dir, (_event, name) => signal(String(name)));
      base.on("error", missed);
    } catch (error) {
      missed(error);
    }
    void (async () => {
      for (const d of await fs.promises.readdir(this.dir, { withFileTypes: true })) {
        if (stopped) break;
        if (d.isDirectory() && PROJECT_ID.test(d.name)) await sync(d.name, false);
      }
    })().catch(missed);
    return () => {
      stopped = true;
      base?.close();
      for (const { watcher } of watches.values()) watcher.close();
      for (const timer of timers.values()) clearTimeout(timer);
      watches.clear();
      timers.clear();
    };
  }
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
