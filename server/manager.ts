import type { PluginHandlerContext } from '@getpaseo/plugin/server'
import type { SpawnedCodeServer } from 'coderaft'
import type { CoderaftOpenTarget, CoderaftStatusEvent } from '../shared/coderaft'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { getPort } from 'get-port-please'
import { paseoHome } from './paths'
import { describeProbe, probeWorker } from './probe'
import { scrub } from './redact'
import { createSingleFlight } from './single-flight'
import { createStartGuard, StartCancelledError } from './start-guard'
import { loadState, saveState } from './state'
import { coderaftPackageRoot, readCodeArchiveHash, resetUpstreamCache, upstreamCacheDir } from './upstream-cache'

// Derived from the plugin SDK rather than imported from @getpaseo/client: the
// client is a devDependency transitive, so a managed install (npm or Git, with
// no devDependencies) could not resolve the erased import.
type PaseoApi = PluginHandlerContext['paseo']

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
// Invalidates the start attempts that stop(), restart() and unload interrupted.
const startGuard = createStartGuard()
// One repair per worker: a burst of opens shares the probe and the restart it
// decides on, so a broken tree is rebuilt once instead of once per open.
const repairs = createSingleFlight<SpawnedCodeServer, SpawnedCodeServer>()
let respawnTimer: NodeJS.Timeout | null = null
let respawnDelayMs = RESPAWN_MIN_MS
let lastPort: number | null = null
let lastToken: string | null = null

let pluginDirPromise: Promise<string> | undefined
let pluginDirectory: string | null = null
let coderaftModule: Promise<CoderaftModule> | undefined
let coderaftEntry: Promise<string> | undefined
let upstreamCache: Promise<string | null> | undefined

