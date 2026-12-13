import type { PluginRpcClient } from "@get-bb/plugin-sdk/app";
import { queryOptions } from "@tanstack/react-query";

import type { contract } from "../shared/contract";
import type { DriveScope } from "../shared/files";
import { SAFETY_POLL_MS, withReadTimeout } from "./query";

export type Api = PluginRpcClient<typeof contract>;

export const queryKeys = {
  scopes: (threadId: string) => ["scopes", threadId] as const,
  list: (threadId: string, scope: DriveScope) => ["list", threadId, scope] as const,
  /** Every open file of one drive: a change signal refreshes them all. */
  files: (threadId: string, scope: DriveScope) => ["file", threadId, scope] as const,
  file: (threadId: string, scope: DriveScope, path: string) => ["file", threadId, scope, path] as const,
};

/** Where the thread's drives live. Only a thread moved under another parent changes it. */
export const scopesQuery = (api: Api, threadId: string) =>
  queryOptions({
    queryKey: queryKeys.scopes(threadId),
    queryFn: () => withReadTimeout(api.call("resolveScopes", { threadId })),
    staleTime: 5 * 60_000,
  });

export const listQuery = (api: Api, threadId: string, scope: DriveScope, enabled = true) =>
  queryOptions({
    queryKey: queryKeys.list(threadId, scope),
    queryFn: () => withReadTimeout(api.call("list", { threadId, scope })),
    refetchInterval: SAFETY_POLL_MS,
    enabled,
  });

export const fileQuery = (api: Api, threadId: string, scope: DriveScope, path: string) =>
  queryOptions({
    queryKey: queryKeys.file(threadId, scope, path),
    queryFn: () => withReadTimeout(api.call("read", { threadId, scope, path })),
  });
