import type { PaseoApi } from '@getpaseo/client'
import type { SpawnedCodeServer } from 'coderaft'
import type { CoderaftOpenTarget, CoderaftStatusEvent } from '../shared/coderaft'
import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { getPort } from 'get-port-please'
import { paseoHome } from './paths'
import { scrub } from './redact'
import { loadState, saveState } from './state'

type CoderaftModule = typeof import('coderaft')

// Plugin server bundles are evaluated inside the daemon's plugin-process
// module, so neither require('coderaft') nor a bare dynamic import can reach
// this plugin's node_modules — both resolve from the daemon's own tree, and
// inlining coderaft into the bundle would break its on-disk runtime (#code
// archive extraction, forked workers, import.meta.url self-location).
// Instead: ask the daemon for this plugin's source directory, resolve
// coderaft's real entry with createRequire (exports map + symlink aware),
// and native-import the absolute file URL, which is base-independent.
const PLUGIN_ID = 'coderaft'

// Loopback only: the server is reachable from the daemon machine itself. The
// Paseo desktop app reaches it through the workspace browser proxy (its host
// routing forwards loopback traffic to the daemon). The token covers the editor
// and its sockets; coderaft answers /healthz, /_static/… and /proxy/<port>/…
// without it.
const HOST = '127.0.0.1'

// Preferred port (configurable via the plugin settings; 6063 matches
// coderaft's own default). Conflicts walk +1..+9, then a random port.
const DEFAULT_PORT = 6063

let configuredPort: number | null = null

/** React to the persisted port setting. */
export function setPreferredPort(port: number): void {
  configuredPort = port
}

// Isolated data directories (default on). Read at spawn time: a running worker
// keeps the directories it started with, like the port.
let isolateDataDirs = true

/** React to the persisted isolation setting; applies on the next start. */
export function setIsolatedDataDirectories(isolate: boolean): void {
  isolateDataDirs = isolate
}

// VS Code experiments (default off). Read at spawn time, like the data dirs.
let experimentsDisabled = true

/** React to the persisted experiments setting; applies on the next start. */
export function setExperimentsDisabled(disabled: boolean): void {
  experimentsDisabled = disabled
}

/**
 * Developer escape hatch: keep the worker's raw stdio on the plugin's own
 * streams instead of piping it through the scrubber below.
 */
function rawWorkerOutput(): boolean {
  return process.env.CODERAFT_RAW_OUTPUT === '1'
}

/**
 * `--disable-experiments` from its setting, so the flag is only ever passed
 * when the owner turned experiments off (the default).
 */
function experimentsOption(): { 'disable-experiments'?: boolean } {
  return experimentsDisabled
    ? { 'disable-experiments': true }
    : {}
}

/**
 * The five coderaft data directories, keyed by their `vscode` spawn option, and
 * the subdirectory each gets under `$PASEO_HOME/coderaft`. `builtin-extensions-dir`
 * is deliberately absent: VS Code falls back to the folder shipped with the
 * runtime, which is what keeps the built-in extensions working.
 */
type DataDirOption
  = | 'server-data-dir'
    | 'user-data-dir'
    | 'extensions-dir'
    | 'extensions-download-dir'
    | 'agent-plugins-dir'

/**
 * Data directories for the worker: all five under `$PASEO_HOME/coderaft` when the
 * setting is on, `{}` for coderaft's own user-level defaults when off.
 */
function dataDirOptions(isolated: boolean): Partial<Record<DataDirOption, string>> {
  if (!isolated)
    return {}
  const root = join(paseoHome(), 'coderaft')
  const dirs: Record<DataDirOption, string> = {
    'server-data-dir': join(root, 'server-data'),
    'user-data-dir': join(root, 'user-data'),
    'extensions-dir': join(root, 'extensions'),
    'extensions-download-dir': join(root, 'extensions-download'),
    'agent-plugins-dir': join(root, 'agent-plugins'),
  }

  // The worker would create them itself; creating them here reports a path
  // that cannot be written at start instead of mid-boot. The root also holds
  // `state.json` (the connection token), so it stays owner-only.
  mkdirSync(root, { recursive: true, mode: 0o700 })
  for (const dir of Object.values(dirs))
    mkdirSync(dir, { recursive: true })
  return dirs
}

// Respawn backoff bounds after a worker crash.
const RESPAWN_MIN_MS = 2000
const RESPAWN_MAX_MS = 30_000