/** Get or lazily start the shared per-host server. */
export function ensureStarted(paseo?: PaseoApi): Promise<SpawnedCodeServer> {
  desiredRunning = true
  // A worker that is already up is probed before it is handed out: it keeps its
  // port and its memory while the files it reads per request can be reclaimed
  // from disk underneath it.
  if (instance)
    return recoverIfUnhealthy(paseo, instance)
  // A repair owns the next worker; starting one here would leave two.
  const repairing = repairs.pendingAny()
  if (repairing)
    return repairing
  if (!starting) {
    state = 'starting'
    retryAt = null
    notify()
    const batch = startGuard.batch
    // Held locally so the settle callbacks only clear `starting` while it
    // still points at this attempt: a failure clears it early (below), so a
    // concurrent ensureStarted() can start a new attempt before this chain's
    // `finally` runs. Clearing unconditionally there would drop that new
    // attempt and allow a second worker.
    const attempt: Promise<SpawnedCodeServer> = spawn(paseo, batch)
      .catch((error: unknown) => {
        // stop() or unload ran during the start: not a failure to report, and
        // the state they set must stand.
        if (error instanceof StartCancelledError)
          throw error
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

/**
 * Absolute path of coderaft's real entry point. The module import and the
 * runtime cache share it: the cache needs the package root for the version, the
 * archive and the extractor.
 */
function resolveCoderaftEntry(paseo?: PaseoApi): Promise<string> {
  coderaftEntry ??= (async () => {
    if (!paseo)
      throw new Error('Paseo API is required to locate the coderaft package')
    const pluginDir = await resolvePluginDirectory(paseo)
    return createRequire(join(pluginDir, 'package.json')).resolve('coderaft')
  })()
  return coderaftEntry
}

function loadCoderaft(paseo?: PaseoApi): Promise<CoderaftModule> {
  coderaftModule ??= (async () => {
    const entry = await resolveCoderaftEntry(paseo)
    return await import(pathToFileURL(entry).href) as CoderaftModule
  })()
  return coderaftModule
}

/**
 * coderaft's own cache directory, the one its `loadCode()` extracts into and
 * runs from. Recovery drops the marker there; nothing else about the directory
 * is read or written. `null` when the layout cannot be resolved (a coderaft
 * upgrade changed `code.mjs`), so recovery restarts without touching it.
 */
function resolveUpstreamCache(paseo?: PaseoApi): Promise<string | null> {
  if (upstreamCache)
    return upstreamCache
  const attempt = lookupUpstreamCache(paseo)
  upstreamCache = attempt
  return attempt
}

async function lookupUpstreamCache(paseo?: PaseoApi): Promise<string | null> {
  try {
    const entry = await resolveCoderaftEntry(paseo)
    const root = coderaftPackageRoot(entry)
    if (!root)
      return null
    const hash = readCodeArchiveHash(readFileSync(join(root, 'code.mjs'), 'utf8'))
    if (!hash)
      return null
    return upstreamCacheDir(tmpdir(), hash)
  }
  catch (error) {
    // Not memoized: a transient failure (the daemon API, a half-written plugin
    // directory) should not disable the reset for the rest of the process.
    upstreamCache = undefined
    console.error(`[coderaft] could not locate coderaft's cache directory: ${publicMessage(error)}`)
    return null
  }
}

async function spawn(paseo: PaseoApi | undefined, batch: number): Promise<SpawnedCodeServer> {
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
  // Final gate, with no await between it and `instance` below: a stop() or
  // restart() that ran while the tree was published, the port was probed or the
  // child was booting must not leave a second worker behind.
  if (!startGuard.isCurrent(batch) || !desiredRunning) {
    await closeWorker(handle)
    throw new StartCancelledError()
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
  // Set before anything can observe the exit: the handler above must see this
  // worker as the live one.
  instance = handle
  markRunning()
  console.warn(`[coderaft] shared server ready on ${HOST}:${handle.port}`)
  return handle
}

/** Publishes a ready worker: the status stream sees `running` from here. */
function markRunning(): void {
  startedAt = new Date().toISOString()
  state = 'running'
  lastError = null
  retryAt = null
  notify()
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
  const env: Record<string, string> = {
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
  // Everything already in flight (a port probe, a spawning worker, a recovery)
  // is stale from here on and must not bring the service back.
  startGuard.invalidate()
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
  await closeWorker(target)
  return true
}

/**
 * Bound the graceful close: plugin shutdown and a cache repair must not hang on
 * a worker that refuses to exit. SIGKILL after 6 s (coderaft already SIGKILLs at
 * 5 s; this covers paths where close() itself never gets there).
 */
async function closeWorker(handle: SpawnedCodeServer): Promise<void> {
  await Promise.race([
    handle.close().catch(() => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          handle.proc.kill('SIGKILL')
        }
        catch {}
        resolve()
      }, 6000)
      timer.unref?.()
    }),
  ])
}

/**
 * Probes the running worker and restarts it when it lost its code on disk. The
 * probe is what catches the macOS temp reclaimer: the worker keeps its port and
 * its memory, but the workbench HTML it reads per request is deleted, so `GET /`
 * answers 404 while `/healthz` still says 200.
 */
function recoverIfUnhealthy(paseo: PaseoApi | undefined, handle: SpawnedCodeServer): Promise<SpawnedCodeServer> {
  return repairs.run(handle, async () => await repair(paseo, handle))
}

async function repair(paseo: PaseoApi | undefined, handle: SpawnedCodeServer): Promise<SpawnedCodeServer> {
  const batch = startGuard.batch
  const probe = await probeWorker({ port: handle.port, token: handle.connectionToken })
  if (probe.kind === 'ok')
    return handle
  // Only a missing tree is repaired. A rejected token, an unanswered request or
  // a connection error is either a busy worker or a wrong token, and restarting
  // would come up in the same state: report those instead of churning.
  if (probe.kind !== 'notFound')
    throw new Error(`coderaft ${describeProbe(probe)}`)
  console.warn(`[coderaft] worker ${describeProbe(probe)}; restarting it`)
  return await rebuild(paseo, handle, batch)
}

/**
 * Replace a worker that lost its files: close it, forget coderaft's extraction
 * marker so the next worker extracts again, start it, and probe once more. The
 * port and the token are reused, so open workbenches reconnect to the origin they
 * already loaded from; `restart()` is not involved because it drops the port to
 * apply the settings preference.
 */
async function rebuild(
  paseo: PaseoApi | undefined,
  handle: SpawnedCodeServer,
  batch: number,
): Promise<SpawnedCodeServer> {
  if (instance === handle)
    instance = null
  startedAt = null
  activeIsolate = null
  cleanupEmptyDir()
  // 'starting', not 'stopped': the open request that got here is still in
  // flight, and a stopped state would flicker through the watch stream.
  state = 'starting'
  retryAt = null
  notify()
  // The old worker reads its tree on every request, so it goes first.
  await closeWorker(handle)
  startGuard.assertCurrent(batch)
  // Without its marker, the new worker's loadCode() extracts over the directory
  // instead of reusing a tree that just served 404.
  const dir = await resolveUpstreamCache(paseo)
  if (dir) {
    const reset = resetUpstreamCache(dir)
    if (reset.ok) {
      if (reset.removed)
        console.warn(`[coderaft] dropped the extraction marker in ${dir}`)
    }
    else {
      console.error(`[coderaft] could not reset the code cache in ${dir}: ${reset.reason}`)
    }
  }
  else {
    console.error(`[coderaft] could not locate coderaft's code cache; restarting without a fresh extraction`)
  }
  let fresh: SpawnedCodeServer
  try {
    fresh = await spawn(paseo, batch)
  }
  catch (error) {
    if (error instanceof StartCancelledError)
      throw error
    lastError = publicMessage(error)
    if (desiredRunning) {
      state = 'backoff'
      if (!scheduleRespawn())
        notify()
    }
    else {
      state = 'stopped'
      retryAt = null
      notify()
    }
    throw error
  }
  const probe = await probeWorker({ port: fresh.port, token: fresh.connectionToken })
  if (probe.kind !== 'ok')
    throw new Error(`coderaft ${describeProbe(probe)} after restarting it`)
  return fresh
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
