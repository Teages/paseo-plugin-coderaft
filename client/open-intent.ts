import { useEffect, useSyncExternalStore } from 'react'
import { coderaftOpenRpc } from '../shared/coderaft'

/**
 * Module state shared by this plugin's client bundle on one host: the entries
 * (header button, ⌘K items) leave an open intent here, the launcher panel
 * consumes it and runs the open. Nothing is persisted, so a reload never opens
 * anything on its own.
 */

/** The launcher a press asked for; only that one may claim its intent. */
export type LauncherLocation = 'workspace' | 'explorer'

/** Every entry point opens the workspace directory; the daemon resolves it. */
export interface OpenTarget {
  kind: 'workspace'
  workspaceId: string
}

/** Prewarm result. The settled promise never rejects: a failure is a result. */
export type OpenResult
  = | { ok: true, url: string, folder: string | null }
    | { ok: false, message: string }

/**
 * What the runner is doing for one key. `ready` means the URL was resolved but
 * nothing was opened automatically: past the deadline, or no in-app browser.
 */
export type OpenRun
  = | { status: 'resolving', since: number }
    /**
     * `owner` is the launcher tab that performed the open (its `PluginTab.id`),
     * or null when the caller could not name one. Only that tab closes itself;
     * `take` is destructive, so exactly one tab can claim an intent.
     */
    | { status: 'opened', url: string, folder: string | null, at: number, owner: string | null }
    | { status: 'ready', url: string, folder: string | null }
    | { status: 'error', message: string, workspaceGone: boolean }

/** The client-level RPC caller the entries receive (`client.rpc`, `ctx.rpc`). */
export interface OpenRpc {
  (contract: typeof coderaftOpenRpc, input: { target: OpenTarget }): Promise<{ url: string, folder: string | null }>
}

/** The only fragment of `PluginHostProps['navigation']` the runner uses. */
export interface OpenNavigation {
  readonly openBrowser?: (input: { readonly url: string, readonly workspaceId: string }) => void
}

/** How one press may open. */
export interface PressOpenOptions {
  /** The launcher tab doing the open; null when the host reports no tab id. */
  readonly owner?: string | null
  /** Where that launcher sits, recorded on the intent it creates. */
  readonly launcherLocation?: LauncherLocation | null
  /**
   * Only the caller can tell whether a stored URL still points at a live
   * server; without it a cached URL is never reused (see `pressOpen`).
   */
  readonly reuse?: (url: string) => boolean
}

interface RunOptions extends PressOpenOptions {
  /** True when the panel's own button started this run: the user is watching it. */
  readonly pressed: boolean
}

/** An intent must be claimed by a panel within this window, or it is dropped. */
export const INTENT_TTL_MS = 15_000
/** Past this, opening would yank a user who has moved on: report ready instead. */
export const AUTO_OPEN_DEADLINE_MS = 15_000
/** Repeated presses inside this window after an open are ignored. */
export const COALESCE_WINDOW_MS = 2_000

interface PendingOpen {
  settled: Promise<OpenResult>
  result: OpenResult | null
  createdAt: number
  /** The launcher the entry asked for; null when the caller named none. */
  location: LauncherLocation | null
}

interface StoreSnapshot {
  readonly version: number
  readonly run: OpenRun | null
}

const pendingOpens = new Map<string, PendingOpen>()
const runs = new Map<string, OpenRun>()
const snapshots = new Map<string, StoreSnapshot>()
const listeners = new Set<() => void>()
let version = 0

export function intentKey(target: OpenTarget): string {
  return `workspace:${target.workspaceId}`
}

function describeError(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error)
}

