import { useEffect, useRef, type ComponentType } from "react";
import { QueryClientProvider, queryOptions, useQueryClient, useMutation } from "@tanstack/react-query";
import { useRpc, useRealtime, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { contract, treeSchema, type FullOverview } from "../shared/contract";
import { initiativeClient, refresh } from "./query";

type Api = ReturnType<typeof useRpc<typeof contract>>;
export const client = () => initiativeClient({ tree: treeSchema });
export const queryKeys = {
  tree: ["tree"] as const,
  panel: (thread: string) => ["panel", thread],
  overview: (id: string) => ["overview", id],
  prs: (id: string) => ["prs", id],
  detail: (id: string, pr: string) => ["pr-detail", id, pr],
  drive: (id: string) => ["drive", id],
  file: (id: string, path: string) => ["file", id, path],
  child: (id: string, thread: string, offset: number) => ["child", id, thread, offset],
  inventory: ["inventory"],
  defaults: ["defaults"],
};
async function deadline<T>(p: Promise<T>) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Error("Read timed out")), 15000);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}
function read<T>(key: readonly unknown[], load: () => Promise<T>) {
  return queryOptions({
    queryKey: key,
    queryFn: () => deadline(load()),
    refetchInterval: () => (document.visibilityState === "visible" ? 60000 : false),
    refetchIntervalInBackground: false,
  });
}
export const queries = {
  tree: (api: Api) => read(queryKeys.tree, () => api.call("tree", null)),
  panel: (api: Api, threadId: string) => read(queryKeys.panel(threadId), () => api.call("panel", { threadId })),
  overview: (api: Api, projectId: string) =>
    read(
      queryKeys.overview(projectId),
      async () => (await api.call("overview", { projectId, detail: "full" })) as FullOverview,
    ),
  prs: (api: Api, projectId: string) => read(queryKeys.prs(projectId), () => api.call("prs", { projectId })),
  detail: (api: Api, projectId: string, pr: string) =>
    read(queryKeys.detail(projectId, pr), () => api.call("prDetail", { projectId, pr })),
  drive: (api: Api, projectId: string) =>
    read(queryKeys.drive(projectId), () => api.call("driveList", { projectId })),
  file: (api: Api, projectId: string, path: string) =>
    read(queryKeys.file(projectId, path), () => api.call("driveFile", { projectId, path })),
  child: (api: Api, projectId: string, threadId: string, offset: number) =>
    read(queryKeys.child(projectId, threadId, offset), () =>
      api.call("childPage", { projectId, threadId, offset }),
    ),
  inventory: (api: Api) => read(queryKeys.inventory, () => api.call("inventory", null)),
  defaults: (api: Api) => read(queryKeys.defaults, () => api.call("defaults", null)),
};
export const useApi = () => useRpc<typeof contract>();
function sync(c: ReturnType<typeof client>, keys: string[]) {
  for (const key of keys) refresh(c, [key]);
}
export function QuerySync() {
  useSync();
  return null;
}
export function useSync() {
  const c = client(),
    connection = useRealtimeConnectionState(),
    connectedBefore = useRef(false);
  useEffect(() => {
    if (connection === "connected") {
      if (connectedBefore.current) refresh(c, []);
      connectedBefore.current = true;
    }
  }, [connection, c]);
  useRealtime("initiatives-changed", (payload) => {
    sync(c, ["overview", "child", "inventory"]);
    if ((payload as { structural?: boolean })?.structural !== false) sync(c, ["panel", "tree"]);
  });
  useRealtime("prs-changed", () => sync(c, ["prs", "pr-detail"]));
  useRealtime("drive-changed", () => sync(c, ["drive", "file"]));
}
export function withQueries<P extends object>(Component: ComponentType<P>) {
  return (props: P) => (
    <QueryClientProvider client={client()}>
      <QuerySync />
      <Component {...props} />
    </QueryClientProvider>
  );
}
export function useCommand(projectId?: string) {
  const api = useApi(),
    c = useQueryClient();
  return useMutation({
    mutationFn: (command: Record<string, unknown>) =>
      api.call("command", {
        ...(projectId !== undefined ? { projectId } : {}),
        command: JSON.parse(JSON.stringify(command)),
      }),
    onSuccess: () => {
      refresh(c, queryKeys.overview(projectId ?? ""));
      refresh(c, queryKeys.tree);
    },
  });
}
