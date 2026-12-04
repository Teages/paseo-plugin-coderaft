import type { PluginSurfaceProps } from '@getpaseo/plugin/client'
import type { CoderaftStatusEvent } from '../shared/coderaft'
import { useRpc, useSettings, useSubscription, useTranslation } from '@getpaseo/plugin/client'
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  TextInput,
} from '@getpaseo/plugin/client/ui'
import { useMutation } from '@tanstack/react-query'
import { useMemo, useRef, useState } from 'react'
import { Text } from 'react-native'
import {
  coderaftRestartRpc,
  coderaftSettings,
  coderaftStartRpc,
  coderaftStatusWatch,
} from '../shared/coderaft'
import { messages } from './messages'

type StateLine
  = | { kind: 'running' }
    | { kind: 'starting' }
    | { kind: 'stopped' }
    | { kind: 'backoff', time: string }
    | { kind: 'error' }

function formatClock(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime()))
    return iso
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
}

function stateLine(status: CoderaftStatusEvent | null): StateLine | null {
  if (!status)
    return null
  if (status.state === 'running')
    return { kind: 'running' }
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
    ? { kind: 'error' }
    : { kind: 'stopped' }
}

function describeError(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error)
}

export function CoderaftSettings({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages)
  const startServer = useRpc(coderaftStartRpc)
  const restartServer = useRpc(coderaftRestartRpc)

  // Daemon-pushed lifecycle: the daemon sends the current snapshot on
  // subscribe, so this page never polls.
  const [status, setStatus] = useState<CoderaftStatusEvent | null>(null)
  useSubscription(coderaftStatusWatch, {}, setStatus)

  const start = useMutation({
    mutationFn: () => startServer({}),
  })
  const restart = useMutation({
    mutationFn: () => restartServer({}),
  })

  const running = status?.state === 'running'
  const isStarting = status?.state === 'starting'
  const busy = start.isPending || restart.isPending
  const actionError = start.error
    ? describeError(start.error)
    : restart.error
      ? describeError(restart.error)
      : null

  const preferences = useSettings(coderaftSettings)
  const [portDraft, setPortDraft] = useState<string | null>(null)
  const [portFocused, setPortFocused] = useState(false)
  const [portInvalid, setPortInvalid] = useState(false)
  // Guards same-tick submit + blur so commit never fires two writes against the
  // same settings revision before `savePort.isPending` renders.
  const portSavingRef = useRef(false)
  // The running save, so a press that follows a blur in the same tick can wait
  // for it instead of restarting the server on the previous values.
  const portSaveRef = useRef<Promise<unknown> | null>(null)
  const savedPort = preferences.status === 'ready'
    ? String(preferences.values.port)
    : ''

  const savePort = useMutation({
    mutationFn: async (nextPort: number) => {
      if (preferences.status !== 'ready')
        throw new Error(t('settings.saveFailed'))
      const ok = await preferences.save(
        { ...preferences.values, port: nextPort },
        preferences.revision,
      )
      if (!ok) {
        throw new Error(preferences.saveError
          ? String(preferences.saveError)
          : t('settings.saveFailed'))
      }
    },
    onSuccess: () => {
      setPortDraft(null)
    },
    onSettled: () => {
      portSavingRef.current = false
      portSaveRef.current = null
    },
  })

  const commitPort = () => {
    if (preferences.status !== 'ready' || portDraft === null || portSavingRef.current)
      return
    const trimmed = portDraft.trim()
    if (trimmed === '') {
      setPortDraft(null)
      setPortInvalid(false)
      return
    }
    const parsed = Number.parseInt(trimmed, 10)
    const valid = /^\d+$/.test(trimmed) && parsed >= 1 && parsed <= 65_535
    if (!valid) {
      setPortInvalid(true)
      return
    }
    setPortInvalid(false)
    if (parsed === preferences.values.port) {
      setPortDraft(null)
      return
    }
    portSavingRef.current = true
    const pending = savePort.mutateAsync(parsed)
    // A press waits on this promise; an unawaited failure must not surface as an
    // unhandled rejection, so observe it here as well.
    void pending.catch(() => undefined)
    portSaveRef.current = pending
  }

  // The daemon decides the directories and flags when it spawns the worker, so
  // both toggles apply on the next start (or immediately on restart), like the port.
  const isolate = preferences.status === 'ready'
    ? preferences.values.isolate
    : true
  const saveIsolate = useMutation({
    mutationFn: async (next: boolean) => {
      if (preferences.status !== 'ready')
        throw new Error(t('settings.saveFailed'))
      const ok = await preferences.save(
        { ...preferences.values, isolate: next },
        preferences.revision,
      )
      if (!ok) {
        throw new Error(preferences.saveError
          ? String(preferences.saveError)
          : t('settings.saveFailed'))
      }
    },
  })

  const experimentsOff = preferences.status === 'ready'
    ? preferences.values.disableExperiments
    : true
  const saveExperiments = useMutation({
    mutationFn: async (next: boolean) => {
      if (preferences.status !== 'ready')
        throw new Error(t('settings.saveFailed'))
      const ok = await preferences.save(
        { ...preferences.values, disableExperiments: next },
        preferences.revision,
      )
      if (!ok) {
        throw new Error(preferences.saveError
          ? String(preferences.saveError)
          : t('settings.saveFailed'))
      }
    },
  })

  const loadError = preferences.status === 'error' || preferences.status === 'invalid'
    ? preferences.error
    : null
  const portError = portInvalid
    ? t('settings.portInvalid')
    : savePort.error
      ? describeError(savePort.error)
      : loadError
  const isolateError = saveIsolate.error
    ? describeError(saveIsolate.error)
    : null
  const experimentsError = saveExperiments.error
    ? describeError(saveExperiments.error)
    : null
  const portDisabled = preferences.status !== 'ready' || savePort.isPending
  const saving = savePort.isPending || saveIsolate.isPending || saveExperiments.isPending

  const styles = useMemo(
    () => ({
      running: { color: theme.colors.statusSuccess },
      muted: { color: theme.colors.foregroundMuted },
      value: { color: theme.colors.foreground },
      portValue: {
        color: theme.colors.foreground,
        fontVariant: ['tabular-nums' as const],
      },
      danger: { color: theme.colors.statusDanger },
      portInput: {
        width: 96,
        minHeight: layout.compact ? 44 : 32,
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.foreground,
        fontSize: 14,
        textAlign: 'right' as const,
        fontVariant: ['tabular-nums' as const],
      },
      portInputFocused: {
        borderColor: theme.colors.accent,
      },
      portInputInvalid: {
        borderColor: theme.colors.statusDanger,
      },
      portInputDisabled: {
        opacity: 0.5,
      },
    }),
    [theme, layout.compact],
  )

  const line = stateLine(status)
  const lineStyle = line?.kind === 'running'
    ? styles.running
    : line?.kind === 'starting' || line?.kind === 'stopped' || !line
      ? styles.muted
      : styles.danger

  const boundPort = running && status?.port != null
    ? String(status.port)
    : null
  const activeDirectories = running && status?.isolate != null
    ? (status.isolate
        ? t('settings.isolated')
        : t('settings.userDefault'))
    : null

  return (
    <SettingsSection title={t('settings.server')}>
      <SettingsCard>
        <SettingsRow label={t('settings.status')} error={status?.lastError ?? null}>
          <Text style={lineStyle}>
            {line?.kind === 'running' && t('settings.running')}
            {line?.kind === 'starting' && t('settings.state.starting')}
            {line?.kind === 'stopped' && t('settings.stopped')}
            {line?.kind === 'backoff' && t('settings.state.backoff', { time: line.time })}
            {line?.kind === 'error' && t('settings.error')}
            {!line && '…'}
          </Text>
        </SettingsRow>
        <SettingsRow label={t('settings.port')}>
          <Text style={boundPort ? styles.portValue : styles.muted}>
            {boundPort ?? '—'}
          </Text>
        </SettingsRow>
        <SettingsRow label={t('settings.dataDirectories')}>
          <Text style={activeDirectories ? styles.value : styles.muted}>
            {activeDirectories ?? '—'}
          </Text>
        </SettingsRow>
        <SettingsAction
          label={running
            ? t('settings.restartServer')
            : t('settings.startServer')}
          actionLabel={running
            ? (restart.isPending
                ? t('settings.restarting')
                : t('settings.restart'))
            : (start.isPending || isStarting
                ? t('settings.starting')
                : t('settings.start'))}
          error={actionError}
          disabled={!status || busy || isStarting || saving}
          onPress={async () => {
            // A blur-triggered save may still be landing; restart on its values,
            // and do not restart at all when that save failed (its row shows why).
            try {
              await portSaveRef.current
            }
            catch {
              return
            }
            if (running) {
              start.reset()
              restart.mutate()
            }
            else {
              restart.reset()
              start.mutate()
            }
          }}
        />
      </SettingsCard>

      <SettingsCard>
        <SettingsRow
          label={t('settings.preferredPort')}
          hint={t('settings.portHint')}
          error={portError}
        >
          <TextInput
            value={portDraft ?? savedPort}
            placeholder="6063"
            placeholderTextColor={theme.colors.foregroundMuted}
            editable={!portDisabled}
            keyboardType="number-pad"
            inputMode="numeric"
            selectTextOnFocus
            accessibilityLabel={t('settings.preferredPort')}
            style={[
              styles.portInput,
              portFocused && styles.portInputFocused,
              portError && styles.portInputInvalid,
              portDisabled && styles.portInputDisabled,
            ]}
            onFocus={() => setPortFocused(true)}
            onChangeText={(text) => {
              setPortDraft(text)
              setPortInvalid(false)
              if (savePort.error)
                savePort.reset()
            }}
            onBlur={() => {
              setPortFocused(false)
              commitPort()
            }}
            onSubmitEditing={commitPort}
          />
        </SettingsRow>
        <SettingsSwitch
          label={t('settings.isolate')}
          hint={t('settings.isolateHint')}
          error={isolateError}
          value={isolate}
          disabled={preferences.status !== 'ready' || saveIsolate.isPending}
          onValueChange={(next) => {
            if (next !== isolate)
              saveIsolate.mutate(next)
          }}
        />
        <SettingsSwitch
          label={t('settings.disableExperiments')}
          hint={t('settings.disableExperimentsHint')}
          error={experimentsError}
          value={experimentsOff}
          disabled={preferences.status !== 'ready' || saveExperiments.isPending}
          onValueChange={(next) => {
            if (next !== experimentsOff)
              saveExperiments.mutate(next)
          }}
        />
      </SettingsCard>
    </SettingsSection>
  )
}
