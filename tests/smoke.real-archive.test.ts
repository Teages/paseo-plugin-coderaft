import type { SpawnedCodeServer } from 'coderaft'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { get } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { probeWorker } from '../server/probe'
import {
  coderaftPackageRoot,
  readCodeArchiveHash,
  resetUpstreamCache,
  upstreamCacheDir,
} from '../server/upstream-cache'

// Extracts the real archive twice (~200 MB each, about a second) in a private
// TMPDIR. Opt in with CODERAFT_SMOKE=1; the default run stays fast.
const enabled = process.env.CODERAFT_SMOKE === '1'

const WORKBENCH = 'node_modules/code-server/lib/vscode/out/vs/code/browser/workbench/workbench.html'

test('a worker on the upstream cache dir loses / when its files are reclaimed, and a reset brings it back', {
  skip: !enabled && 'set CODERAFT_SMOKE=1 to spawn real coderaft workers',
}, async (t) => {
  const entry = createRequire(import.meta.url).resolve('coderaft')
  const packageRoot = coderaftPackageRoot(entry)
  assert.ok(packageRoot)
  const hash = readCodeArchiveHash(readFileSync(join(packageRoot, 'code.mjs'), 'utf8'))
  assert.ok(hash, 'code.mjs should still carry its archive hash')

  // A private TMPDIR: the worker's own loadCode() extracts there, and the real
  // ${TMPDIR}/coderaft is never touched.
  const root = mkdtempSync(join(tmpdir(), 'coderaft-smoke-'))
  const previousTmp = process.env.TMPDIR
  const privateTmp = join(root, 'tmp')
  mkdirSync(privateTmp, { recursive: true })
  const workers: SpawnedCodeServer[] = []
  t.after(async () => {
    // Workers run from this tree, so they go first. Signal them directly:
    // coderaft's own close waits on unref'd timers, which do not keep a test
    // process (or its promise) alive.
    for (const worker of workers) {
      if (worker.proc.exitCode === null && worker.proc.signalCode === null)
        worker.proc.kill('SIGKILL')
    }
    await Promise.race([
      Promise.all(workers.map(async worker => await worker.close().catch(() => undefined))),
      new Promise<void>(resolve => setTimeout(resolve, 5000)),
    ])
    if (previousTmp === undefined)
      delete process.env.TMPDIR
    else
      process.env.TMPDIR = previousTmp
    rmSync(root, { recursive: true, force: true })
  })
  process.env.TMPDIR = privateTmp

  const cacheDir = upstreamCacheDir(tmpdir(), hash)
  assert.equal(cacheDir.startsWith(privateTmp), true)
  const folder = join(root, 'work')
  const dirs = {
    userData: join(root, 'user-data'),
    serverData: join(root, 'server-data'),
    extensions: join(root, 'extensions'),
  }
  mkdirSync(folder, { recursive: true })

  const { spawnCodeServer } = await import(pathToFileURL(entry).href) as typeof import('coderaft')
  const startWorker = async (): Promise<SpawnedCodeServer> => {
    const worker = await spawnCodeServer({
      host: '127.0.0.1',
      port: 0,
      defaultFolder: folder,
      connectionToken: 'smoke-token',
      vscode: {
        'telemetry-level': 'off',
        'disable-telemetry': true,
        'disable-update-check': true,
        'user-data-dir': dirs.userData,
        'server-data-dir': dirs.serverData,
        'extensions-dir': dirs.extensions,
      },
      spawn: { stdio: 'ignore' },
    })
    workers.push(worker)
    return worker
  }

  // The worker extracts coderaft's archive into the upstream cache itself.
  const first = await startWorker()
  assert.ok(existsSync(join(cacheDir, '.complete')), 'the worker should mark its extraction')
  assert.ok(existsSync(join(cacheDir, WORKBENCH)), 'the worker should extract the workbench')
  assert.deepEqual(await probeWorker({ port: first.port, token: first.connectionToken }), { kind: 'ok' })

  // The failure this probing exists for: the page is read from disk per request,
  // so reclaiming it turns every open into a 404 while /healthz stays 200.
  unlinkSync(join(cacheDir, WORKBENCH))
  assert.deepEqual(await probeWorker({ port: first.port, token: first.connectionToken }), { kind: 'notFound' })
  const health = await new Promise<number>((resolve, reject) => {
    get({ host: '127.0.0.1', port: first.port, path: '/healthz' }, (response) => {
      response.resume()
      resolve(response.statusCode ?? 0)
    }).on('error', reject)
  })
  assert.equal(health, 200)

  // The recovery sequence minus the manager: close, drop the marker, start
  // again. loadCode() extracts over the directory instead of trusting it.
  await first.close()
  assert.deepEqual(resetUpstreamCache(cacheDir), { ok: true, removed: true })
  const second = await startWorker()
  assert.ok(existsSync(join(cacheDir, WORKBENCH)), 'the restarted worker should extract again')
  assert.deepEqual(await probeWorker({ port: second.port, token: second.connectionToken }), { kind: 'ok' })
  t.diagnostic(`worker cache ${cacheDir}: 404 after reclaim, healthy again after dropping .complete`)
})
