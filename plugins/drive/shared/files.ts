/** What the server and the tab share about files: limits, kinds and names. No Node imports. */

/** The largest file the viewer reads as text, and the editor saves. */
export const TEXT_MAX_BYTES = 2 * 1024 * 1024;
/** The largest upload. */
export const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

export type DriveScope = "thread" | "project";
export type FileKind = "text" | "image" | "binary";

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};

const TEXT_TYPES: Record<string, string> = {
  md: "text/markdown",
  mdx: "text/markdown",
  markdown: "text/markdown",
  json: "application/json",
  html: "text/html",
  css: "text/css",
  csv: "text/csv",
};

export const extension = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

export const isImage = (path: string) => extension(path) in IMAGE_TYPES;
export const isMarkdown = (path: string) => ["md", "mdx", "markdown"].includes(extension(path));

/** The type a raw read is served as. Anything not an image or known text is an opaque download. */
export function mimeTypeOf(path: string, kind: FileKind): string {
  const ext = extension(path);
  if (kind === "image") return IMAGE_TYPES[ext] ?? "application/octet-stream";
  if (kind === "text") return TEXT_TYPES[ext] ?? "text/plain";
  return "application/octet-stream";
}

/** Folders and files the tree and the agent listing skip: editor and OS junk, and every dotfile. */
export const isHidden = (name: string) => name.startsWith(".") || name === "Thumbs.db" || name === "desktop.ini";

export const humanSize = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 ** 2
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
