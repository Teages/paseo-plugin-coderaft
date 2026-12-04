import { defineRpc, defineSettings, defineSubscription } from '@getpaseo/plugin'
import { z } from 'zod'

// One shared coderaft (VS Code in the browser) server per host. The token is
// intentionally absent from status output: it only ever travels inside the
// URLs returned by coderaft.open.

export const coderaftStartRpc = defineRpc({
  name: 'coderaft.start',
  input: z.object({}),
  output: z.object({
    port: z.number(),
  }),
})

export const coderaftStopRpc = defineRpc({
  name: 'coderaft.stop',
  input: z.object({}),
  output: z.object({
    stopped: z.boolean(),
  }),
})

export const coderaftRestartRpc = defineRpc({
  name: 'coderaft.restart',
  input: z.object({}),
  output: z.object({
    port: z.number(),
  }),
})

/**
 * What to open. Every entry point opens the Paseo workspace directory; the
 * daemon resolves it from the workspace id (or returns the blank editor).
 * Clients never send a path.
 */
export const coderaftOpenTarget = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('workspace'),
    workspaceId: z.string().min(1),
  }),
  z.object({
    kind: z.literal('blank'),
  }),
])

export type CoderaftOpenTarget = z.infer<typeof coderaftOpenTarget>

export const coderaftOpenRpc = defineRpc({
  name: 'coderaft.open',
  input: z.object({ target: coderaftOpenTarget }),
  // folder: the absolute path the daemon resolved (null for the blank
  // editor), so panels can show what is about to open.
  output: z.object({
    url: z.string(),
    folder: z.string().nullable(),
  }),
})

/**
 * Daemon-pushed server lifecycle. The daemon emits the current snapshot on
 * subscribe and after every change, so surfaces never poll.
 */
export const coderaftStatusWatch = defineSubscription({
  name: 'coderaft.status.watch',
  input: z.object({}),
  event: z.object({
    state: z.enum([
      'stopped',
      'starting',
      'running',
      'backoff',
    ]),
    port: z.number().nullable(),
    isolate: z.boolean().nullable(),
    startedAt: z.string().nullable(),
    lastError: z.string().nullable(),
    /** ISO time of the next restart attempt while `state` is `backoff`. */
    retryAt: z.string().nullable(),
  }),
})

export type CoderaftStatusEvent = z.infer<typeof coderaftStatusWatch.event>

/**
 * Persisted host-scoped preferences. `port` is the preferred server port
 * (conflicts walk +1..+9, then random). `isolate` keeps five of coderaft's data
 * directories under `$PASEO_HOME/coderaft` instead of its user-level defaults
 * (built-in extensions stay with the runtime);
 * it defaults to on, so an upgrade lands on the isolated paths and the old
 * `~/.vscode-server-oss` data is simply not used.
 *
 * `disableExperiments` keeps VS Code experiments off; telemetry and update
 * checks are always off and have no setting.
 *
 * Adding `isolate` / `disableExperiments` needs no version bump: a stored v3
 * document parses through the schema, which fills the missing keys with their
 * defaults.
 *
 * Version 3 dropped the VS Code CLI tunnel: `remoteTunnel` and `tunnelName`
 * are discarded on migration, keeping `port` and any unrelated stored keys.
 * `migrate` converts any older version straight to the current schema, so a
 * v1 value does not pass through a v2 step.
 */
export const coderaftSettings = defineSettings({
  id: 'server',
  scope: 'host',
  version: 3,
  schema: z.object({
    port: z.number().int().min(1).max(65_535).default(6063),
    isolate: z.boolean().default(true),
    disableExperiments: z.boolean().default(true),
  }),
  migrate(values, fromVersion) {
    if (fromVersion < 3) {
      const { remoteTunnel: _remoteTunnel, tunnelName: _tunnelName, ...rest } = values as Record<string, unknown>
      return rest
    }
    return values
  },
})