let instance: SpawnedCodeServer | null = null
let starting: Promise<SpawnedCodeServer> | null = null
let emptyDir: string | null = null

// Lifecycle snapshot pushed to `coderaft.status.watch` subscribers.
let state: CoderaftStatusEvent['state'] = 'stopped'
let startedAt: string | null = null
let activeIsolate: boolean | null = null
let lastError: string | null = null
let retryAt: string | null = null

const statusListeners = new Set<(event: CoderaftStatusEvent) => void>()

export function getStatus(): CoderaftStatusEvent {
  return {
    state,
    port: instance?.port ?? null,
    isolate: instance ? activeIsolate : null,
    startedAt,
    lastError,
    retryAt,
  }
}

function notify(): void {
  if (statusListeners.size === 0)
    return
  const snapshot = getStatus()
  for (const listener of statusListeners) {
    try {
      listener(snapshot)
    }
    catch (error) {
      console.error(`[coderaft] status listener failed: ${describe(error)}`)
    }
  }
}

/**
 * Streams the server lifecycle: the current snapshot immediately, then one per
 * change. Returns an idempotent remover.
 */
export function watchStatus(listener: (event: CoderaftStatusEvent) => void): () => void {
  statusListeners.add(listener)
  try {
    listener(getStatus())
  }
  catch (error) {
    console.error(`[coderaft] status listener failed: ${describe(error)}`)
  }
  return () => {
    statusListeners.delete(listener)
  }
}

// VS Code's worker treats every unhandledRejection as fatal — including the
// benign CancellationError races VS Code itself produces during long
// sessions. The worker dies, so we respawn it, reusing the same port and
// connection token: open browser workbenches reconnect transparently and
// previously shared URLs keep working.
let desiredRunning = false
let respawnTimer: NodeJS.Timeout | null = null
let respawnDelayMs = RESPAWN_MIN_MS
let lastPort: number | null = null
let lastToken: string | null = null

let pluginDirPromise: Promise<string> | undefined
let pluginDirectory: string | null = null
let coderaftModule: Promise<CoderaftModule> | undefined

/** Get or lazily start the shared per-host server. */
export function ensureStarted(paseo?: PaseoApi): Promise<SpawnedCodeServer> {
  desiredRunning = true
  if (instance)
    return Promise.resolve(instance)
  if (!starting) {
    state = 'starting'
    retryAt = null
    notify()
    // Held locally so the settle callbacks only clear `starting` while it
    // still points at this attempt: a failure clears it early (below), so a
    // concurrent ensureStarted() can start a new attempt before this chain's
    // `finally` runs. Clearing unconditionally there would drop that new
    // attempt and allow a second worker.
    const attempt: Promise<SpawnedCodeServer> = spawn(paseo)
      .then((handle) => {
        instance = handle
        startedAt = new Date().toISOString()
        state = 'running'
        lastError = null
        retryAt = null
        notify()
        return handle
      })
      .catch((error: unknown) => {
        // A failed start (busy port, missing package, ...) still counts as
        // "wanted running"; retry with backoff instead of staying down.
        lastError = publicMessage(error)
        if (desiredRunning) {
          state = 'backoff'
          // Clear `starting` first: it still holds this attempt until the
          // `finally` below runs, and scheduleRespawn() skips scheduling while
          // an attempt is in flight. Without this, a first start failure (or
          // the first retry after a crash) would leave `backoff` with no timer.
          if (starting === attempt)
            starting = null
          if (!scheduleRespawn()) {
            // A retry is already scheduled (e.g. the crash handler beat us
            // here); just publish the new error.
            notify()
          }
        }
        else {
          state = 'stopped'
          retryAt = null
          notify()
        }
        throw error
      })
      .finally(() => {
        if (starting === attempt)
          starting = null
      })
    starting = attempt
  }
  return starting
}

/** Schedules the next start attempt; false when one is already pending. */
function scheduleRespawn(): boolean {
  if (respawnTimer || starting || instance)
    return false
  const delay = respawnDelayMs
  respawnDelayMs = Math.min(respawnDelayMs * 2, RESPAWN_MAX_MS)
  state = 'backoff'
  retryAt = new Date(Date.now() + delay).toISOString()
  notify()
  respawnTimer = setTimeout(() => {
    respawnTimer = null
    if (!desiredRunning || instance)
      return
    // Reuses an attempt that is already in flight instead of spawning twice.
    ensureStarted().catch(error => console.error(`[coderaft] respawn failed: ${publicMessage(error)}`))
  }, delay)
  respawnTimer.unref?.()
  return true
}

