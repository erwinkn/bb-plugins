import type { ButtonHTMLAttributes, ReactNode } from "react";
import { experimental_Icon as HostIcon } from "@get-bb/plugin-sdk/app";
import { PROJECT_COLORS, PROJECT_ICONS, type ProjectAppearance } from "../shared/contract";

export const cx = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(" ");

export function Icon({ name, fallback = "Circle", className = "size-4", label }: {
  name: string; fallback?: string; className?: string; label?: string;
}) {
  return <HostIcon name={name} fallback={fallback} className={cx("shrink-0", className)} aria-hidden={label ? undefined : true} aria-label={label} />;
}

/** Deterministic 8-step hue wheel identical to plugins/sidebar/lib/project-hue.tsx. */
export function hueStep(name: string, color?: string | null): number {
  const chosen = color ? (PROJECT_COLORS as readonly string[]).indexOf(color) : -1;
  if (chosen >= 0 && chosen < 8) return chosen;
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 8;
}

export const appearanceIcon = (icon?: string | null) =>
  icon && (PROJECT_ICONS as readonly string[]).includes(icon) ? icon : "Target";

export function InitiativeBadge({ name, appearance, size = "md" }: {
  name: string; appearance?: ProjectAppearance | null; size?: "sm" | "md" | "lg";
}) {
  const box = size === "sm" ? "size-6 rounded-md" : size === "lg" ? "size-9 rounded-xl" : "size-8 rounded-lg";
  const glyph = size === "sm" ? "size-3.5" : size === "lg" ? "size-5" : "size-4";
  return (
    <span aria-hidden="true" data-project-hue={hueStep(name, appearance?.color)}
      className={cx("ini-hue-surface inline-flex shrink-0 items-center justify-center border", box)}>
      <Icon name={appearanceIcon(appearance?.icon)} fallback="Target" className={glyph} />
    </span>
  );
}

/** Semantic tones (success…info) and entity hues (violet = threads/workers, cyan = updates, indigo = planned,
 * coral/teal/info = Claude/Codex/Gemini). Each maps to a hue class in panel.css. */
export type Tone = "neutral" | "success" | "warning" | "attention" | "danger" | "info" | "violet" | "cyan" | "indigo" | "coral" | "teal";
const NEUTRAL = "bg-muted/70 text-muted-foreground border-border";
export const tint = (tone: Tone) => (tone === "neutral" ? NEUTRAL : `ini-tint ini-${tone}`);
export const ink = (tone: Tone) => (tone === "neutral" ? "text-muted-foreground" : `ini-ink ini-${tone}`);

export function Pill({ tone = "neutral", dot, pulse, className, children }: {
  tone?: Tone; dot?: boolean; pulse?: boolean; className?: string; children: ReactNode;
}) {
  return (
    <span className={cx("inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4 whitespace-nowrap", tint(tone), className)}>
      {dot && <span aria-hidden="true" className={cx("size-1.5 shrink-0 rounded-full bg-current", pulse && "animate-pulse")} />}
      {children}
    </span>
  );
}

export function MonoTag({ tone, children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={cx("inline-flex min-w-0 shrink-0 items-center rounded border px-1.5 py-px font-mono text-[11px] font-medium leading-4",
      tone ? tint(tone) : "border-border/60 bg-muted/70 text-muted-foreground", className)}>
      {children}
    </span>
  );
}

/** Entity refs keep one color everywhere: W# workers violet, U# updates cyan, D# decisions amber, #n PRs blue, T# neutral. */
const REF_TONE: Record<string, Tone> = { W: "violet", U: "cyan", D: "attention", "#": "info" };
export const Ref = ({ id, className }: { id: string; className?: string }) => <MonoTag tone={REF_TONE[id[0]]} className={className}>{id}</MonoTag>;

export const providerTone = (s = ""): Tone =>
  /claude|anthropic|opus|sonnet|haiku/i.test(s) ? "coral" : /codex|openai|gpt/i.test(s) ? "teal" : /gemini|antigravity/i.test(s) ? "info" : "neutral";

/** Model chip colored by provider (Claude coral, Codex teal, Gemini blue). */
export function ModelChip({ provider, children, className }: { provider: string; children: ReactNode; className?: string }) {
  return (
    <MonoTag tone={providerTone(provider)} className={cx("max-w-[14rem] gap-1 font-normal", className)}>
      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current opacity-80" />
      <span className="truncate">{children}</span>
    </MonoTag>
  );
}

