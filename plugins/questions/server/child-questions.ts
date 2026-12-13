// Universal child-thread question forwarding: intercepts user-question prompts
// raised in ANY BB child thread (thread.parentThreadId != null), dismisses or
// cancels them where possible, persists a durable notice in SQLite, and routes
// the questions to the parent thread so the parent coordinator can steer the
// child or ask the user directly. Zero dependency on Initiatives.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { QuestionsStore } from "./store";

type Interactions = BbPluginApi["sdk"]["threads"]["interactions"];
type Interaction = Awaited<ReturnType<Interactions["list"]>>[number];

export const CHILD_QUESTION_STEER =
  "Routed to your parent thread. Do not ask the user directly in a child thread; report or message your parent thread instead.";

const SWEEP_INTERVAL_MS = 60_000;

const optionSchema = z.union([
  z.string(),
  z.object({ label: z.string() }).transform((o) => o.label),
]);

const questionItemSchema = z.union([
  z.object({ title: z.string().min(1), options: z.array(optionSchema).nullish() }),
  z
    .object({ prompt: z.string().min(1), options: z.array(optionSchema).nullish() })
    .transform((q) => ({ title: q.prompt, options: q.options })),
]);

const payloadQuestionsSchema = z.object({
  questions: z.array(questionItemSchema).min(1),
});

interface FormattedQuestion {
  title: string;
  options?: string[] | null;
}

function isQuestionInteraction(row: Interaction): {
  kind: "native" | "plugin";
  isQuestionsRound: boolean;
} | null {
  if (row.status !== "pending") return null;
  if (row.payload.kind === "user_question") {
    return { kind: "native", isQuestionsRound: false };
  }
  const { origin, payload } = row;
  if (payload.kind !== "plugin" || origin?.kind !== "plugin") return null;
  const isQuestionsRound = origin.pluginId === "questions" && origin.rendererId === "round";
  const isSupportedPlugin =
    isQuestionsRound ||
    (origin.pluginId === "provider-codex" && origin.rendererId === "async-question") ||
    (origin.pluginId === "ask-user-question" && origin.rendererId === "ask-user-question");
  return isSupportedPlugin ? { kind: "plugin", isQuestionsRound } : null;
}

function isNotFoundError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 404;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export interface ChildQuestionsHandle {
  sweep(): Promise<void>;
  dispose(): void;
}