function describe(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error)
}

/** A failure as it may appear in the status snapshot and the logs. */
function publicMessage(error: unknown): string {
  return scrub(describe(error), [lastToken, loadState().token])
}

function resolvePluginDirectory(paseo: PaseoApi): Promise<string> {
  pluginDirPromise ??= (async () => {
    const { config } = await paseo.config.get()
    const source = config.plugins?.[PLUGIN_ID]
    if (source?.source !== 'directory' || !source.path)
      throw new Error(`Plugin ${PLUGIN_ID} is not installed from a directory source`)
    pluginDirectory = source.path
    return source.path
  })()
  return pluginDirPromise
}

function loadCoderaft(paseo?: PaseoApi): Promise<CoderaftModule> {
  coderaftModule ??= (async () => {
    if (!paseo)
      throw new Error('Paseo API is required to locate the coderaft package')
    const pluginDir = await resolvePluginDirectory(paseo)
    const entry = createRequire(join(pluginDir, 'package.json')).resolve('coderaft')
    return await import(pathToFileURL(entry).href) as CoderaftModule
  })()
  return coderaftModule
}

function cacheRefusal(dir: string, problem: string): Error {
  return new Error(
    `Refusing to run coderaft: the code cache ${dir} ${problem}. Start the daemon with a private TMPDIR (for example TMPDIR="$HOME/.paseo/tmp") so coderaft can extract its server there.`,
  )
}

/**
 * coderaft extracts its code-server copy into `${tmpdir}/coderaft/<hash>` and
 * runs it, so a directory another user can write is code execution as the
 * daemon user. Claim the directory, and only trust one we just created or one
 * that was never writable by others: a pre-existing cache we would have to
 * tighten already holds code written before the check, and upstream trusts its
 * own extraction marker instead of re-verifying it.
 */
function verifyWorkerCacheDir(): void {
  const uid = process.getuid?.()
  // The ownership check is POSIX-only; Windows has no uid to compare.
  if (uid === undefined)
    return
  const dir = join(tmpdir(), 'coderaft')
  let created = false
  try {
    mkdirSync(dir, { mode: 0o700 })
    created = true
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
      throw error
  }
  const stats = lstatSync(dir)
  if (!stats.isDirectory())
    throw cacheRefusal(dir, 'is not a directory')
  if (stats.uid !== uid)
    throw cacheRefusal(dir, 'is owned by another user')
  if (created) {
    // mkdir's mode is masked by the umask; nothing is in it yet.
    chmodSync(dir, 0o700)
    return
  }
  if ((stats.mode & 0o022) !== 0)
    throw cacheRefusal(dir, 'was writable by group or others when this plugin first checked it')
}

