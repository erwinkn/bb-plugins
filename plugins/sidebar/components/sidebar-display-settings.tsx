import { updateState, useClientState } from "../lib/client-state";
import { HostIcon } from "../lib/host-icon";

const sections = [
  { key: "showArchives", label: "Archived", icon: "Archive" },
  { key: "showSnoozed", label: "Snoozed", icon: "Clock" },
] as const;

export function SidebarDisplaySettings() {
  const state = useClientState();
  return (
    <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex flex-wrap gap-2 px-4 py-3">
        {sections.map(({ key, label, icon }) => (
          <button
            key={key}
            type="button"
            aria-pressed={state[key]}
            onClick={() =>
              updateState((current) => ({ ...current, [key]: !current[key] }))
            }
            className={`inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              state[key]
                ? "border-border bg-accent/70 text-foreground hover:bg-accent"
                : "border-border/60 bg-background text-muted-foreground hover:text-foreground"
            }`}
          >
            <HostIcon name={icon} className="size-3.5 shrink-0" />
            {label}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/30 px-4 py-3">
        <span className="text-xs text-muted-foreground">
          Project and pin order sync across devices.
        </span>
        <button
          type="button"
          disabled={!state.projectOrder.length && !state.pinOrder.length}
          onClick={() =>
            updateState((current) => ({ ...current, projectOrder: [], pinOrder: [] }))
          }
          className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45"
        >
          <HostIcon name="RotateCcw" className="size-3.5" />
          Reset saved order
        </button>
      </div>
    </div>
  );
}
