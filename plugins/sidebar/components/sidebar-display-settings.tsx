import type { ReactNode } from "react";
import {
  DEFAULT_LISTING,
  toggleValue,
  updateState,
  useClientState,
  type ThreadListing,
} from "../lib/client-state";
import { STATUSES, STATUS_HELP, STATUS_LABEL } from "../lib/status";
import { HostIcon } from "../lib/host-icon";
import { StatusIcon } from "./status-icon";

const ghostButtonClass =
  "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2.5 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45";

function SettingsRow({
  label,
  description,
  controlPlacement = "inline",
  children,
}: {
  label: string;
  description?: string;
  controlPlacement?: "inline" | "below";
  children: ReactNode;
}) {
  return (
    <div
      className={
        controlPlacement === "inline"
          ? "flex flex-col gap-2.5 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-5"
          : "flex flex-col gap-2.5 px-4 py-3.5"
      }
    >
      <div className="min-w-0 flex-1">
        <p className="m-0 text-sm font-normal text-foreground">{label}</p>
        {description && (
          <p className="m-0 mt-0.5 text-xs leading-snug text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      <div
        className={
          controlPlacement === "inline"
            ? "shrink-0 sm:flex sm:justify-end"
            : "w-full min-w-0"
        }
      >
        {children}
      </div>
    </div>
  );
}

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex max-w-full flex-wrap rounded-md border border-border bg-background p-0.5"
    >
      {options.map((option) => {
        const active = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(option.value)}
            className={`cursor-pointer rounded border-0 px-2.5 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
              active
                ? "bg-accent text-accent-foreground"
                : "bg-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function VisibilityPill({
  active,
  title,
  icon,
  label,
  onToggle,
}: {
  active: boolean;
  title?: string;
  icon: ReactNode;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={title}
      onClick={onToggle}
      className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
        active
          ? "border-border bg-accent/70 text-foreground hover:bg-accent"
          : "border-border/60 bg-background text-muted-foreground opacity-65 hover:opacity-100"
      }`}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

/**
 * Live-backed sidebar display preferences (grouping, ordering, and
 * visibility for the thread list), stored locally in client-state.
 */
export function SidebarDisplaySettings() {
  const state = useClientState();
  const { listing } = state;

  const setListing = (patch: Partial<ThreadListing>) =>
    updateState((current) => ({
      ...current,
      listing: { ...current.listing, ...patch },
    }));

  const isDefault =
    listing.groupBy === DEFAULT_LISTING.groupBy &&
    listing.sortBy === DEFAULT_LISTING.sortBy &&
    listing.sortDirection === DEFAULT_LISTING.sortDirection &&
    state.hidden.length === 0 &&
    state.showInitiativeThreads === false &&
    state.showSnoozed === true &&
    state.showArchives === false;

  const resetDefaults = () =>
    updateState((current) => ({
      ...current,
      listing: { ...DEFAULT_LISTING },
      hidden: [],
      showInitiativeThreads: false,
      showSnoozed: true,
      showArchives: false,
    }));

  return (
    <div
      aria-label="Sidebar display preferences"
      className="overflow-hidden rounded-lg border border-border bg-card divide-y divide-border"
    >
      <SettingsRow
        label="Group threads by"
        description="How threads below Pinned are organized."
      >
        <Segmented
          label="Group threads by"
          value={listing.groupBy}
          onChange={(groupBy) => setListing({ groupBy })}
          options={[
            { value: "none", label: "None" },
            { value: "status", label: "Status" },
            { value: "project", label: "Project" },
          ]}
        />
      </SettingsRow>
      <SettingsRow
        label="Sort threads by"
        description="Timestamp used to order threads."
      >
        <Segmented
          label="Sort threads by"
          value={listing.sortBy}
          onChange={(sortBy) => setListing({ sortBy })}
          options={[
            { value: "updated", label: "Date updated" },
            { value: "created", label: "Date created" },
          ]}
        />
      </SettingsRow>
      <SettingsRow
        label="Sort direction"
        description="Order within the thread list and its groups."
      >
        <Segmented
          label="Sort direction"
          value={listing.sortDirection}
          onChange={(sortDirection) => setListing({ sortDirection })}
          options={[
            { value: "descending", label: "Newest first" },
            { value: "ascending", label: "Oldest first" },
          ]}
        />
      </SettingsRow>
      <SettingsRow
        label="Visible statuses and sections"
        description="Toggle which statuses, Snoozed, and Archived sections appear in the thread list."
        controlPlacement="below"
      >
        <div className="flex flex-wrap gap-1.5">
          {STATUSES.map((status) => (
            <VisibilityPill
              key={status}
              active={!state.hidden.includes(status)}
              title={STATUS_HELP[status]}
              icon={<StatusIcon status={status} size="small" />}
              label={STATUS_LABEL[status]}
              onToggle={() =>
                updateState((current) => ({
                  ...current,
                  hidden: toggleValue(current.hidden, status),
                }))
              }
            />
          ))}
          <VisibilityPill
            active={state.showSnoozed}
            icon={
              <HostIcon
                name="Clock"
                fallback="Circle"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            }
            label="Snoozed"
            onToggle={() =>
              updateState((current) => ({
                ...current,
                showSnoozed: !current.showSnoozed,
              }))
            }
          />
          <VisibilityPill
            active={state.showArchives}
            icon={
              <HostIcon
                name="Archive"
                fallback="PackageReceive"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            }
            label="Archived"
            onToggle={() =>
              updateState((current) => ({
                ...current,
                showArchives: !current.showArchives,
              }))
            }
          />
        </div>
      </SettingsRow>
      <SettingsRow
        label="Show legacy Initiative threads in sidebar"
        description="Coordinators, workers and their child threads. Off, they stay in the Initiatives panel."
      >
        <button
          type="button"
          role="switch"
          aria-checked={state.showInitiativeThreads}
          aria-label="Show legacy Initiative threads in sidebar"
          onClick={() =>
            updateState((current) => ({
              ...current,
              showInitiativeThreads: !current.showInitiativeThreads,
            }))
          }
          className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-0 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
            state.showInitiativeThreads ? "bg-primary" : "bg-muted-foreground/30"
          }`}
        >
          <span
            aria-hidden="true"
            className={`inline-block size-4 rounded-full bg-background shadow-sm transition-transform ${
              state.showInitiativeThreads ? "translate-x-[18px]" : "translate-x-0.5"
            }`}
          />
        </button>
      </SettingsRow>
      <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/30 px-4 py-3">
        <span className="text-xs text-muted-foreground">
          Saved on this device.
        </span>
        <button
          type="button"
          disabled={isDefault}
          onClick={resetDefaults}
          className={ghostButtonClass}
        >
          <HostIcon name="RotateCcw" fallback="Circle" className="size-3.5" />
          Reset display defaults
        </button>
      </div>
    </div>
  );
}
