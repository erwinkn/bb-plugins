import { z } from "zod";
import { abortable, linkSignals } from "./signals.js";

export type ThreadContext =
  | { kind: "none" }
  | {
      kind: "member";
      memberKind: "coordinator" | "worker" | "adhoc";
      role: "coordinator" | "work" | "review" | "adhoc";
      state: "active" | "stopped" | "retired" | "former";
      archived: boolean;
      paused: boolean;
      // The member's W#, null for a coordinator or adhoc thread.
      worker: string | null;
      // The last assignment whose brief reached this thread, and a later one still undelivered.
      assignment: { ref: string; phase: AssignmentPhase } | null;
      next: { ref: string; phase: AssignmentPhase } | null;
      // When that assignment was reported (its assignment.reportedAt), null before a report or from
      // an Initiatives that does not send it.
      reportedAt: number | null;
      // The review pending or running of the thread's latest report (D440).
      review: { ref: string; worker: string; since: number } | null;
    }
  | { kind: "unknown"; reason: string };

const assignmentPhaseSchema = z.enum([
  "pending",
  "active",
  "reported",
  "accepted",
  "rejected",
  "cancelled",
  "failed",
]);
type AssignmentPhase = z.infer<typeof assignmentPhaseSchema>;

// reportedAt is read leniently like review: absent or malformed means no reported grace.
const assignmentSchema = z
  .object({
    ref: z.string().min(1),
    phase: assignmentPhaseSchema,
    reportedAt: z.number().int().nullable().optional().catch(null),
  })
  .passthrough();

// Read leniently: an Initiatives that predates it, or a malformed one, means no review hold, not an
// unknown context.
const reviewSchema = z
  .object({ ref: z.string().min(1), worker: z.string().min(1), since: z.number().int() })
  .passthrough();

const membershipSchema = z
  .object({
    kind: z.enum(["coordinator", "worker", "adhoc"]),
    role: z.enum(["coordinator", "work", "review", "adhoc"]),
    state: z.enum(["active", "stopped", "retired", "former"]),
    archived: z.boolean(),
    paused: z.boolean(),
    worker: z.string().nullable().catch(null),
    assignment: assignmentSchema.nullable(),
    next: assignmentSchema.nullable(),
    review: reviewSchema.nullable().catch(null),
  })
  .passthrough();

export const threadContextResponseSchema = z
  .object({
    version: z.literal(1),
    threadId: z.string().min(1),
    membership: membershipSchema.nullable(),
  })
  .passthrough();

const errorResponseSchema = z
  .object({
    version: z.literal(1),
    error: z.object({ code: z.string().min(1) }).passthrough(),
  })
  .passthrough();

// The usage ledger's role label for a thread: its Initiative role, "coordinator" for a coordinator
// in any role, "standalone" with no Initiative record, null when unknown.
export function threadRoleLabel(context: ThreadContext | null): string | null {
  if (context === null || context.kind === "unknown") return null;
  if (context.kind === "none") return "standalone";
  return context.memberKind === "coordinator" ? "coordinator" : context.role;
}

export const INITIATIVES_PLUGIN_ID = "initiatives";
const CONTEXT_PATH = "/api/v1/plugins/initiatives/http/context/v1/thread";
const CONTEXT_TIMEOUT_MS = 2_000;
const CONTEXT_CACHE_MS = 30_000;
const MAX_CONTEXT_BYTES = 64 * 1024;
const MAX_CACHED_CONTEXTS = 256;

export interface ThreadContextReader {
  read(
    threadId: string,
    signal: AbortSignal,
    options?: { fresh?: boolean },
  ): Promise<ThreadContext>;
  // The last membership or no-record read for the thread, however old, without a request. Labels only.
  peek(threadId: string): ThreadContext | null;
}

