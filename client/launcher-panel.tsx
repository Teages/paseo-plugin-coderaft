import type { PluginWorkspacePanelProps } from '@getpaseo/plugin/client'
import type { CoderaftStatusEvent } from '../shared/coderaft'
import type { OpenRpc, OpenRun, OpenTarget } from './open-intent'
import { useRpc, useSubscription, useTranslation, useWorkspace } from '@getpaseo/plugin/client'
import { useEffect, useMemo, useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import { coderaftOpenRpc, coderaftStatusWatch } from '../shared/coderaft'
import { messages } from './messages'
import { pressOpen, useOpenRun } from './open-intent'
import { launcherLocation, launcherTabId, useLauncherLayout } from './workspace-layout'

/** Line drawn from the daemon's lifecycle snapshot while a server starts. */
type StatusDetail
  = | { kind: 'starting' }
    | { kind: 'stopped' }
    | { kind: 'backoff', time: string }
    | { kind: 'message', message: string }

function formatClock(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime()))
    return iso
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
}

/** react-native types the global `URL` without `port`; the web runtime has it. */
function urlPort(url: string): string | null {
  try {
    const parsed = new URL(url) as unknown as { port?: string }
    return parsed.port || '80'
  }
  catch {
    return null
  }
}

function statusDetail(status: CoderaftStatusEvent | null): StatusDetail | null {
  if (!status || status.state === 'running')
    return null
  if (status.state === 'starting')
    return { kind: 'starting' }
  if (status.state === 'stopped')
    return { kind: 'stopped' }
  // `retryAt === null` means no restart is scheduled: the first start failed.
  if (status.retryAt) {
    return {
      kind: 'backoff',
      time: formatClock(status.retryAt),
    }
  }
  return status.lastError
    ? { kind: 'message', message: status.lastError }
    : { kind: 'stopped' }
}

function folderOf(run: OpenRun | null): string | null {
  if (run?.status === 'opened' || run?.status === 'ready')
    return run.folder
  return null
}

function runStatusKey(run: OpenRun | null): 'launcher.starting' | 'launcher.opened' | 'launcher.ready' | null {
  if (run?.status === 'resolving')
    return 'launcher.starting'
  if (run?.status === 'opened')
    return 'launcher.opened'
  if (run?.status === 'ready')
    return 'launcher.ready'
  return null
}

function primaryLabelKey(
  run: OpenRun | null,
  hasError: boolean,
): 'launcher.open' | 'launcher.openAgain' | 'launcher.retry' {
  if (hasError)
    return 'launcher.retry'
  if (run?.status === 'opened')
    return 'launcher.openAgain'
  return 'launcher.open'
}

/**
 * The launcher for the workspace: shows what would open, drains the open intent
 * left by a plugin entry point, and stays behind as the manual fallback.
 */
