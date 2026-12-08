import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSingleFlight } from '../server/single-flight'
import { deferred } from './fixtures'

test('two concurrent repairs of the same worker restart it once', async () => {
  const repairs = createSingleFlight<string, number>()
  const gate = deferred()
  let restarts = 0
  const restart = async (): Promise<number> => {
    restarts += 1
    await gate.promise
    return restarts
  }

  const first = repairs.run('worker', restart)
  const second = repairs.run('worker', restart)
  assert.equal(first, second)
  assert.equal(repairs.pendingAny(), first)
  gate.resolve()
  assert.deepEqual(await Promise.all([first, second]), [1, 1])
  assert.equal(restarts, 1)
  assert.equal(repairs.pendingAny(), undefined)

  // Settled entries are dropped, so the next open probes and repairs again.
  assert.equal(await repairs.run('worker', restart), 2)
  assert.equal(restarts, 2)
})

test('different workers do not share a run', async () => {
  const repairs = createSingleFlight<string, string>()
  const gate = deferred()
  const started: string[] = []
  const run = async (id: string): Promise<string> => {
    started.push(id)
    await gate.promise
    return id
  }

  const a = repairs.run('a', async () => await run('a'))
  const b = repairs.run('b', async () => await run('b'))
  assert.notEqual(a, b)
  gate.resolve()
  assert.deepEqual(await Promise.all([a, b]), ['a', 'b'])
  assert.deepEqual(started, ['a', 'b'])
})

test('a failed run rejects every caller and is retried by the next one', async () => {
  const repairs = createSingleFlight<string, string>()
  let runs = 0
  const failing = async (): Promise<string> => {
    runs += 1
    throw new Error('rebuild failed')
  }

  const first = repairs.run('worker', failing)
  const second = repairs.run('worker', failing)
  await assert.rejects(first, /rebuild failed/)
  await assert.rejects(second, /rebuild failed/)
  assert.equal(runs, 1)
  await assert.rejects(repairs.run('worker', failing), /rebuild failed/)
  assert.equal(runs, 2)
})
