// Global cross-thread Inbox panel: lists every active BB thread with unanswered
// Questions rounds, sorted pinned-first then newest-first, and lets the user
// answer directly inline without leaving the Inbox or jump straight to the thread.
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBbNavigate, type PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { cn } from "@/lib/utils";
import type { InboxItem } from "@/lib/model";
import { inboxQuery, queryKeys, useQuestionsApi } from "@/lib/queries";
import { Icon } from "@/components/ui/icon";
import { ATTENTION_TINT, Chip, Hint, IconButton, PanelButton } from "./primitives";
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
  onSelect: () => void;
  onOpenThread: () => void;
}) {
  return (
    <div
      role="option"
      aria-selected={selected}
      data-inbox-thread={item.threadId}
      className={cn(
        "group relative flex cursor-pointer flex-col gap-1.5 border-b border-[var(--border-seam)] px-3 py-2.5 text-left transition-colors hover:bg-[var(--state-hover)]",
        selected && "bg-[var(--state-active)]",
      )}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect();
        }
      }}
      tabIndex={0}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {item.isPinned ? (
              <span
                className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[var(--surface-raised)] px-1 py-0.5 text-[10px] font-medium text-muted-foreground"
                title="Pinned thread"
              >
                <Icon name="Pin" className="size-2.5" aria-hidden />
                Pinned
              </span>
            ) : null}
            <span className="truncate text-[13px] font-medium text-foreground">{item.title}</span>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[var(--subtle-foreground)]">
            <span className="truncate">{item.projectName}</span>
            <span aria-hidden>·</span>
            <span className="shrink-0 tabular-nums">{formatRelativeTime(item.latestAt)}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Chip tone="pending" aria-label={`${item.unansweredCount} unanswered`}>
            {item.unansweredCount}
          </Chip>
          <IconButton
            icon="ArrowUpRight"
            label={`Open thread ${item.title}`}
            size={22}
            onClick={(event) => {
              event.stopPropagation();
              onOpenThread();
            }}
          />
        </div>
      </div>
      {item.previewQuestions.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {item.previewQuestions.slice(0, 2).map((title, idx) => (
            <li
              key={idx}
              className="truncate text-[12px] text-muted-foreground"
            >
              · {title}
            </li>
          ))}
          {item.unansweredCount > 2 ? (
            <li className="text-[11px] text-[var(--subtle-foreground)]">
              +{item.unansweredCount - 2} more
            </li>
          ) : null}
        </ul>
      ) : null}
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
  const [localSelectedId, setLocalSelectedId] = useState<string>(routeThreadId);
  const [mobileDetailOpen, setMobileDetailOpen] = useState<boolean>(Boolean(routeThreadId));

  useEffect(() => {
    if (routeThreadId) {
      setLocalSelectedId(routeThreadId);
      setMobileDetailOpen(true);
    } else {
      setMobileDetailOpen(false);
    }
  }, [routeThreadId]);

  const items = inbox.data?.items ?? [];
  const totalUnanswered = inbox.data?.totalUnanswered ?? 0;

  const selectedItem =
    items.find((item) => item.threadId === localSelectedId) ?? items[0] ?? null;

  const selectThread = (threadId: string) => {
    setLocalSelectedId(threadId);
    setMobileDetailOpen(true);
    nav.toPluginPanel("inbox", { subPath: threadId });
  };

  const backToList = () => {
    setMobileDetailOpen(false);
    nav.toPluginPanel("inbox", { subPath: "" });
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-[13px] leading-[1.45] text-foreground">
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="Mail" className="size-4 shrink-0" style={{ color: totalUnanswered > 0 ? ATTENTION_TINT : undefined }} aria-hidden />
          <span className="truncate font-medium">Questions Inbox</span>
          {totalUnanswered > 0 ? (
            <Chip tone="pending">{totalUnanswered} open</Chip>
          ) : inbox.data ? (
            <Chip tone="done">All caught up</Chip>
          ) : null}
        </div>
        <IconButton
          icon="ArrowReloadHorizontal"
          label="Refresh inbox"
          size={26}
          disabled={inbox.isFetching}
          onClick={() => void client.invalidateQueries({ queryKey: queryKeys.inbox }, { cancelRefetch: false })}
        />
      </div>

      {inbox.isLoading && !inbox.data ? (
        <InboxSkeleton />
      ) : inbox.isError && !inbox.data ? (
        <div role="alert" className="flex flex-col items-start gap-2 p-4 text-[13px]">
          <div className="text-[var(--destructive-text)]">
            {inbox.error instanceof Error ? inbox.error.message : "Could not load the Questions inbox."}
          </div>
          <PanelButton small onClick={() => void inbox.refetch()}>
            Retry
          </PanelButton>
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 p-6 text-center">
          <Icon name="CircleCheck" className="size-6 text-[var(--subtle-foreground)]" aria-hidden />
          <div className="text-[14px] font-medium text-foreground">All caught up</div>
          <Hint>No active threads have unanswered questions right now.</Hint>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div
            role="listbox"
            aria-label="Threads with open questions"
            className={cn(
              "flex min-h-0 w-full shrink-0 flex-col overflow-y-auto border-r border-border md:w-[320px] lg:w-[360px]",
              mobileDetailOpen && "hidden md:flex",
            )}
          >
            {items.map((item) => (
              <InboxRow
                key={item.threadId}
                item={item}
                selected={selectedItem?.threadId === item.threadId}
                onSelect={() => selectThread(item.threadId)}
                onOpenThread={() => nav.toThread(item.threadId)}
              />
            ))}
          </div>

          <div
            className={cn(
              "flex min-h-0 min-w-0 flex-1 flex-col bg-background",
              !mobileDetailOpen && "hidden md:flex",
            )}
          >
            {selectedItem ? (
              <>
                <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <IconButton
                      icon="ChevronLeft"
                      label="Back to inbox list"
                      size={22}
                      className="md:hidden"
                      onClick={backToList}
                    />
                    {selectedItem.isPinned ? (
                      <Icon name="Pin" className="size-3 shrink-0 text-[var(--subtle-foreground)]" aria-hidden />
                    ) : null}
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium text-foreground">
                        {selectedItem.title}
                      </div>
                      <div className="truncate text-[11px] text-[var(--subtle-foreground)]">
                        {selectedItem.projectName} · {selectedItem.unansweredCount} unanswered
                      </div>
                    </div>
                  </div>
                  <PanelButton small onClick={() => nav.toThread(selectedItem.threadId)}>
                    <Icon name="ArrowUpRight" className="size-3.5" aria-hidden />
                    Open thread
                  </PanelButton>
                </div>
                <div className="min-h-0 flex-1">
                  <QuestionsPanel
                    key={selectedItem.threadId}
                    threadId={selectedItem.threadId}
                    environment={null}
                    params={null}
                  />
                </div>
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
