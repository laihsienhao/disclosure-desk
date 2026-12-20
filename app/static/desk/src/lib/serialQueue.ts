/**
 * One queue for every resolver call the Desk makes. Calls run strictly one after another, never in
 * parallel: several resolvers read-modify-write the same KVS records (case, items, run state), and
 * two in flight at once could lose an update. A failed call rejects only its own caller.
 */
export interface SerialQueue {
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Calls queued or running. */
  pending(): number;
}

export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve();
  let count = 0;
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      count++;
      const result = tail.then(async () => {
        try { return await fn(); } finally { count--; }
      });
      // The chain continues whether this call succeeds or fails.
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
    pending: () => count,
  };
}