export function registerChildQuestionForwarding(
  bb: BbPluginApi,
  store: QuestionsStore,
  options: { sweepIntervalMs?: number; now?: () => number } = {},
): ChildQuestionsHandle {
  const { threads } = bb.sdk;
  const { interactions } = threads;
  const now = options.now ?? (() => Date.now());
  const handling = new Set<string>();
  const sending = new Set<string>();
  const retry = new Set<string>();
  let disposed = false;

  async function deliver(interactionId: string): Promise<void> {
    if (disposed || sending.has(interactionId)) return;
    const notice = store.getPendingChildQuestionNotice(interactionId);
    if (!notice) return;
    sending.add(interactionId);
    try {
      let parent;
      try {
        parent = await threads.get({ threadId: notice.parentThreadId });
      } catch (error) {
        if (isNotFoundError(error)) {
          store.closeChildQuestionNoticesForParent(notice.parentThreadId);
          return;
        }
        throw error;
      }
      if (parent.archivedAt !== null || parent.deletedAt !== null) {
        store.closeChildQuestionNoticesForParent(notice.parentThreadId);
        return;
      }
      await threads.send({
        threadId: notice.parentThreadId,
        senderThreadId: notice.childThreadId,
        mode: "queue-if-active",
        input: [{ type: "text", text: notice.body, mentions: [] }],
      });
      store.markChildQuestionNoticeDelivered(interactionId);
      bb.log.info(
        `Forwarded child question ${interactionId} from ${notice.childThreadId} to ${notice.parentThreadId}`,
      );
    } catch (error) {
      bb.log.warn(`Child question ${interactionId} delivery failed: ${String(error)}`);
    } finally {
      sending.delete(interactionId);
    }
  }

  function readQuestionsRound(threadId: string, roundId: string, fallbackTitle: string): FormattedQuestion[] {
    try {
      const round = store.getRound(threadId, roundId);
      if (round && round.questions.length > 0) {
        return round.questions.map((q) => ({
          title: q.title,
          options: q.options.length > 0 ? q.options.map((o) => o.label) : undefined,
        }));
      }
    } catch (error) {
      bb.log.warn(`Could not read child question round ${roundId}: ${String(error)}`);
    }
    return [{ title: `${fallbackTitle} (Questions round ${roundId})` }];
  }

  async function handle(row: Interaction): Promise<void> {
    if (disposed) return;
    const match = isQuestionInteraction(row);
    if (!match) return;
    const { id, threadId, payload } = row;
    if (handling.has(id) || store.hasChildQuestionNotice(id)) return;

    handling.add(id);
    try {
      const thread = await threads.get({ threadId });
      if (!thread.parentThreadId) return;
      if (store.hasChildQuestionNotice(id)) return;

      const target = { threadId, interactionId: id };
      let items: FormattedQuestion[];
      let dismissed = true;

      if (match.kind === "native" && payload.kind === "user_question") {
        items = payload.questions.map((q) => ({
          title: q.prompt,
          options: q.options?.map((o) => o.label),
        }));
        dismissed = payload.questions.every((q) => q.allowFreeText || !q.required);
        if (dismissed) {
          const answers = payload.questions
            .filter((q) => q.allowFreeText)
            .map((q) => [q.id, { selected: [], freeText: CHILD_QUESTION_STEER }]);
          await interactions.resolve({
            ...target,
            resolution: { kind: "user_answer", answers: Object.fromEntries(answers) },
          });
        }
      } else if (payload.kind === "plugin") {
        const roundId = match.isQuestionsRound
          ? z.object({ roundId: z.string().min(1) }).safeParse(payload.data).data?.roundId
          : undefined;
        items = roundId
          ? readQuestionsRound(threadId, roundId, payload.title)
          : (payloadQuestionsSchema.safeParse(payload.data).data?.questions ?? [{ title: payload.title }]);
        await interactions.cancel(target);
        if (roundId) store.clearOpenHold(threadId, roundId);
      } else {
        return;
      }

      const childTitle = thread.title ?? thread.titleFallback ?? thread.id;
      const body = [
        `Child thread "${childTitle}" (@thread:${threadId}) asked a question. ${
          dismissed
            ? "The child prompt was auto-dismissed."
            : "The child prompt is still pending because it requires a fixed choice and cannot be auto-dismissed."
        }`,
        ...items.map(
          (q) => `- ${q.title}${q.options && q.options.length > 0 ? ` (${q.options.join(" / ")})` : ""}`,
        ),
        `Steer the child with \`bb thread tell ${threadId} ...\` or ask the user in this thread.`,
      ].join("\n");

      const inserted = store.insertChildQuestionNotice({
        interactionId: id,
        parentThreadId: thread.parentThreadId,
        childThreadId: threadId,
        body,
        createdAt: now(),
      });
      if (inserted) await deliver(id);
    } catch (error) {
      if (!isNotFoundError(error)) {
        retry.add(threadId);
        bb.log.warn(`Could not route child question ${id} on ${threadId}: ${String(error)}`);
      }
    } finally {
      handling.delete(id);
    }
  }

  async function inspect(threadId: string): Promise<void> {
    if (disposed) return;
    try {
      const rows = await interactions.list({ threadId });
      for (const row of rows) await handle(row);
    } catch (error) {
      if (!isNotFoundError(error)) {
        retry.add(threadId);
        bb.log.warn(`Could not inspect child questions on ${threadId}: ${String(error)}`);
      }
    }
  }

  async function recoverRunningChildren(): Promise<void> {
    if (disposed || typeof threads.listRunning !== "function") return;
    try {
      const running = await threads.listRunning();
      for (const thread of running) {
        retry.add(thread.id);
      }
    } catch {
      // Unstubbed in unit tests or unavailable during early boot; events and sweeps still cover live threads.
    }
  }

  async function sweep(): Promise<void> {
    if (disposed) return;
    for (const threadId of [...retry]) {
      if (disposed) return;
      retry.delete(threadId);
      await inspect(threadId);
    }
    for (const id of store.listPendingChildQuestionNoticeIds()) {
      if (disposed) return;
      await deliver(id);
    }
  }

  bb.events.on("interaction.pending", ({ interaction }) => {
    void handle(interaction);
  });
  bb.events.on("experimental_thread.events", ({ thread }) => {
    if (thread.parentThreadId) void inspect(thread.id);
  });
  bb.events.on("thread.archived", ({ thread }) => {
    store.closeChildQuestionNoticesForParent(thread.id);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    store.closeChildQuestionNoticesForParent(thread.id);
  });

  const sweepIntervalMs = options.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
  bb.background.service("questions-child-routing", {
    async start(signal) {
      await recoverRunningChildren();
      while (!signal.aborted && !disposed) {
        try {
          await sweep();
        } catch (error) {
          bb.log.warn(`Child question routing sweep failed: ${String(error)}`);
        }
        await sleepAbortable(sweepIntervalMs, signal);
      }
    },
  });

  return {
    sweep,
    dispose() {
      disposed = true;
    },
  };
}