export function createInitiativesContextReader(deps: {
  fetch: typeof fetch;
  baseUrl: () => string;
  token: () => Promise<string>;
  now: () => number;
  timeoutMs?: number;
}): ThreadContextReader {
  const cache = new Map<string, { at: number; context: ThreadContext }>();
  // The last answer that said something about the thread (a membership or no record), for labels.
  const labels = new Map<string, ThreadContext>();
  return {
    async read(threadId, signal, options = {}) {
      const cached = cache.get(threadId);
      if (
        !options.fresh &&
        cached !== undefined &&
        deps.now() - cached.at < CONTEXT_CACHE_MS
      )
        return cached.context;
      const context = await readOnce(deps, threadId, signal);
      cache.delete(threadId);
      if (context.kind !== "unknown" && !signal.aborted) {
        labels.delete(threadId);
        labels.set(threadId, context);
        while (labels.size > MAX_CACHED_CONTEXTS) {
          const oldest = labels.keys().next();
          if (!oldest.done) labels.delete(oldest.value);
        }
      }
      // Only a membership is cached. "none" may be a worker whose spawn is not linked yet, and an
      // unknown or canceled read says nothing about the thread.
      if (context.kind !== "member" || signal.aborted) return context;
      cache.set(threadId, { at: deps.now(), context });
      while (cache.size > MAX_CACHED_CONTEXTS) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      return context;
    },
    peek: (threadId) => labels.get(threadId) ?? null,
  };
}

async function readOnce(
  deps: Parameters<typeof createInitiativesContextReader>[0],
  threadId: string,
  signal: AbortSignal,
): Promise<ThreadContext> {
  // One deadline for the whole read: the plugin token, the request and its body.
  const deadline = linkSignals([signal], deps.timeoutMs ?? CONTEXT_TIMEOUT_MS);
  let response: Response;
  let text: string;
  try {
    let token: string;
    try {
      token = await abortable(deps.token(), deadline.signal);
    } catch {
      return {
        kind: "unknown",
        reason: deadline.signal.aborted
          ? "Initiatives plugin token timed out"
          : "Initiatives plugin token unavailable",
      };
    }
    const url = new URL(CONTEXT_PATH, deps.baseUrl());
    url.searchParams.set("threadId", threadId);
    response = await deps.fetch(url, {
      headers: { "x-bb-plugin-token": token, accept: "application/json" },
      signal: deadline.signal,
    });
    text = await readText(response, MAX_CONTEXT_BYTES);
  } catch (error) {
    return {
      kind: "unknown",
      reason:
        error instanceof ContextTooLarge
          ? "Initiatives context response too large"
          : "Initiatives context read failed or timed out",
    };
  } finally {
    deadline.dispose();
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return {
      kind: "unknown",
      reason: `Initiatives context read returned HTTP ${response.status} without a v1 body`,
    };
  }
  if (!response.ok) {
    const failure = errorResponseSchema.safeParse(body);
    return {
      kind: "unknown",
      reason: failure.success
        ? `Initiatives context error ${failure.data.error.code} (HTTP ${response.status})`
        : `Initiatives context read returned HTTP ${response.status} without a v1 body`,
    };
  }
  const result = threadContextResponseSchema.safeParse(body);
  if (!result.success || result.data.threadId !== threadId)
    return {
      kind: "unknown",
      reason: "Initiatives context response does not match contract v1",
    };
  const membership = result.data.membership;
  if (membership === null) return { kind: "none" };
  return {
    kind: "member",
    memberKind: membership.kind,
    role: membership.role,
    state: membership.state,
    archived: membership.archived,
    paused: membership.paused,
    worker: membership.worker,
    assignment:
      membership.assignment === null
        ? null
        : { ref: membership.assignment.ref, phase: membership.assignment.phase },
    next:
      membership.next === null
        ? null
        : { ref: membership.next.ref, phase: membership.next.phase },
    reportedAt: membership.assignment?.reportedAt ?? null,
    review:
      membership.review === null
        ? null
        : { ref: membership.review.ref, worker: membership.review.worker, since: membership.review.since },
  };
}

class ContextTooLarge extends Error {}

async function readText(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new ContextTooLarge();
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
