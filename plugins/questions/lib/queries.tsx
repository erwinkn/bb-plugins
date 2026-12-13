import { useEffect, useRef, type ComponentType } from "react";
import { QueryClientProvider, queryOptions } from "@tanstack/react-query";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { REALTIME_CHANNEL, inboxStateSchema, type ChangeSignal } from "./model";
import { getQuestionsQueryClient, refresh } from "./query";

export const READ_TIMEOUT_MS = 15_000;
export const SAFETY_POLL_MS = 60_000;

export type QuestionsRpcClient = ReturnType<typeof useRpc<typeof rpcContract>>;

export const queryKeys = {
  inbox: ["questions-inbox"] as const,
};

const PERSISTED = {
  "questions-inbox": inboxStateSchema,
};

export const questionsQueryClient = () => getQuestionsQueryClient(PERSISTED);

export function withReadTimeout<T>(promise: Promise<T>, timeoutMs = READ_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Questions inbox read timed out.")), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export const inboxQuery = (api: QuestionsRpcClient) =>
  queryOptions({
    queryKey: queryKeys.inbox,
    queryFn: () => withReadTimeout(api.call("questions_inbox", {})),
    refetchInterval: SAFETY_POLL_MS,
    refetchIntervalInBackground: false,
  });

export const useQuestionsApi = () => useRpc<typeof rpcContract>();

const INBOX_RELEVANT_KINDS = new Set<ChangeSignal["kind"]>([
  "round-created",
  "submission",
  "prompt-opened",
  "prompt-closed",
  "inbox",
]);

export function useInboxSync(): void {
  const client = questionsQueryClient();
  const connection = useRealtimeConnectionState();
  const connectedBefore = useRef(false);

  useEffect(() => {
    if (connection === "connected") {
      if (connectedBefore.current) refresh(client, queryKeys.inbox);
      connectedBefore.current = true;
    }
  }, [connection, client]);

  useRealtime(REALTIME_CHANNEL, (payload) => {
    const signal = payload as Partial<ChangeSignal> | null;
    if (!signal?.kind || INBOX_RELEVANT_KINDS.has(signal.kind)) {
      refresh(client, queryKeys.inbox);
    }
  });
}

function QuerySync() {
  useInboxSync();
  return null;
}

export function withQueries<P extends object>(Component: ComponentType<P>) {
  return function WithQueriesWrapper(props: P) {
    return (
      <QueryClientProvider client={questionsQueryClient()}>
        <QuerySync />
        <Component {...props} />
      </QueryClientProvider>
    );
  };
}
