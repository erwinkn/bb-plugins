// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import type { InboxState, Question, Round, ThreadState } from "../lib/model";
import { emptyAnswer, REALTIME_CHANNEL } from "../lib/model";
import { resetQuestionsQueryClient } from "../lib/query";

vi.mock("sonner", () => {
  const fn = () => {};
  return { toast: Object.assign(fn, { success: fn, error: fn, warning: fn }) };
});

const app = await loadPluginApp(() => import("../app"));

function makeQuestion(id: string, title: string): Question {
  return {
    id,
    title,
    help: null,
    select: null,
    options: [],
    cites: [],
    attachments: false,
    references: false,
    confidence: false,
  };
}

function makeRound(id: string, threadId: string, questions: Question[]): Round {
  return { id, threadId, number: 1, mode: "panel", intro: null, questions, createdAt: 10_000 };
}

beforeEach(() => {
  window.localStorage.clear();
  resetQuestionsQueryClient();
});

afterEach(() => {
  cleanup();
  resetQuestionsQueryClient();
});

describe("Global Questions Inbox panel and badge", () => {
  it("renders open threads, switches inline QuestionsPanel, navigates to thread, and drives experimental_useBadge", async () => {
    const inboxData: InboxState = {
      items: [
        {
          threadId: "thr_pinned",
          title: "Release Checklist",
          projectId: "proj_1",
          projectName: "Equisafe",
          isPinned: true,
          unansweredCount: 2,
          totalOpenCount: 2,
          latestAt: Date.now() - 60_000,
          previewQuestions: ["Ship to staging?", "Tag version?"],
        },
        {
          threadId: "thr_other",
          title: "UI Polish",
          projectId: "proj_2",
          projectName: "BB Plugins",
          isPinned: false,
          unansweredCount: 1,
          totalOpenCount: 1,
          latestAt: Date.now() - 120_000,
          previewQuestions: ["Use compact header?"],
        },
      ],
      totalUnanswered: 3,
    };

    const delivered = { ...emptyAnswer(), text: "Yes" };
    const states = new Map<string, ThreadState>([
      [
        "thr_pinned",
        {
          threadId: "thr_pinned",
          rounds: [
            makeRound("rnd_1", "thr_pinned", [makeQuestion("q1", "Ship to staging?"), makeQuestion("q2", "Tag version?")]),
            { ...makeRound("rnd_done", "thr_pinned", [makeQuestion("q4", "Already answered?")]), number: 2, createdAt: 11_000 },
          ],
          answers: [{
            questionId: "q4", roundId: "rnd_done", version: 1, draft: delivered,
            submitted: delivered, submittedAt: 12_000, submissionId: "submission",
          }],
          summary: null,
          submissions: [],
          openRoundId: "rnd_1",
        },
      ],
      [
        "thr_other",
        {
          threadId: "thr_other",
          rounds: [makeRound("rnd_2", "thr_other", [makeQuestion("q3", "Use compact header?")])],
          answers: [],
          summary: null,
          submissions: [],
          openRoundId: "rnd_2",
        },
      ],
    ]);

    let inboxCalls = 0;
    const rpc = {
      questions_inbox: async () => {
        inboxCalls += 1;
        return structuredClone(inboxData);
      },
      questions_state: async ({ threadId }: { threadId: string }) => structuredClone(states.get(threadId)!),
      questions_header: async ({ threadId }: { threadId: string }) => ({ threadId, round: null }),
      questions_round: async () => ({ round: null, answers: [], labels: {} }),
      questions_save_draft: async () => ({ outcome: "saved" as const, state: { questionId: "q1", roundId: "rnd_1", draft: null, version: 1, submitted: null, submittedAt: null, submissionId: null } }),
      questions_upload_attachment: async () => ({ outcome: "saved" as const, state: { questionId: "q1", roundId: "rnd_1", draft: null, version: 1, submitted: null, submittedAt: null, submissionId: null } }),
      questions_attachment_preview: async () => ({ dataUrl: null }),
      questions_search_paths: async () => ({ environmentId: null, hostId: null, hits: [], truncated: false, unavailable: null }),
      questions_submit: async () => ({ outcome: "nothing" as const }),
    };

    const navPanel = app.navPanels.find((p) => p.id === "inbox");
    expect(navPanel).toBeDefined();
    expect(navPanel!.title).toBe("Inbox");
    expect(navPanel!.icon).toBe("Inbox");

    const rendered = renderSlot<PluginNavPanelProps, typeof rpcContract>(navPanel!, { subPath: "" }, { rpc });

    await waitFor(() => {
      expect(rendered.getAllByText("Release Checklist").length).toBeGreaterThan(0);
    });
    expect(rendered.getByText("Pinned")).toBeTruthy();
    expect(rendered.getByText("3 open")).toBeTruthy();
    expect(rendered.getByText("UI Polish")).toBeTruthy();
    // Default selected thread's QuestionsPanel is rendered inline
    await waitFor(() => {
      expect(rendered.container.querySelector('[data-q="q1"]')?.textContent).toContain("Ship to staging?");
      expect(rendered.container.querySelector('[data-q="q4"]')).toBeNull();
    });

    const first = rendered.container.querySelector<HTMLButtonElement>('[data-inbox-thread="thr_pinned"]')!;
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rendered.container.querySelector('[data-inbox-thread="thr_other"]'));
    expect(first.getAttribute("aria-current")).toBe("page");
    expect(rendered.queryByText("Draft saved")).toBeNull();

    // Clicking the second thread switches the inline QuestionsPanel
    fireEvent.click(rendered.container.querySelector('[data-inbox-thread="thr_other"]')!);
    await waitFor(() => {
      expect(rendered.container.querySelector('[data-q="q3"]')?.textContent).toContain("Use compact header?");
    });

    const back = rendered.getByRole("button", { name: "Back to inbox list" });
    fireEvent.click(back);
    expect(document.activeElement).toBe(rendered.container.querySelector('[data-inbox-thread="thr_other"]'));
    expect(rendered.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel", options: { subPath: "" } });

    // Clicking "Open thread" navigates to the selected thread
    fireEvent.click(rendered.getByRole("button", { name: /^Open thread$/i }));
    expect(rendered.navigateCalls).toContainEqual({ method: "toThread", threadId: "thr_other" });

    // Realtime signal triggers a coalesced refresh
    const callsBefore = inboxCalls;
    inboxData.items = [];
    inboxData.totalUnanswered = 0;
    await rendered.emitRealtime(REALTIME_CHANNEL, { threadId: "thr_other", kind: "submission" });
    await rendered.emitRealtime(REALTIME_CHANNEL, { threadId: "thr_pinned", kind: "submission" });
    await waitFor(() => {
      expect(rendered.getByText("All caught up")).toBeTruthy();
    });
    // Burst of two signals coalesced into a single refetch
    expect(inboxCalls - callsBefore).toBe(1);
  });

  it("returns critical count badge when unanswered > 0 and null when 0", async () => {
    const inboxData: InboxState = {
      items: [
        {
          threadId: "thr_1",
          title: "Thread 1",
          projectId: "proj_1",
          projectName: "Proj",
          isPinned: false,
          unansweredCount: 4,
          totalOpenCount: 4,
          latestAt: Date.now(),
          previewQuestions: ["Question?"],
        },
      ],
      totalUnanswered: 4,
    };
    const navPanel = app.navPanels.find((p) => p.id === "inbox")!;
    expect(navPanel.experimental_useBadge).toBeDefined();

    let latestBadge: unknown = "unset";
    function BadgeProbe() {
      latestBadge = navPanel.experimental_useBadge!();
      return null;
    }

    const rendered = renderSlot<Record<string, never>, typeof rpcContract>(
      { component: BadgeProbe },
      {},
      {
        rpc: {
          questions_inbox: async () => structuredClone(inboxData),
          questions_header: async ({ threadId }) => ({ threadId, round: null }),
          questions_state: async ({ threadId }) => ({ threadId, rounds: [], answers: [], summary: null, submissions: [], openRoundId: null }),
          questions_round: async () => ({ round: null, answers: [], labels: {} }),
          questions_save_draft: async () => ({ outcome: "saved" as const, state: { questionId: "q1", roundId: "r1", draft: null, version: 1, submitted: null, submittedAt: null, submissionId: null } }),
          questions_upload_attachment: async () => ({ outcome: "saved" as const, state: { questionId: "q1", roundId: "r1", draft: null, version: 1, submitted: null, submittedAt: null, submissionId: null } }),
          questions_attachment_preview: async () => ({ dataUrl: null }),
          questions_search_paths: async () => ({ environmentId: null, hostId: null, hits: [], truncated: false, unavailable: null }),
          questions_submit: async () => ({ outcome: "nothing" as const }),
        },
      },
    );

    await waitFor(() => {
      expect(latestBadge).toEqual({
        count: 4,
        label: "4 unanswered questions",
        tone: "critical",
      });
    });

    inboxData.items = [];
    inboxData.totalUnanswered = 0;
    await rendered.emitRealtime(REALTIME_CHANNEL, { threadId: "thr_1", kind: "submission" });
    await waitFor(() => {
      expect(latestBadge).toBeNull();
    });
  });

  it("handles malformed subPath, error retry, and independent Open thread activation", async () => {
    let shouldFail = true;
    const inboxData: InboxState = {
      items: [
        {
          threadId: "thr_1",
          title: "Alpha Thread",
          projectId: "proj_1",
          projectName: "Proj",
          isPinned: false,
          unansweredCount: 1,
          totalOpenCount: 1,
          latestAt: Date.now(),
          previewQuestions: ["Ship?"],
        },
      ],
      totalUnanswered: 1,
    };
    const navPanel = app.navPanels.find((p) => p.id === "inbox")!;
    const rendered = renderSlot<PluginNavPanelProps, typeof rpcContract>(
      navPanel,
      { subPath: "%E0%A4%A" }, // malformed percent encoding must not crash
      {
        rpc: {
          questions_inbox: async () => {
            if (shouldFail) throw new Error("Server temporarily unavailable");
            return structuredClone(inboxData);
          },
          questions_header: async ({ threadId }) => ({ threadId, round: null }),
          questions_state: async ({ threadId }) => ({
            threadId,
            rounds: [makeRound("rnd_1", threadId, [makeQuestion("q1", "Ship?")])],
            answers: [],
            summary: null,
            submissions: [],
            openRoundId: "rnd_1",
          }),
          questions_round: async () => ({ round: null, answers: [], labels: {} }),
          questions_save_draft: async () => ({ outcome: "saved" as const, state: { questionId: "q1", roundId: "rnd_1", draft: null, version: 1, submitted: null, submittedAt: null, submissionId: null } }),
          questions_upload_attachment: async () => ({ outcome: "saved" as const, state: { questionId: "q1", roundId: "rnd_1", draft: null, version: 1, submitted: null, submittedAt: null, submissionId: null } }),
          questions_attachment_preview: async () => ({ dataUrl: null }),
          questions_search_paths: async () => ({ environmentId: null, hostId: null, hits: [], truncated: false, unavailable: null }),
          questions_submit: async () => ({ outcome: "nothing" as const }),
        },
      },
    );

    await waitFor(() => {
      expect(rendered.getByText("Server temporarily unavailable")).toBeTruthy();
    });

    shouldFail = false;
    fireEvent.click(rendered.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(rendered.getAllByText("Alpha Thread").length).toBeGreaterThan(0);
    });

    // The shortcut navigates straight to the thread without selecting its row.
    const navCallsBefore = rendered.navigateCalls.length;
    const nestedBtn = rendered.getByRole("button", { name: "Open thread Alpha Thread" });
    expect(nestedBtn.closest("[data-inbox-thread]")).toBeNull();
    fireEvent.click(nestedBtn);
    expect(rendered.navigateCalls.slice(navCallsBefore)).toEqual([{ method: "toThread", threadId: "thr_1" }]);
  });
});