function notify(): void {
  version += 1
  for (const listener of listeners)
    listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

// One cached object per key so `useSyncExternalStore` sees a stable snapshot
// until the store or this key's run actually changes.
function readSnapshot(key: string): StoreSnapshot {
  const run = runs.get(key) ?? null
  const cached = snapshots.get(key)
  if (cached && cached.version === version && cached.run === run)
    return cached
  const next: StoreSnapshot = { version, run }
  snapshots.set(key, next)
  return next
}

function setRun(key: string, run: OpenRun): void {
  runs.set(key, run)
  notify()
}

/**
 * Drop a claim that never happened: the intent and the run it belongs to, so
 * the panel falls back to idle instead of showing an outcome nobody asked for.
 */
function expire(key: string): void {
  pendingOpens.delete(key)
  runs.delete(key)
  notify()
}

/** Start the RPC now so a cold server boots while the panel is still mounting. */
function prewarm(target: OpenTarget, rpc: OpenRpc): Promise<OpenResult> {
  let pending: Promise<{ url: string, folder: string | null }>
  try {
    pending = rpc(coderaftOpenRpc, { target })
  }
  catch (error) {
    return Promise.resolve({
      ok: false,
      message: describeError(error),
    })
  }
  return pending.then(
    ({ url, folder }): OpenResult => ({ ok: true, url, folder }),
    (error: unknown): OpenResult => ({
      ok: false,
      message: describeError(error),
    }),
  )
}

function createIntent(target: OpenTarget, rpc: OpenRpc, location: LauncherLocation | null): PendingOpen {
  const createdAt = Date.now()
  const settled = prewarm(target, rpc)
  const intent: PendingOpen = {
    settled,
    result: null,
    createdAt,
    location,
  }
  void settled.then((result) => {
    intent.result = result
  })
  return intent
}

function markOpened(key: string, url: string, folder: string | null, owner: string | null): void {
  setRun(key, {
    status: 'opened',
    url,
    folder,
    at: Date.now(),
    owner,
  })
}

function markFailed(key: string, error: unknown): void {
  const message = describeError(error)
  setRun(key, {
    status: 'error',
    message,
    workspaceGone: message.includes('Workspace is unavailable'),
  })
}

function openInApp(
  key: string,
  url: string,
  folder: string | null,
  openBrowser: NonNullable<OpenNavigation['openBrowser']>,
  workspaceId: string,
  owner: string | null,
): void {
  try {
    // The SDK takes the URL string only; the tab belongs to this workspace's host.
    openBrowser({ url, workspaceId })
    markOpened(key, url, folder, owner)
  }
  catch (error) {
    markFailed(key, error)
  }
}

/** Claiming path shared by both entries once the RPC has settled. */
function handOver(
  key: string,
  url: string,
  folder: string | null,
  navigation: OpenNavigation | undefined,
  workspaceId: string,
  options: PressOpenOptions,
): void {
  const openBrowser = navigation?.openBrowser
  const owner = options.owner ?? null
  if (openBrowser) {
    openInApp(key, url, folder, openBrowser, workspaceId, owner)
    return
  }
  setRun(key, { status: 'ready', url, folder })
}

/** Unclaimed or expired intents are dropped, with their prewarm result. */
function isActive(key: string, now: number): boolean {
  const pending = pendingOpens.get(key)
  if (pending) {
    if (now - pending.createdAt < INTENT_TTL_MS)
      return true
    expire(key)
    return false
  }
  const run = runs.get(key)
  if (run?.status === 'resolving')
    return true
  return run?.status === 'opened' && now - run.at < COALESCE_WINDOW_MS
}

/**
 * Whether this launcher may claim the pending intent. An intent that names a
 * location belongs to that launcher only, so a mismatching panel leaves it for
 * the right one; unknown on either side means any launcher may claim.
 */
function claimableBy(key: string, location: LauncherLocation | null): boolean {
  const intent = pendingOpens.get(key)
  if (!intent)
    return false
  if (intent.location === null || location === null)
    return true
  return intent.location === location
}

/** Destructive: the first caller claims the intent, later ones get nothing. */
function take(key: string, now: number): PendingOpen | null {
  const intent = pendingOpens.get(key)
  if (!intent)
    return null
  pendingOpens.delete(key)
  if (now - intent.createdAt <= INTENT_TTL_MS)
    return intent
  // Expired: the intent and its prewarm result are dropped here.
  if (intent.result && !intent.result.ok)
    console.warn(`[coderaft] dropped an expired open intent: ${intent.result.message}`)
  expire(key)
  return null
}

async function runOpen(
  key: string,
  intent: PendingOpen,
  navigation: OpenNavigation | undefined,
  workspaceId: string,
  options: RunOptions,
): Promise<void> {
  const result = await intent.settled
  if (!result.ok) {
    setRun(key, { status: 'error', message: result.message, workspaceGone: false })
    return
  }
  const openBrowser = navigation?.openBrowser
  // A header/⌘K intent must not yank a user who has moved on; a press made on
  // the panel itself is not subject to that deadline.
  const inTime = options.pressed || Date.now() - intent.createdAt <= AUTO_OPEN_DEADLINE_MS
  if (openBrowser && inTime)
    handOver(key, result.url, result.folder, navigation, workspaceId, options)
  else
    setRun(key, { status: 'ready', url: result.url, folder: result.folder })
}

/** Module level on purpose: a panel unmounting does not cancel the open. */
function startRun(
  key: string,
  intent: PendingOpen,
  navigation: OpenNavigation | undefined,
  workspaceId: string,
  options: RunOptions,
): void {
  setRun(key, { status: 'resolving', since: intent.createdAt })
  void runOpen(key, intent, navigation, workspaceId, options)
}

/**
 * Entry points call this: prewarm, register the intent, then ask for the
 * launcher panel; it returns false when the press was folded into an open
 * already in flight (double click, or a second press right after the tab
 * appeared).
 */
export function requestOpen(
  target: OpenTarget,
  rpc: OpenRpc,
  openPanel: () => void,
  location: LauncherLocation | null = null,
): boolean {
  const key = intentKey(target)
  if (isActive(key, Date.now()))
    return false
  pendingOpens.set(key, createIntent(target, rpc, location))
  notify()
  try {
    openPanel()
  }
  catch (error) {
    pendingOpens.delete(key)
    notify()
    console.error(`[coderaft] could not open the launcher panel: ${describeError(error)}`)
  }
  return true
}

/**
 * The launcher panel's own button. A resolved run can be opened again with the
 * URL it already holds, but only when the caller vouches for that URL: the
 * stored one embeds the loopback port and the daemon token, so a stopped
 * server, a restart on another port (settings change, daemon restart) leaves
 * it dead. `coderaft.open` is the only call that lazily starts the server and
 * builds the URL for the current port, so anything but a confirmed live URL
 * claims a new intent and goes through the RPC again.
 */
export function pressOpen(
  target: OpenTarget,
  rpc: OpenRpc,
  navigation: OpenNavigation | undefined,
  workspaceId: string,
  options: PressOpenOptions = {},
): boolean {
  const key = intentKey(target)
  const now = Date.now()
  const run = runs.get(key)
  if ((run?.status === 'ready' || run?.status === 'opened') && options.reuse?.(run.url) === true) {
    // Same anti-double-click window the entries use (§1.4).
    if (run.status === 'opened' && now - run.at < COALESCE_WINDOW_MS)
      return false
    handOver(key, run.url, run.folder, navigation, workspaceId, options)
    return true
  }
  if (isActive(key, now))
    return false
  pendingOpens.set(key, createIntent(target, rpc, options.launcherLocation ?? null))
  const intent = take(key, Date.now())
  if (intent)
    startRun(key, intent, navigation, workspaceId, { ...options, pressed: true })
  return true
}

/**
 * Subscribes this panel's key and runs any intent left for it. Claiming
 * happens in an effect so it lands after the commit that revealed the panel;
 * `take` is destructive, so StrictMode's second pass finds nothing.
 */
export function useOpenRun(
  target: OpenTarget,
  navigation: OpenNavigation | undefined,
  workspaceId: string,
  owner: string | null = null,
  location: LauncherLocation | null = null,
): OpenRun | null {
  const key = intentKey(target)
  const snapshot = useSyncExternalStore(subscribe, () => readSnapshot(key))
  const storeVersion = snapshot.version
  useEffect(() => {
    if (!claimableBy(key, location))
      return
    const intent = take(key, Date.now())
    if (intent)
      startRun(key, intent, navigation, workspaceId, { pressed: false, owner })
  }, [
    key,
    storeVersion,
    navigation,
    workspaceId,
    owner,
    location,
  ])
  return snapshot.run
}
