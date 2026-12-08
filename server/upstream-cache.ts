import { existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'

// coderaft extracts its code-server copy into `${tmpdir}/coderaft/<archive hash>`
// itself and trusts a `.complete` marker instead of checking the files, so a
// tree the system temp cleaner emptied is reused as if it were intact. This
// module reads that layout without calling `loadCode()` (which would extract
// from the plugin process; only the worker should do that).
//
// `code.mjs` exports nothing but `loadCode`, so the hash comes from its text.
// That private detail is why coderaft stays pinned to an exact version in
// package.json: an upgrade has to re-check this pattern by hand.
const CODE_ARCHIVE_HASH = /codeArchiveHash\s*=\s*["']([\w-]+)["']/

/** The hash coderaft keys its cache directory by; null when it cannot be read. */
export function readCodeArchiveHash(source: string): string | null {
  const match = CODE_ARCHIVE_HASH.exec(source)
  return match ? match[1] : null
}

/** Where coderaft's own `loadCode()` extracts and runs its code-server copy. */
export function upstreamCacheDir(tmpDir: string, hash: string): string {
  return join(tmpDir, 'coderaft', hash)
}

/** Package root of a resolved coderaft entry point (`<root>/dist/index.mjs`). */
export function coderaftPackageRoot(entry: string): string | null {
  let dir = dirname(entry)
  for (let depth = 0; depth < 4; depth += 1) {
    try {
      const manifest: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (typeof manifest === 'object' && manifest !== null) {
        if ((manifest as Record<string, unknown>).name === 'coderaft')
          return dir
      }
    }
    catch {
      // No manifest at this level: keep walking up.
    }
    const parent = dirname(dir)
    if (parent === dir)
      break
    dir = parent
  }
  return null
}

export type MarkerReset
  = | { ok: true, removed: boolean }
    | { ok: false, reason: string }

/**
 * Remove coderaft's `.complete` marker so the next worker's `loadCode()`
 * extracts again instead of trusting a tree whose files may be gone. Only that
 * one file is touched: other directories under `${TMPDIR}/coderaft` belong to
 * another coderaft of the same user and keep running from them.
 */
export function resetUpstreamCache(dir: string): MarkerReset {
  const marker = join(dir, '.complete')
  try {
    if (!existsSync(marker))
      return { ok: true, removed: false }
    rmSync(marker)
    return { ok: true, removed: true }
  }
  catch (error) {
    return {
      ok: false,
      reason: error instanceof Error
        ? error.message
        : String(error),
    }
  }
}