async function spawn(paseo?: PaseoApi): Promise<SpawnedCodeServer> {
  verifyWorkerCacheDir()
  const { spawnCodeServer } = await loadCoderaft(paseo)
  // The default folder is a throwaway temp directory. Real folders are
  // located per request via the ?folder= query parameter.
  emptyDir = mkdtempSync(join(tmpdir(), 'paseo-coderaft-'))
  // Relatively fixed port: prefer the port this process already uses
  // (respawns keep open workbenches reconnectable), then the configured
  // port, then +1..+9 on conflict, then a random fallback.
  const base = configuredPort ?? DEFAULT_PORT
  // A 9-port walk off a high preferred port would overflow the TCP range.
  const port = await getPort({
    port: lastPort ?? base,
    ports: [
      base,
      ...Array.from({ length: 9 }, (_, i) => base + i + 1),
    ]
      .filter(candidate => candidate <= 65_535),
    host: HOST,
  })
  const isolated = isolateDataDirs
  // Explicit token: coderaft disables auth for localhost binds unless one is
  // provided. Random on first ever start, then persisted (0600) and reused so
  // URLs survive restarts; never logged and never part of the status snapshot.
  const connectionToken = lastToken ?? loadState().token ?? randomBytes(24).toString('base64url')
  const handle = await spawnCodeServer({
    host: HOST,
    port,
    defaultFolder: emptyDir,
    connectionToken,
    // Keep server data, settings, extensions, and their downloads inside Paseo's
    // home by default, so a manual coderaft of the same user cannot mix in.
    vscode: {
      'telemetry-level': 'off',
      // Telemetry and update checks stay off whatever the settings say.
      'disable-telemetry': true,
      'disable-update-check': true,
      ...experimentsOption(),
      ...dataDirOptions(isolated),
    },
    // Preload into the worker before worker.mjs so benign VS Code
    // CancellationError races do not kill it (see worker-preload.mjs).
    spawn: workerSpawnOptions({
      authorized: connectionToken.length > 0,
      rawOutput: rawWorkerOutput(),
    }),
  })
  // An empty token would leave the editor reachable without auth.
  if (!handle.connectionToken) {
    await handle.close().catch(() => undefined)
    throw new Error('coderaft returned an empty connection token')
  }
  if (!rawWorkerOutput())
    pipeWorkerOutput(handle)
  activeIsolate = isolated
  lastPort = handle.port ?? null
  lastToken = handle.connectionToken
  saveState({ token: handle.connectionToken, port: handle.port ?? 0 })
  handle.on('error', (error: Error) => {
    // The worker forwards fatal errors right before exiting. Without this
    // listener the unhandled 'error' event would kill the plugin process.
    console.error(`[coderaft] worker error: ${publicMessage(error)}`)
  })
  handle.on('exit', (code, signal) => {
    // Crash or external kill: forget the handle and heal if we still want
    // the server up. Deliberate stop() clears desiredRunning first.
    console.error(`[coderaft] worker exited code=${code} signal=${signal}`)
    // A stale worker (replaced by a newer start before its exit arrived,
    // e.g. a restart whose old close() only ended at the SIGKILL fallback)
    // must not clear the live instance or schedule a respawn on its behalf.
    if (instance !== handle)
      return
    instance = null
    startedAt = null
    activeIsolate = null
    cleanupEmptyDir()
    if (desiredRunning) {
      lastError = `Worker exited (code=${code} signal=${signal})`
      state = 'backoff'
      // Publish once: the scheduled retry carries the new retryAt, otherwise
      // (a timer is already pending) push the error on its own.
      if (!scheduleRespawn())
        notify()
    }
    else {
      state = 'stopped'
      lastError = null
      retryAt = null
      notify()
    }
  })
  respawnDelayMs = RESPAWN_MIN_MS
  console.warn(`[coderaft] shared server ready on ${HOST}:${handle.port}`)
  return handle
}

/**
 * The worker's spawn options. `CODERAFT_REQUIRE_TOKEN` is always set, so an
 * inherited '1' from the daemon's environment cannot reach a tokenless worker:
 * the preload refuses coderaft's /proxy/<port> route unless the value is '1'
 * (see worker-preload.mjs). `rawOutput` restores the unscrubbed stdio.
 */
function workerSpawnOptions(input: { authorized: boolean, rawOutput: boolean }): {
  execArgv: string[]
  env: Record<string, string>
  stdio: 'inherit' | 'pipe'
} {
  const env = {
    CODERAFT_REQUIRE_TOKEN: input.authorized ? '1' : '0',
  }
  const stdio = input.rawOutput ? 'inherit' as const : 'pipe' as const
  if (!pluginDirectory)
    return { execArgv: [], env, stdio }
  const preload = pathToFileURL(join(pluginDirectory, 'server', 'worker-preload.mjs')).href
  return {
    execArgv: ['--import', preload],
    env,
    stdio,
  }
}

/**
 * The worker's own lines (and every VS Code child that inherits its stdio) go
 * through the same scrub as the status stream: upstream stale-lock messages
 * carry absolute paths. One console line per input line, with a partial
 * trailing line kept until its newline arrives.
 */
function pipeWorkerOutput(handle: SpawnedCodeServer): void {
  // stdout carries the worker's normal chatter; the plugin's own stdout is what
  // the daemon captures, so write it straight through.
  forwardLines(handle.proc.stdout, line => process.stdout.write(`${line}\n`))
  forwardLines(handle.proc.stderr, line => console.error(line))
}

