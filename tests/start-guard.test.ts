import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createStartGuard, StartCancelledError } from '../server/start-guard'

test('invalidate cancels the attempts that were already in flight', () => {
  const guard = createStartGuard()
  const batch = guard.batch
  guard.assertCurrent(batch)

  guard.invalidate()

  assert.equal(guard.isCurrent(batch), false)
  assert.throws(() => guard.assertCurrent(batch), StartCancelledError)
  // Attempts started after the stop are current again.
  guard.assertCurrent(guard.batch)
  assert.equal(guard.isCurrent(guard.batch), true)
})

test('a start that finishes after stop() does not relaunch the service', async () => {
  const guard = createStartGuard()
  let workers = 0
  const start = async (): Promise<string> => {
    const batch = guard.batch
    // Cache publish, port probe, worker boot.
    await new Promise(resolve => setTimeout(resolve, 20))
    // The gate every await in the start path repeats.
    guard.assertCurrent(batch)
    workers += 1
    return 'worker'
  }

  const attempt = start().then(
    () => 'relaunched',
    (error: unknown) => error,
  )
  // stop() lands while the cache is being published.
  guard.invalidate()

  const outcome = await attempt
  assert.ok(outcome instanceof StartCancelledError)
  assert.equal(workers, 0)
})
