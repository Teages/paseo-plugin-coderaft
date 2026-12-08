import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import {
  coderaftPackageRoot,
  readCodeArchiveHash,
  resetUpstreamCache,
  upstreamCacheDir,
} from '../server/upstream-cache'
import { tempRoot } from './fixtures'

test('the archive hash is read from the shapes code.mjs can take', () => {
  assert.equal(readCodeArchiveHash('const codeArchiveHash = "d93137180c333868";'), 'd93137180c333868')
  assert.equal(readCodeArchiveHash('const codeArchiveHash = \'abc123\';'), 'abc123')
  assert.equal(readCodeArchiveHash('const codeArchiveHash="x_y-z";'), 'x_y-z')
  assert.equal(readCodeArchiveHash('const codeArchiveHash = "";'), null)
  assert.equal(readCodeArchiveHash('const codeArchiveHash = cacheDir;'), null)
  assert.equal(readCodeArchiveHash('export async function loadCode() {}'), null)
})

test('the installed coderaft still carries the hash this plugin reads', () => {
  const root = coderaftPackageRoot(createRequire(import.meta.url).resolve('coderaft'))
  assert.ok(root, 'the coderaft package root should be found above its entry point')
  const hash = readCodeArchiveHash(readFileSync(join(root, 'code.mjs'), 'utf8'))
  // A coderaft upgrade that changes the marker layout has to fail here rather
  // than silently skipping the cache reset.
  assert.match(hash ?? '', /^[\w-]+$/)
  assert.equal(upstreamCacheDir('/tmp/x', hash ?? ''), join('/tmp/x', 'coderaft', hash ?? ''))
})

test('a package that is not coderaft has no resolved cache root', (t) => {
  const { root, cleanup } = tempRoot()
  t.after(cleanup)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'something-else', version: '1.0.0' }))
  writeFileSync(join(root, 'index.mjs'), '')
  assert.equal(coderaftPackageRoot(join(root, 'index.mjs')), null)
})

test('the reset drops only the marker of the directory it was given', (t) => {
  const { root, cleanup } = tempRoot()
  t.after(cleanup)
  const dir = join(root, 'coderaft', 'hash')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.complete'), 'hash')
  writeFileSync(join(dir, 'keep.txt'), 'x')
  // Another coderaft of the same user lives next door and keeps its tree.
  const other = join(root, 'coderaft', 'other-hash')
  mkdirSync(other, { recursive: true })
  writeFileSync(join(other, '.complete'), 'other')
  writeFileSync(join(other, 'keep.txt'), 'y')

  assert.deepEqual(resetUpstreamCache(dir), { ok: true, removed: true })
  assert.equal(existsSync(join(dir, '.complete')), false)
  assert.equal(existsSync(join(dir, 'keep.txt')), true)
  assert.equal(existsSync(join(other, '.complete')), true)

  // Nothing to remove is not a failure.
  assert.deepEqual(resetUpstreamCache(dir), { ok: true, removed: false })
})

test('a marker that cannot be removed is reported, not thrown', (t) => {
  if (process.getuid?.() === undefined)
    return
  const { root, cleanup } = tempRoot()
  t.after(cleanup)
  const dir = join(root, 'hash')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.complete'), 'hash')
  chmodSync(dir, 0o500)
  try {
    const reset = resetUpstreamCache(dir)
    assert.equal(reset.ok, false)
    assert.ok(reset.ok === false && reset.reason.length > 0)
    assert.equal(existsSync(join(dir, '.complete')), true)
  }
  finally {
    chmodSync(dir, 0o700)
  }
})
