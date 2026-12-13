export function DropLine({ edge }: { edge: "before" | "after" }) {
  return (
    <span
      aria-hidden="true"
      data-drop-line={edge}
      className={`pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-[var(--timeline-accent)] ${edge === "before" ? "-top-px" : "-bottom-px"}`}
    />
  );
}

export function ThreadDragOverlay({ title, edge }: {
  title: string;
  edge?: "before" | "after";
}) {
  // Keep the chip clear of the insertion line, even when the pointer
  // grabbed the row near its top or bottom.
  return (
    <div
      data-thread-drag-overlay=""
      className={`pointer-events-none ml-6 w-fit max-w-[75%] cursor-grabbing rounded-md border border-border bg-card px-2.5 py-1 text-sm font-medium text-foreground shadow-lg ${edge === "after" ? "-translate-y-9" : "translate-y-9"}`}
    >
      <span className="block truncate">{title}</span>
    </div>
  );
}
