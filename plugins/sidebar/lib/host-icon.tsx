import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import type { HostIconName } from "./host-icon-names";

// BB 0.52 accepts panel icon names that aren't in its built-in registry.
// Use a private fallback so a host-provided Inbox always wins.
export const inboxFallback = {
  name: "sidebar-inbox",
  component: ({ className }: { className?: string }) => (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.5 13 6 5.7A2 2 0 0 1 7.8 4.5h8.4A2 2 0 0 1 18 5.7l3.5 7.3v4a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 17Z" />
      <path d="M2.5 13H8l1.5 2.5h5L16 13h5.5" />
    </svg>
  ),
};

/**
 * A host registry icon typed against the names bb ships (host-icon-names.ts,
 * generated per bb release). A misspelt name fails typecheck instead of quietly
 * rendering the host's Zap fallback; the fallback still covers a renamed icon
 * on an older host.
 */
export function HostIcon({
  name,
  fallback,
  className,
  label,
}: {
  name: HostIconName | "Inbox";
  fallback?: HostIconName;
  className?: string;
  label?: string;
}) {
  return (
    <Icon
      name={name}
      fallback={fallback ?? (name === "Inbox" ? inboxFallback.name : "Circle")}
      className={className}
      aria-hidden={label ? undefined : true}
      aria-label={label}
    />
  );
}