export function LauncherPanel(props: PluginWorkspacePanelProps) {
  const { theme, layout, navigation, workspaceId } = props
  const { t } = useTranslation(messages)
  const target = useMemo<OpenTarget>(() => ({ kind: 'workspace', workspaceId }), [workspaceId])

  // Paseo 0.19+ only: null on older hosts, where the panel has no channel to
  // close its own tab and cannot name itself to the runner.
  const tabLayout = useLauncherLayout(workspaceId)
  const ownTabId = launcherTabId(props.tab)
  // Null on hosts that cannot say, which makes this panel eligible for any intent.
  const ownLocation = launcherLocation(tabLayout, ownTabId)
  const run = useOpenRun(target, navigation, workspaceId, ownTabId, ownLocation)
  // Present only on Electron; its absence is what selects the other platforms.
  const openBrowser = navigation?.openBrowser
  const mobile = layout.platform === 'ios' || layout.platform === 'android'

  const workspaceDirectory = useWorkspace(workspaceId, workspace => workspace.directory)
  const folder = folderOf(run) ?? workspaceDirectory ?? null

  // Daemon-pushed lifecycle: the daemon sends the current snapshot on subscribe.
  const [status, setStatus] = useState<CoderaftStatusEvent | null>(null)
  useSubscription(coderaftStatusWatch, {}, setStatus)

  // The tab is the error/retry fallback, so it only closes after the browser tab
  // is up, and only the tab that performed the open closes itself: a launcher
  // opened later (Explorer, tab picker, restore) sees an `opened` run owned by
  // another tab and stays.
  useEffect(() => {
    if (!openBrowser || !tabLayout || !ownTabId)
      return
    if (run?.status !== 'opened' || run.owner === null || run.owner !== ownTabId)
      return
    try {
      tabLayout.close(ownTabId)
    }
    catch (error) {
      console.warn(`[coderaft] could not close the launcher tab: ${error instanceof Error
        ? error.message
        : String(error)}`)
    }
  }, [openBrowser, tabLayout, ownTabId, run])

  const openRpc = useRpc(coderaftOpenRpc)
  // `useRpc` binds the contract; the runner takes the client-level caller.
  const rpc = useMemo<OpenRpc>(() => (_contract, input) => openRpc(input), [openRpc])

  // A stored URL embeds the loopback port and the daemon token, so it is only
  // worth reusing while the pushed snapshot says a server runs on that port.
  // After a stop, a restart on another preferred port, or a daemon restart the
  // cached URL is dead; the press must go through `coderaft.open` again, which
  // lazily starts the server and builds the URL for the current port.
  const reuse = useMemo(
    () => (url: string) => {
      if (status?.state !== 'running' || status.port == null)
        return false
      return urlPort(url) === String(status.port)
    },
    [status],
  )

  // Without an in-app browser (web, mobile) a press lands in the store and the
  // resolved URL is reported as ready; mobile shows no button at all.
  const pressOptions = { reuse, owner: ownTabId, launcherLocation: ownLocation }

  const press = () => {
    pressOpen(target, rpc, navigation, workspaceId, pressOptions)
  }

  const busy = run?.status === 'resolving'
  const errorMessage = run?.status === 'error'
    ? (run.workspaceGone
        ? t('launcher.workspaceGone')
        : run.message)
    : null
  const statusText = runStatusKey(run)
  const detail = run?.status === 'resolving'
    ? statusDetail(status)
    : null
  const label = t(primaryLabelKey(run, Boolean(errorMessage)))

  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        padding: layout.compact ? 16 : 24,
        gap: 12,
        backgroundColor: theme.colors.surface0,
      },
      header: { flexDirection: 'row' as const, alignItems: 'center' as const, gap: 8 },
      title: {
        color: theme.colors.foreground,
        fontSize: layout.compact ? 16 : 18,
        fontWeight: '600' as const,
      },
      dot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: theme.colors.statusSuccess,
      },
      path: { color: theme.colors.foregroundMuted, fontSize: 12 },
      status: { color: theme.colors.foregroundMuted, fontSize: 12 },
      hintCard: {
        padding: 12,
        borderRadius: 10,
        gap: 6,
        backgroundColor: theme.colors.surface1,
      },
      hint: { color: theme.colors.foregroundMuted, fontSize: 12 },
      error: { color: theme.colors.statusDanger, fontSize: 12 },
      button: { padding: 12, borderRadius: 10, backgroundColor: theme.colors.accent },
      buttonDisabled: { opacity: 0.5 },
      buttonText: { color: theme.colors.accentForeground, textAlign: 'center' as const },
      placeholderRow: {
        flexDirection: 'row' as const,
        alignItems: 'center' as const,
        justifyContent: 'space-between' as const,
        gap: 12,
      },
      placeholderStatus: {
        color: theme.colors.foreground,
        fontSize: layout.compact ? 14 : 15,
      },
      link: { color: theme.colors.accent, fontSize: 13 },
    }),
    [theme, layout.compact],
  )

  // On hosts without the workspace layout API (A-B11, DESIGN §5/17) the panel
  // cannot close its own tab, so once the browser tab is up this one shrinks to
  // a placeholder the user can close by hand; with the API it is closed by the
  // effect above. Only the opened state on Electron: failures and the other
  // platforms keep the full launcher. Switching back here re-renders the
  // placeholder and does not open again (the runner only fires for a claimed
  // intent or a press).
  if (openBrowser && run?.status === 'opened') {
    return (
      <View style={styles.screen}>
        <View style={styles.placeholderRow}>
          <Text style={styles.placeholderStatus}>{t('launcher.opened')}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('launcher.openAgain')}
            onPress={press}
          >
            <Text style={styles.link}>{t('launcher.openAgain')}</Text>
          </Pressable>
        </View>
        <Text style={styles.hint}>{t('launcher.closable')}</Text>
      </View>
    )
  }

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text style={styles.title}>coderaft</Text>
        {status?.state === 'running' && <View style={styles.dot} />}
      </View>
      <Text style={styles.path}>{folder ?? t('launcher.folderUnavailable')}</Text>
      {statusText && <Text style={styles.status}>{t(statusText)}</Text>}
      {detail?.kind === 'starting' && <Text style={styles.status}>{t('settings.state.starting')}</Text>}
      {detail?.kind === 'stopped' && <Text style={styles.status}>{t('settings.stopped')}</Text>}
      {detail?.kind === 'backoff' && <Text style={styles.status}>{t('settings.state.backoff', { time: detail.time })}</Text>}
      {detail?.kind === 'message' && <Text style={styles.error}>{detail.message}</Text>}
      {errorMessage && <Text style={styles.error}>{errorMessage}</Text>}
      {!mobile && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          style={busy
            ? [styles.button, styles.buttonDisabled]
            : styles.button}
          disabled={busy}
          onPress={press}
        >
          <Text style={styles.buttonText}>{label}</Text>
        </Pressable>
      )}
      <View style={styles.hintCard}>
        {mobile && <Text style={styles.hint}>{t('launcher.noRoute')}</Text>}
        {openBrowser && (
          <>
            <Text style={styles.hint}>{t('launcher.remoteHint')}</Text>
            <Text style={styles.hint}>{t('launcher.keepHostRouting')}</Text>
          </>
        )}
      </View>
    </View>
  )
}
