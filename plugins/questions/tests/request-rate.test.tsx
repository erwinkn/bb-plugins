// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { REALTIME_CHANNEL, type InboxState } from "../lib/model";
import { resetQuestionsQueryClient } from "../lib/query";

vi.mock("sonner", () => {
  const fn = () => {};
  return { toast: Object.assign(fn, { success: fn, error: fn, warning: fn }) };
});

const app = await loadPluginApp(() => import("../app"));

beforeEach(() => {
  window.localStorage.clear();
  resetQuestionsQueryClient();
});

afterEach(() => {
  cleanup();
  resetQuestionsQueryClient();
});

describe("Questions Inbox request rate bounds", () => {
  it("shares cache across panel + badge, ignores ordinary draft edits, coalesces bursts, and refreshes on reconnect", async () => {
    let inboxCalls = 0;
    const data: InboxState = { items: [], totalUnanswered: 0 };
    const rpc = {
      questions_inbox: async () => {
        inboxCalls += 1;
        return structuredClone(data);
      },
      questions_header: async ({ threadId }: { threadId: string }) => ({ threadId, round: null }),
      questions_state: async ({ threadId }: { threadId: string }) => ({
        threadId,
        rounds: [],
        answers: [],
        summary: null,
        submissions: [],
        openRoundId: null,
      }),
      questions_round: async () => ({ round: null, answers: [], labels: {} }),
      questions_save_draft: async () => ({
        outcome: "saved" as const,
        state: { questionId: "q1", roundId: "r1", draft: null, version: 1, submitted: null, submittedAt: null, submissionId: null },
      }),
      questions_upload_attachment: async () => ({
        outcome: "saved" as const,
        state: { questionId: "q1", roundId: "r1", draft: null, version: 1, submitted: null, submittedAt: null, submissionId: null },
      }),
      questions_attachment_preview: async () => ({ dataUrl: null }),
      questions_search_paths: async () => ({ environmentId: null, hostId: null, hits: [], truncated: false, unavailable: null }),
      questions_submit: async () => ({ outcome: "nothing" as const }),
    };

    const navPanel = app.navPanels.find((p) => p.id === "inbox")!;
    const PanelComponent = navPanel.component;
    function PanelWithBadge(props: PluginNavPanelProps) {
      navPanel.experimental_useBadge!();
      return <PanelComponent {...props} />;
    }

    const rendered = renderSlot<PluginNavPanelProps, typeof rpcContract>(
      { component: PanelWithBadge },
      { subPath: "" },
      { rpc },
    );

    await waitFor(() => expect(rendered.getByText("No active threads have unanswered questions right now.")).toBeTruthy());
    // Mounting both InboxPanel and experimental_useBadge triggers exactly 1 RPC call.
    expect(inboxCalls).toBe(1);

    // Ordinary draft saves ("answers") trigger 0 inbox refetches.
    await rendered.emitRealtime(REALTIME_CHANNEL, { threadId: "thr_1", kind: "answers" });
    await rendered.emitRealtime(REALTIME_CHANNEL, { threadId: "thr_1", kind: "answers" });
    await new Promise((r) => setTimeout(r, 250));
    expect(inboxCalls).toBe(1);

    // A burst of inbox-relevant signals coalesces into 1 refetch.
    await rendered.emitRealtime(REALTIME_CHANNEL, { threadId: "thr_1", kind: "round-created" });
    await rendered.emitRealtime(REALTIME_CHANNEL, { threadId: "thr_1", kind: "prompt-opened" });
    await rendered.emitRealtime(REALTIME_CHANNEL, { threadId: "thr_2", kind: "submission" });
    await waitFor(() => expect(inboxCalls).toBe(2));

    // Reconnect triggers 1 refresh.
    await rendered.setRealtimeConnectionState("reconnecting");
    await rendered.setRealtimeConnectionState("connected");
    await waitFor(() => expect(inboxCalls).toBe(3));
  });
});
