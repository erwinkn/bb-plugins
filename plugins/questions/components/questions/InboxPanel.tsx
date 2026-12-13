// Global cross-thread Inbox panel: lists every active BB thread with unanswered
// Questions rounds, sorted pinned-first then newest-first, and lets the user
// answer directly inline without leaving the Inbox or jump straight to the thread.
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBbNavigate, type PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { cn } from "@/lib/utils";
import type { InboxItem } from "@/lib/model";
import { inboxQuery, queryKeys, useQuestionsApi } from "@/lib/queries";
import { Icon } from "@/components/ui/icon";
import { Chip, IconButton, PanelButton } from "./primitives";
import { QuestionsPanel } from "./QuestionsPanel";

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

function InboxSkeleton() {
  return (
    <div className="flex flex-col gap-2 p-3" aria-busy="true" aria-label="Loading inbox">
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className="flex flex-col gap-1.5 rounded-lg border border-border bg-[var(--surface-raised)] p-3 animate-pulse"
        >
          <div className="h-3.5 w-2/3 rounded bg-[var(--state-hover)]" />
          <div className="h-3 w-1/3 rounded bg-[var(--state-hover)]" />
          <div className="h-3 w-5/6 rounded bg-[var(--state-hover)]" />
        </div>
      ))}
    </div>
  );
}

