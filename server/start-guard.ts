/**
 * The pending start was abandoned: stop(), restart() or plugin unload ran while
 * the worker was still being prepared. Not a failure to report or retry.
 */
export class StartCancelledError extends Error {
  constructor() {
    super('coderaft start was cancelled')
    this.name = 'StartCancelledError'
  }
}

export interface StartGuard {
  /** Value a start attempt captures when it begins. */
  readonly batch: number
  /** Invalidate every attempt that is already in flight. */
  invalidate: () => void
  /** True while `batch` is still the current one. */
  isCurrent: (batch: number) => boolean
  /** Throws StartCancelledError unless `batch` is still current. */
  assertCurrent: (batch: number) => void
}

/**
 * Generation counter for start attempts. Preparing a worker is slow (publishing
 * the code cache, probing a port, waiting for the child), so stop(), restart()
 * and unload can land in the middle of one. Every await in the start path
 * re-checks the guard, so a cancelled attempt closes what it created instead of
 * leaving a worker behind and reviving a service nobody asked for.
 */
export function createStartGuard(): StartGuard {
  let batch = 0
  return {
    get batch() {
      return batch
    },
    invalidate() {
      batch += 1
    },
    isCurrent(value: number) {
      return value === batch
    },
    assertCurrent(value: number) {
      if (value !== batch)
        throw new StartCancelledError()
    },
  }
}
