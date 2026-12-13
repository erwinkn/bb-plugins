/**
 * A read that has not answered by then counts as missed, so an RPC that never
 * settles cannot hold every later refresh until a reload; the next read
 * starts at once and a late answer is ignored.
 */
export const READ_TIMEOUT_MS = 30_000;

export class ReadTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadTimeoutError";
  }
}

export function withReadTimeout<T>(
  read: Promise<T>,
  ms = READ_TIMEOUT_MS,
  message = "The read took too long.",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadTimeoutError(message)), ms);
  });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}
