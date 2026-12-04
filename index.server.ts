import type { PluginServerContext } from '@getpaseo/plugin/server'
import {
  buildOpenUrl,
  ensureStarted,
  resolveTarget,
  restart,
  setExperimentsDisabled,
  setIsolatedDataDirectories,
  setPreferredPort,
  stop,
  watchStatus,
} from './server/manager'
import {
  coderaftOpenRpc,
  coderaftRestartRpc,
  coderaftSettings,
  coderaftStartRpc,
  coderaftStatusWatch,
  coderaftStopRpc,
} from './shared/coderaft'

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(coderaftSettings)
  const applySettings = (state: {
    status: string
    values?: { port: number, isolate: boolean, disableExperiments: boolean }
  }) => {
    if (state.status !== 'ready' || !state.values)
      return
    setPreferredPort(state.values.port)
    setIsolatedDataDirectories(state.values.isolate)
    setExperimentsDisabled(state.values.disableExperiments)
  }
  void settings.read().then(applySettings).catch(() => undefined)
  const unsubscribeSettings = settings.subscribe(applySettings)

  // Saved settings reach the manager through the subscription above, but a
  // start that follows a save can win that race: re-read before every action so
  // the worker always spawns with what the user just saved. A read that fails,
  // or returns anything but a ready document, aborts the action instead of
  // starting on stale or default values.
  const applyCurrentSettings = async () => {
    const state = await settings.read()
    if (state.status !== 'ready') {
      const detail = 'error' in state
        ? `: ${state.error}`
        : ''
      throw new Error(`coderaft settings are not available (${state.status})${detail}`)
    }
    applySettings(state)
  }

  // One listener per subscriber; the manager emits the current state on
  // subscribe and after every change, until the client releases it.
  server.handle(coderaftStatusWatch, (_input, { push, signal }) => {
    const unwatch = watchStatus((event) => {
      void push(event).catch((error: unknown) => {
        console.error(`[coderaft] status watch push failed: ${error instanceof Error
          ? error.message
          : String(error)}`)
      })
    })
    signal.addEventListener('abort', unwatch, { once: true })
  })

  server.handle(coderaftStartRpc, async (_input, { paseo }) => {
    await applyCurrentSettings()
    const handle = await ensureStarted(paseo)
    if (handle.port === undefined)
      throw new Error('coderaft is not bound to a TCP port')
    return { port: handle.port }
  })

  server.handle(coderaftStopRpc, async () => ({ stopped: await stop() }))

  server.handle(coderaftRestartRpc, async (_input, { paseo }) => {
    await applyCurrentSettings()
    return { port: await restart(paseo) }
  })

  server.handle(
    coderaftOpenRpc,
    async ({ target }, { paseo }) => {
      await applyCurrentSettings()
      const handle = await ensureStarted(paseo)
      const folder = await resolveTarget(paseo, target)
      return {
        url: buildOpenUrl(handle, folder),
        folder,
      }
    },
  )

  return async () => {
    unsubscribeSettings()
    await stop()
  }
}