/** Renders `backtick` spans in agent-written text as code chips. */
export const InlineText = ({ text }: { text: string }) => (
  <>{text.split(/`([^`\n]+)`/).map((part, i) => i % 2
    ? <code key={i} className="rounded border border-border/70 bg-muted/70 px-1 py-px font-mono text-[0.92em] text-foreground">{part}</code>
    : part)}</>
);

const BTN_VARIANT = {
  primary: "bg-primary text-primary-foreground border-transparent hover:opacity-90",
  secondary: "bg-card text-foreground border-border hover:bg-accent",
  ghost: "bg-transparent text-muted-foreground border-transparent hover:bg-accent hover:text-foreground",
  danger: "bg-destructive text-destructive-foreground border-transparent hover:opacity-90",
  dangerGhost: "ini-tint ini-danger",
  tint: "ini-tint ini-info",
  outline: "bg-transparent text-muted-foreground border-border ini-hover-tint ini-success",
} as const;
const BTN_SIZE = {
  xs: "h-6 px-2 text-xs gap-1 rounded-md",
  sm: "h-7 px-2.5 text-xs gap-1.5 rounded-md",
  md: "h-8 px-3 text-[13px] gap-1.5 rounded-lg",
  icon: "size-7 p-0 rounded-md",
} as const;

export function Btn({ variant = "secondary", size = "sm", className, type = "button", ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: keyof typeof BTN_VARIANT; size?: keyof typeof BTN_SIZE;
}) {
  return (
    <button
      type={type}
      className={cx(
        "inline-flex shrink-0 cursor-pointer items-center justify-center border font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45",
        BTN_VARIANT[variant], BTN_SIZE[size], className,
      )}
      {...rest}
    />
  );
}

export const INPUT_CLASS =
  "w-full min-w-0 rounded-lg border border-border bg-background px-2.5 py-1.5 text-[13px] text-foreground placeholder:text-muted-foreground/70 outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-ring/25";

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="grid gap-1.5 text-[13px]">
      <span className="font-medium text-foreground">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

export function Segmented<T extends string>({ value, options, onChange, ariaLabel }: {
  value: T; options: Array<{ value: T; label: string; count?: number }>; onChange: (value: T) => void; ariaLabel?: string;
}) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className="inline-flex items-center rounded-lg border border-border bg-muted/35 p-0.5">
      {options.map((o) => {
        const active = value === o.value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(o.value)}
            className={cx(
              "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active ? "bg-[var(--state-active)] text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span>{o.label}</span>
            {o.count !== undefined && (
              <span className={cx("text-[11px] tabular-nums", active ? "text-foreground/75" : "text-muted-foreground/70")}>{o.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function EmptyState({ icon, title, description, action }: {
  icon: string; title: string; description?: string; action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/20 px-6 py-10 text-center">
      <div className="mb-3 flex size-10 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground">
        <Icon name={icon} fallback="Circle" className="size-5" />
      </div>
      <p className="text-sm font-medium text-foreground">{title}</p>
      {description && <p className="mt-1 max-w-sm text-xs leading-relaxed text-muted-foreground">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function InlineError({ error }: { error?: { message?: string } | string | null }) {
  const msg = typeof error === "string" ? error : error?.message;
  if (!msg) return null;
  return (
    <div role="alert" className="ini-tint ini-danger flex items-start gap-2 rounded-lg border px-3 py-2 text-xs">
      <Icon name="AlertCircle" fallback="AlertTriangle" className="mt-0.5 size-3.5" />
      <span className="min-w-0 flex-1 break-words">{msg}</span>
    </div>
  );
}

export const Skeleton = ({ className }: { className?: string }) => (
  <div aria-hidden="true" className={cx("animate-pulse rounded-lg bg-muted/60", className)} />
);

export function shortModel(profile: string | null | undefined): string {
  if (!profile) return "";
  const parts = profile.split(" / ").map((s) => s.trim());
  if (parts.length >= 2) {
    const model = parts[1].replace(/^claude-/, "");
    return parts[2] ? `${model} · ${parts[2]}` : model;
  }
  return profile;
}

export function relativeTime(ms: number): string {
  const mins = Math.floor(Math.max(0, Date.now() - ms) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return days < 30 ? `${days}d ago` : new Date(ms).toLocaleDateString();
}
