import { useRealtime, useRealtimeConnectionState, type PluginRpcClient } from "@get-bb/plugin-sdk/app";
import { queryOptions, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import type { contract } from "../shared/contract";
import type { DriveScope } from "../shared/files";
import { PROJECTS_CHANGED } from "../shared/signal";
import { refresh, SAFETY_POLL_MS, withReadTimeout } from "./query";

export type Api = PluginRpcClient<typeof contract>;
export type Target = { threadId: string; scope: DriveScope; expectedProjectId?: string };

export const queryKeys = {
  projects: ["projects"] as const,
  repos: ["repos"] as const,
  scopes: (threadId: string) => ["scopes", threadId] as const,
  list: (threadId: string, scope: DriveScope) => ["list", threadId, scope] as const,
  files: (threadId: string, scope: DriveScope) => ["file", threadId, scope] as const,
  file: ({ threadId, scope, expectedProjectId }: Target, path: string) =>
    ["file", threadId, scope, expectedProjectId, path] as const,
};

export const projectsQuery = (api: Api) =>
  queryOptions({
    queryKey: queryKeys.projects,
    queryFn: () => withReadTimeout(api.call("listProjects", {})),
    refetchInterval: SAFETY_POLL_MS,
  });

export const reposQuery = (api: Api) =>
  queryOptions({
    queryKey: queryKeys.repos,
    queryFn: () => withReadTimeout(api.call("listBbRepos", {})),
    refetchInterval: SAFETY_POLL_MS,
  });

export const scopesQuery = (api: Api, threadId: string) =>
  queryOptions({
    queryKey: queryKeys.scopes(threadId),
    queryFn: () => withReadTimeout(api.call("resolveScopes", { threadId })),
  });

export const listQuery = (api: Api, target: Target) =>
  queryOptions({
    queryKey: [...queryKeys.list(target.threadId, target.scope), target.expectedProjectId],
    queryFn: () => withReadTimeout(api.call("list", target)),
    refetchInterval: SAFETY_POLL_MS,
    enabled: target.scope === "thread" || !!target.expectedProjectId,
  });

export const fileQuery = (api: Api, target: Target, path: string) =>
  queryOptions({
    queryKey: queryKeys.file(target, path),
    queryFn: () => withReadTimeout(api.call("read", { ...target, path })),
  });

export function useDriveSync() {
  const client = useQueryClient();
  useRealtime(PROJECTS_CHANGED, () => {
    refresh(client, queryKeys.projects);
    refresh(client, ["scopes"]);
  });
  const connection = useRealtimeConnectionState();
  const wasConnected = useRef<boolean | null>(null);
  useEffect(() => {
    if (connection !== "connected") {
      if (wasConnected.current) wasConnected.current = false;
      return;
    }
    if (wasConnected.current === false) refresh(client, []);
    wasConnected.current = true;
  }, [connection, client]);
}