function forwardLines(stream: NodeJS.ReadableStream | null, write: (line: string) => void): void {
  if (!stream)
    return
  stream.setEncoding('utf8')
  let buffered = ''
  // Set while skipping the rest of an over-long line. Its bytes are never
  // emitted: a token cut by the guard would not match the whole-token
  // replacement in scrub, so a fragment could survive redaction.
  let discarding = false
  const flush = (line: string) => {
    if (line.trim())
      write(scrub(line, [lastToken, loadState().token]))
  }
  stream.on('data', (chunk: string) => {
    buffered += chunk
    for (;;) {
      const index = buffered.indexOf('\n')
      if (index === -1)
        break
      const line = buffered.slice(0, index).replace(/\r$/, '')
      buffered = buffered.slice(index + 1)
      if (discarding)
        discarding = false
      else
        flush(line)
    }
    if (discarding) {
      // Still inside the skipped line: keep only its remainder in view.
      buffered = ''
      return
    }
    // A writer that never emits a newline must not grow the buffer forever, and
    // an over-long line is garbage from upstream anyway: drop it whole.
    if (buffered.length > 4096) {
      discarding = true
      buffered = ''
    }
  })
  stream.on('end', () => {
    // A line still being skipped at EOF is dropped with it.
    if (!discarding && buffered.trim())
      flush(buffered)
    buffered = ''
    discarding = false
  })
}

export async function stop(): Promise<boolean> {
  desiredRunning = false
  if (respawnTimer) {
    clearTimeout(respawnTimer)
    respawnTimer = null
  }
  const handle = instance
  const pending = starting
  instance = null
  startedAt = null
  activeIsolate = null
  cleanupEmptyDir()
  // Deliberate stop (settings stop, restart, plugin unload): drop the bound
  // port so the next start tries the configured preferred port first
  // ("Applies on next start"). A crash never comes through here, so an
  // automatic respawn keeps reusing `lastPort` and open workbenches reconnect
  // to the origin they already loaded from. The token is kept either way, so
  // URLs from before the stop still authenticate.
  lastPort = null
  state = 'stopped'
  lastError = null
  retryAt = null
  notify()
  let target = handle
  if (!target && pending)
    target = await pending.catch(() => null)
  if (!target)
    return false
  // Bound the graceful close: plugin shutdown must not hang on a worker
  // that refuses to exit. SIGKILL after 6 s (coderaft already SIGKILLs at
  // 5 s; this covers paths where close() itself never gets there).
  await Promise.race([
    target.close().catch(() => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          target?.proc.kill('SIGKILL')
        }
        catch {}
        resolve()
      }, 6000)
      timer.unref?.()
    }),
  ])
  return true
}

export async function restart(paseo?: PaseoApi): Promise<number> {
  // stop() already dropped `lastPort`, so the configured preferred port is
  // tried first; the connection token survives, so pre-restart URLs still
  // authenticate on the new port.
  await stop()
  const handle = await ensureStarted(paseo)
  if (handle.port === undefined)
    throw new Error('coderaft is not bound to a TCP port')
  return handle.port
}

function cleanupEmptyDir() {
  if (!emptyDir)
    return
  rmSync(emptyDir, { recursive: true, force: true })
  emptyDir = null
}

export function buildOpenUrl(handle: SpawnedCodeServer, folder: string | null): string {
  const url = new URL(`http://${HOST}:${handle.port}/`)
  url.searchParams.set('tkn', handle.connectionToken)
  // Plain absolute path, not a file:// URI: the workbench maps values that
  // start with "/" to vscode-remote://<authority><path> (the server-side
  // folder), while a file:// URI would resolve against the browser's
  // local filesystem and fail with "Workspace does not exist".
  if (folder)
    url.searchParams.set('folder', folder)
  return url.toString()
}

export function validateFolder(folder: string): string {
  const abs = resolve(folder)
  if (!isAbsolute(abs))
    throw new Error('Folder must be an absolute path')
  if (!statSync(abs).isDirectory())
    throw new Error(`Not a directory: ${abs}`)
  return abs
}

/**
 * Resolves the folder a `coderaft.open` target points at. Clients send ids
 * only; the folder comes from the daemon's own workspace snapshot, so a
 * browser request can never ask for an arbitrary path.
 */
export async function resolveTarget(paseo: PaseoApi, target: CoderaftOpenTarget): Promise<string | null> {
  switch (target.kind) {
    case 'blank':
      return null
    case 'workspace':
      return workspaceFolder(paseo, target.workspaceId)
  }
}

async function workspaceFolder(paseo: PaseoApi, workspaceId: string): Promise<string> {
  const workspace = await paseo.workspaces.ref(workspaceId).refresh()
  if (!workspace)
    throw new Error('Workspace not found or archived')
  const directory = workspace.workspaceDirectory
  if (!directory)
    throw new Error('Workspace directory is not available')
  return validateFolder(directory)
}
