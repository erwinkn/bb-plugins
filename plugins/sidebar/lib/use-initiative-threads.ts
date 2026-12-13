import { useEffect, useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { projectModeContract } from "./project-mode-contract";
import { queryKeys, treeQuery } from "./queries";
import { refresh } from "./query";

/**
 * The set a failed first read falls back to: the list shows every thread,
 * but membership is still unknown, so nothing acts on that answer.
 */
export const UNCONFIRMED: ReadonlySet<string> = new Set();

/** Both display modes use the same tree. Showing all threads can skip the
 * membership gate, but still needs the Projects rows. */
export function useInitiatives(threadKey: string) {
  const rpc = useRpc<typeof projectModeContract>();
  const client = useQueryClient();
  const query = useQuery(treeQuery(rpc));
  const seenKey = useRef(threadKey);
  useEffect(() => {
    if (seenKey.current === threadKey) return;
    seenKey.current = threadKey;
    refresh(client, queryKeys.tree);
  }, [client, threadKey]);

  const failed = query.failureCount > 0 || query.errorUpdateCount > 0;
  const ids = query.data?.threadIds;
  const membership = useMemo(
    () => (ids ? new Set(ids) : failed ? UNCONFIRMED : null),
    [ids, failed],
  );
  return { ids: membership, initiatives: query.data?.projects ?? [] };
}
