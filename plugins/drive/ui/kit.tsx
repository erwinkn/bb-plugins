import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import type { ButtonHTMLAttributes, ReactNode } from "react";

import { extension, isImage, isMarkdown } from "../shared/files";

export const cn = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

/** A compact toolbar button: an icon, and a label once the pane is wide enough. */
export function ToolButton({
  icon,
  iconFallback,
  label,
  showLabel = false,
  tone = "default",
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  icon: string;
  iconFallback?: string;
  label: string;
  showLabel?: boolean;
  tone?: "default" | "danger" | "primary";
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40",
        tone === "primary"
          ? "bg-primary px-2.5 text-primary-foreground hover:bg-primary/90"
          : tone === "danger"
            ? "text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
            : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
        className,
      )}
      {...props}
    >
      <Icon name={icon} fallback={iconFallback} className="size-3.5" aria-hidden />
      <span className={cn(!showLabel && "sr-only")}>{label}</span>
    </button>
  );
}

/** Keep a short extension visible when the name is ellipsized. */
export function FileName({ name }: { name: string }) {
  const dot = name.lastIndexOf(".");
  const split = dot > 0 && name.length - dot <= 9;
  return (
    <span className="flex min-w-0">
      <span className="truncate">{split ? name.slice(0, dot) : name}</span>
      {split && <span className="shrink-0">{name.slice(dot)}</span>}
    </span>
  );
}

/** A segmented switch: Thread | Project, Preview | Edit. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: ReactNode; disabled?: boolean; title?: string }[];
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex shrink-0 items-center rounded-md bg-muted p-0.5">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          tabIndex={option.value === value ? 0 : -1}
          disabled={option.disabled}
          onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
            event.preventDefault();
            // Both switches have two choices. An arrow in either direction wraps.
            const next = event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('[aria-checked="false"]:enabled');
            next?.focus();
            next?.click();
          }}
          title={option.title}
          onClick={() => onChange(option.value)}
          className={cn(
            "inline-flex h-6 items-center gap-1.5 rounded-[5px] px-2 text-xs font-medium transition-colors",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40",
            option.value === value
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** The icon and its tint for a tree row: folders neutral, files tinted by what they hold. */
export function fileStyle(path: string, kind: "file" | "dir", open = false): { icon: string; tint: string } {
  if (kind === "dir") return { icon: open ? "FolderOpen" : "Folder", tint: "text-muted-foreground" };
  if (isMarkdown(path)) return { icon: "FileText", tint: "text-sky-500/80" };
  if (isImage(path)) return { icon: "FileAttachment", tint: "text-violet-500/80" };
  const ext = extension(path);
  if (["json", "yaml", "yml", "toml", "csv", "xml", "sql", "env", "ini"].includes(ext))
    return { icon: "Code", tint: "text-emerald-500/80" };
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "sh", "bash", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "css", "scss", "html", "vue", "svelte"].includes(ext))
    return { icon: "Code", tint: "text-amber-500/80" };
  if (["diff", "patch"].includes(ext)) return { icon: "FileDiff", tint: "text-orange-500/80" };
  if (["log", "txt", ""].includes(ext)) return { icon: "File", tint: "text-muted-foreground" };
  return { icon: "File", tint: "text-muted-foreground" };
}

const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

export const shortDate = (ms: number) => {
  const date = new Date(ms);
  return (date.toDateString() === new Date().toDateString() ? time : day).format(date);
};
