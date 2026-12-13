import { QueryClient, hashKey, type QueryKey } from "@tanstack/react-query";

/**
 * The Drive tab's one QueryClient: every open Drive tab shares its cache, so two tabs on the
 * same thread read once. No persistence: a drive's list is cheap to read and a stale one on a
 * cold open would show files an agent has since moved.
 */

/** Change signals for one key within this window refetch it once. */
export const SIGNAL_DEBOUNCE_MS = 200;
/** A read that has not answered by then counts as missed, so one stuck RPC can't hold every later refresh. */
export const READ_TIMEOUT_MS = 30_000;
/** The slow safety net under realtime signals; visible tabs only. */
export const SAFETY_POLL_MS = 60_000;

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // Realtime signals mark data stale; this only spares a remount a read of fresh data.
        staleTime: 30_000,
        gcTime: 10 * 60_000,
        // One quiet retry, at once: a single miss is usually a tab or device that slept.
        retry: 1,
        retryDelay: 0,
        // Plugin RPCs reach the local BB server; the browser's online flag says nothing about it.
        networkMode: "always",
      },
      mutations: { networkMode: "always" },
    },
  });
}

let current: QueryClient | null = null;
export const driveQueryClient = () => (current ??= createQueryClient());

/** Tests only: drop the client as a reload would. */
export function resetQueryClient() {
  current?.clear();
  current = null;
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * A change signal for the queries under `queryKey`: marks them stale and refetches the ones on
 * screen. Signals within SIGNAL_DEBOUNCE_MS coalesce. A read already in flight may predate the
 * change, so it finishes and one more read follows it; cancelling it instead would restart the
 * read on every signal, and a steady stream of signals would starve it.
 */
export function refresh(client: QueryClient, queryKey: QueryKey) {
  const hash = hashKey(queryKey);
  clearTimeout(timers.get(hash));
  timers.set(
    hash,
    setTimeout(() => {
      timers.delete(hash);
      const options = { cancelRefetch: false };
      for (const query of client.getQueryCache().findAll({ queryKey })) {
        const inFlight = query.promise;
        if (inFlight && query.state.fetchStatus === "fetching")
          void inFlight
            .catch(() => {})
            .then(() => client.invalidateQueries({ queryKey: query.queryKey, exact: true }, options));
      }
      void client.invalidateQueries({ queryKey }, options);
    }, SIGNAL_DEBOUNCE_MS),
  );
}

export class ReadTimeoutError extends Error {
  constructor() {
    super("The drive didn't answer in time. Retrying.");
    this.name = "ReadTimeoutError";
  }
}

export function withReadTimeout<T>(read: Promise<T>, ms = READ_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadTimeoutError()), ms);
  });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}
