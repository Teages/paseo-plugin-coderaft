import type { Stats } from 'node:fs'
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'
import { paseoHome } from './paths'
import { scrub } from './redact'

// Persisted runtime state (0600) under Paseo's home, next to the isolated data
// directories: it holds the connection token, so it must not live in a shared
// temp directory. Moving it here from `${tmpdir}` invalidated the URLs persisted
// by older versions once; a fresh token is issued on the next start.
const STATE_PATH = join(paseoHome(), 'coderaft', 'state.json')

/** A token this plugin issued: base64url, at least 32 characters. */
const TOKEN = /^[\w-]{32,}$/

export interface CoderaftState {
  /** Connection token of the shared server. */
  token?: string
  /** Last port the shared server actually bound. */
  port?: number
}

let cache: CoderaftState | null = null

/**
 * Stats for the state file when it is a regular file this process owns; null
 * when it is missing, a symlink or other special file, or owned by another
 * user. The file carries the connection token, so none of those are worth
 * trusting.
 */
function ownedStateFile(): Stats | null {
  try {
    const stats = lstatSync(STATE_PATH)
    if (!stats.isFile())
      return null
    const uid = process.getuid?.()
    if (uid !== undefined && stats.uid !== uid)
      return null
    return stats
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return null
    throw error
  }
}

export function loadState(): CoderaftState {
  if (cache)
    return cache
  const parsed: CoderaftState = {}
  try {
    // Validate before reading: a symlinked or foreign-owned file is ignored and
    // the caller mints a fresh token instead.
    if (!ownedStateFile()) {
      cache = parsed
      return cache
    }
    const raw: unknown = JSON.parse(readFileSync(STATE_PATH, 'utf8'))
    // Only these two keys are ours to keep; older files may also carry keys
    // from removed features (e.g. `tunnelAutoName`), which the next save
    // drops. A token that is not ours (empty, truncated, hand-edited) is
    // ignored so the spawn mints a fresh one instead of reusing garbage.
    if (typeof raw === 'object' && raw !== null) {
      const record = raw as Record<string, unknown>
      if (typeof record.token === 'string' && TOKEN.test(record.token))
        parsed.token = record.token
      if (typeof record.port === 'number')
        parsed.port = record.port
    }
  }
  catch {
    // Missing or corrupt state file: start fresh.
  }
  cache = parsed
  return cache
}

/**
 * The state file holds the connection token. It may predate this version (the
 * first versions kept it in a shared temp directory), so a mode that lets
 * others read it is tightened before the next write — but only when the file is
 * ours to change.
 */
function secureExistingStateFile(): void {
  const stats = ownedStateFile()
  if (!stats)
    return
  if ((stats.mode & 0o077) !== 0)
    chmodSync(STATE_PATH, 0o600)
}

export function saveState(patch: Partial<CoderaftState>): void {
  cache = {
    ...loadState(),
    ...patch,
  }
  const dir = dirname(STATE_PATH)
  const temp = join(dir, `${basename(STATE_PATH)}.${process.pid}.${Date.now().toString(36)}.tmp`)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    secureExistingStateFile()
    // Write beside the target and rename over it: an interrupted write leaves
    // the previous file intact instead of a half-written token.
    writeFileSync(temp, `${JSON.stringify(cache)}\n`, { mode: 0o600 })
    renameSync(temp, STATE_PATH)
  }
  catch (error) {
    rmSync(temp, { force: true })
    const message = error instanceof Error
      ? error.message
      : String(error)
    console.error(`[coderaft] could not persist state: ${scrub(message, [cache?.token])}`)
  }
}
