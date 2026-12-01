// A token refresh or handshake serves every caller. Each waiter can leave
// independently, and the shared network request has its own deadline.
export const SHARED_TIMEOUT_MS = 120_000;

export function waitForShared<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
