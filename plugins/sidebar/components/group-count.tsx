/** Decorative count on the Archived and Snoozed headers. */
export function GroupCount({ count }: { count: number }) {
  return (
    <span
      aria-hidden="true"
      data-group-count={count}
      className="shrink-0 rounded bg-muted px-1 text-[10px] leading-4 tabular-nums text-muted-foreground"
    >
      {count}
    </span>
  );
}