function InboxRow({
  item,
  selected,
  onSelect,
  onOpenThread,
}: {
  item: InboxItem;
  selected: boolean;
  onSelect: (keyboard: boolean) => void;
  onOpenThread: () => void;
}) {
  return (
    <div className="relative border-b border-[var(--border-seam)]">
      <button
        type="button"
        aria-current={selected ? "page" : undefined}
        data-inbox-thread={item.threadId}
        onClick={(event) => onSelect(event.detail === 0)}
        className={cn(
          "flex w-full cursor-pointer flex-col gap-1 px-3 py-2.5 text-left transition-colors hover:bg-[var(--state-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          selected && "@min-[700px]:bg-[var(--state-active)] @min-[700px]:shadow-[inset_2px_0_var(--warning-text)]",
        )}
      >
        <span className="flex w-full items-center gap-1.5 pr-7">
          {item.isPinned && (
            <span className="shrink-0 text-muted-foreground" title="Pinned thread">
              <Icon name="Pin" className="size-3" aria-hidden />
              <span className="sr-only">Pinned</span>
            </span>
          )}
          <span className="min-w-0 flex-1 truncate font-medium" title={item.title}>{item.title}</span>
          <Chip tone="pending" aria-label={`${item.unansweredCount} unanswered`}>{item.unansweredCount}</Chip>
        </span>
        {item.previewQuestions.slice(0, 2).map((title, idx) => (
          <span key={idx} className="w-full truncate text-xs text-muted-foreground" title={title}>
            <span className="sr-only">Question {idx + 1}</span>{title}
          </span>
        ))}
        <span className="flex w-full items-center gap-2 text-[11px] text-[var(--subtle-foreground)]">
          <span className="min-w-0 flex-1 truncate">{item.projectName}</span>
          <span className="shrink-0 tabular-nums">{formatRelativeTime(item.latestAt)}</span>
        </span>
      </button>
      <IconButton
        icon="ArrowUpRight"
        label={`Open thread ${item.title}`}
        className="absolute right-2 top-1.5"
        onClick={onOpenThread}
      />
    </div>
  );
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function InboxPanel({ subPath }: PluginNavPanelProps) {
  const api = useQuestionsApi();
  const client = useQueryClient();
  const nav = useBbNavigate();
  const inbox = useQuery(inboxQuery(api));

  const routeThreadId = subPath ? safeDecodeSegment(subPath.split("/")[0] ?? "") : "";
  const [picked, setPicked] = useState(routeThreadId);
  const [current, setCurrent] = useState(routeThreadId);
  const list = useRef<HTMLElement>(null);
  const detail = useRef<HTMLElement>(null);

  useEffect(() => {
    setPicked(routeThreadId);
    if (routeThreadId) setCurrent(routeThreadId);
  }, [routeThreadId]);

  const items = inbox.data?.items ?? [];
  const totalUnanswered = inbox.data?.totalUnanswered ?? 0;
  const selectedItem = items.find((item) => item.threadId === current) ?? items[0];
  const mobileDetailOpen = !!picked && picked === selectedItem?.threadId;

  // Keep the draft in view when realtime reorders the list. If the picked
  // thread is resolved, go back to the list on narrow panels.
  useEffect(() => {
    if (!inbox.data || inbox.isFetching) return;
    setCurrent(selectedItem?.threadId ?? "");
    if (picked && picked !== selectedItem?.threadId) setPicked("");
  }, [inbox.data, inbox.isFetching, picked, selectedItem?.threadId]);

  const wasOpen = useRef(false);
  useEffect(() => {
    if (mobileDetailOpen) detail.current?.querySelector("button")?.focus();
    else if (wasOpen.current) list.current?.querySelector<HTMLButtonElement>("[aria-current]")?.focus();
    wasOpen.current = mobileDetailOpen;
  }, [mobileDetailOpen]);

  const selectThread = (threadId: string, keyboard: boolean) => {
    // Desktop shows both panes. Skip the remaining rows on keyboard activation.
    if (keyboard) detail.current?.querySelector<HTMLButtonElement>('[aria-label="Open thread"]')?.focus();
    setCurrent(threadId);
    setPicked(threadId);
    nav.toPluginPanel("inbox", { subPath: threadId });
  };

  const backToList = () => {
    setPicked("");
    nav.toPluginPanel("inbox", { subPath: "" });
  };

  const header = (
    <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
      <h1 className="text-sm font-semibold">Inbox</h1>
      {totalUnanswered > 0 && <Chip tone="pending">{totalUnanswered} open</Chip>}
      <IconButton
        icon="ArrowReloadHorizontal"
        label="Refresh inbox"
        className="ml-auto"
        disabled={inbox.isFetching}
        onClick={() => void client.invalidateQueries({ queryKey: queryKeys.inbox }, { cancelRefetch: false })}
      />
    </div>
  );

  return (
    <div className="@container flex h-full min-h-0 flex-col overflow-hidden bg-background text-[13px] leading-[1.45] text-foreground">
      {!selectedItem && header}
      {inbox.isLoading && !inbox.data ? (
        <InboxSkeleton />
      ) : inbox.isError && !inbox.data ? (
        <div role="alert" className="flex flex-col items-start gap-2 p-4 text-[13px]">
          <div className="text-[var(--destructive-text)]">
            {inbox.error instanceof Error ? inbox.error.message : "Could not load inbox."}
          </div>
          <PanelButton small onClick={() => void inbox.refetch()}>Retry</PanelButton>
        </div>
      ) : !selectedItem ? (
        <div role="status" className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <Icon name="CircleCheck" className="size-6 text-[var(--subtle-foreground)]" aria-hidden />
          <span className="text-sm font-medium">All caught up</span>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <nav
            ref={list}
            aria-label="Threads with open questions"
            className={cn(
              "min-h-0 w-full shrink-0 flex-col @min-[700px]:flex @min-[700px]:w-[clamp(17rem,30%,23rem)] @min-[700px]:border-r @min-[700px]:border-border",
              mobileDetailOpen ? "hidden" : "flex",
            )}
          >
            {header}
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-inbox-thread]"));
                const index = rows.indexOf(event.target as HTMLButtonElement);
                if (index < 0) return;
                event.preventDefault();
                rows[index + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
              }}
            >
              {items.map((item) => (
                <InboxRow
                  key={item.threadId}
                  item={item}
                  selected={selectedItem.threadId === item.threadId}
                  onSelect={(keyboard) => selectThread(item.threadId, keyboard)}
                  onOpenThread={() => nav.toThread(item.threadId)}
                />
              ))}
            </div>
          </nav>
          <section ref={detail} aria-label="Answer questions"
            className={cn("min-h-0 min-w-0 flex-1 flex-col @min-[700px]:flex", mobileDetailOpen ? "flex" : "hidden")}>
            <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
              <IconButton
                icon="ChevronLeft"
                label="Back to inbox list"
                size={28}
                className="@min-[700px]:hidden"
                onClick={backToList}
              />
              <div className="min-w-0 flex-1">
                <h2 className="truncate font-semibold" title={selectedItem.title}>{selectedItem.title}</h2>
                <div className="flex items-center gap-1.5 text-[11px] text-[var(--subtle-foreground)]">
                  <span className="truncate">{selectedItem.projectName}</span>
                  <span className="shrink-0">· {selectedItem.unansweredCount} unanswered</span>
                </div>
              </div>
              <PanelButton small aria-label="Open thread" onClick={() => nav.toThread(selectedItem.threadId)}>
                <Icon name="ArrowUpRight" className="size-3.5" aria-hidden />
                <span className="hidden @min-[440px]:inline">Open thread</span>
              </PanelButton>
            </div>
            <div className="min-h-0 flex-1">
              <QuestionsPanel key={selectedItem.threadId} inbox threadId={selectedItem.threadId} environment={null} params={null} />
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
