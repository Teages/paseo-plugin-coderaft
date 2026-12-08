export interface SingleFlight<K, T> {
  /**
   * Join the run already in flight for `key`, or start one. The entry is
   * dropped as soon as the run settles, so the next caller runs again.
   */
  run: (key: K, task: () => Promise<T>) => Promise<T>
  /**
   * The run in flight, whichever key started it. For callers that serialise a
   * single resource (one worker being repaired) and cannot name the key again.
   */
  pendingAny: () => Promise<T> | undefined
}

/**
 * Shares one in-flight run per key: concurrent callers join the run the first
 * caller started instead of starting their own. Two places need this: publishing
 * the code cache (one extraction per cache directory) and repairing the worker
 * (one restart per broken worker, however many opens arrive together).
 */
export function createSingleFlight<K, T>(): SingleFlight<K, T> {
  const inFlight = new Map<K, Promise<T>>()
  return {
    run(key, task) {
      const existing = inFlight.get(key)
      if (existing)
        return existing
      const attempt: Promise<T> = Promise.resolve()
        .then(task)
        .finally(() => {
          if (inFlight.get(key) === attempt)
            inFlight.delete(key)
        })
      inFlight.set(key, attempt)
      return attempt
    },
    pendingAny() {
      const [attempt] = inFlight.values()
      return attempt
    },
  }
}
