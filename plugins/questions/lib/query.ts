import {
  QueryClient,
  hashKey,
  hydrate,
  type DehydratedState,
  type QueryKey,
} from "@tanstack/react-query";
import { createSyncStoragePersister } from "@tanstack/query-sync-storage-persister";
import { persistQueryClientSubscribe } from "@tanstack/react-query-persist-client";

export const CACHE_VERSION = "1";
export const STORAGE_KEY = "bb-plugin-questions:query-cache";
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const SIGNAL_DEBOUNCE_MS = 150;

export type PersistedSchemas = Record<
  string,
  { safeParse(value: unknown): { success: boolean } }
>;

export function createQueryClient(persisted: PersistedSchemas): {
  queryClient: QueryClient;
  dispose: () => void;
} {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        gcTime: 24 * 60 * 60_000,
        retry: 1,
        retryDelay: 0,
        networkMode: "always",
      },
      mutations: { networkMode: "always" },
    },
  });
  let live = true;
  let unsubscribe = () => {};
  const persistedRoot = (key: QueryKey) =>
    typeof key[0] === "string" && Object.hasOwn(persisted, key[0]);

  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const storage = {
        getItem: (key: string) => window.localStorage.getItem(key),
        setItem: (key: string, value: string) => {
          if (live) window.localStorage.setItem(key, value);
        },
        removeItem: (key: string) => window.localStorage.removeItem(key),
      };
      const persister = createSyncStoragePersister({ storage, key: STORAGE_KEY });
      const saved = persister.restoreClient() as
        | { buster: string; timestamp: number; clientState: DehydratedState }
        | undefined;
      if (saved?.buster === CACHE_VERSION && Date.now() - saved.timestamp < MAX_AGE_MS) {
        hydrate(queryClient, {
          mutations: [],
          queries: saved.clientState.queries
            .filter(
              (query) =>
                persistedRoot(query.queryKey) &&
                query.state.data !== undefined &&
                persisted[query.queryKey[0] as string]!.safeParse(query.state.data).success,
            )
            .map((query) => ({
              ...query,
              state: { ...query.state, status: "success" as const, error: null, fetchStatus: "idle" as const },
            })),
        });
      }
      void queryClient.invalidateQueries({ refetchType: "none" });
      unsubscribe = persistQueryClientSubscribe({
        queryClient,
        persister,
        buster: CACHE_VERSION,
        dehydrateOptions: {
          shouldDehydrateQuery: (query) =>
            query.state.data !== undefined && persistedRoot(query.queryKey),
          shouldDehydrateMutation: () => false,
        },
      });
    }
  } catch {
    // Unreadable or memory-only storage: start empty.
  }

  return {
    queryClient,
    dispose: () => {
      live = false;
      unsubscribe();
    },
  };
}

let current: ReturnType<typeof createQueryClient> | null = null;

export function getQuestionsQueryClient(persisted: PersistedSchemas): QueryClient {
  current ??= createQueryClient(persisted);
  return current.queryClient;
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Tests only: drop the singleton client and clear pending refresh timers. */
export function resetQuestionsQueryClient(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  current?.dispose();
  current?.queryClient.clear();
  current = null;
}

/**
 * Coalesced refresh for a query key: lets an in-flight read finish before
 * scheduling one more read so a stream of realtime signals never starves it.
 */
export function refresh(queryClient: QueryClient, queryKey: QueryKey): void {
  const hash = hashKey(queryKey);
  clearTimeout(timers.get(hash));
  timers.set(
    hash,
    setTimeout(() => {
      timers.delete(hash);
      const options = { cancelRefetch: false };
      for (const query of queryClient.getQueryCache().findAll({ queryKey })) {
        const inFlight = query.promise;
        if (inFlight && query.state.fetchStatus === "fetching") {
          void inFlight
            .catch(() => {})
            .then(() =>
              queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true }, options),
            );
        }
      }
      void queryClient.invalidateQueries({ queryKey }, options);
    }, SIGNAL_DEBOUNCE_MS),
  );
}
