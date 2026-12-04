import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

/**
 * Paseo's home directory. The daemon sets `PASEO_HOME` for every plugin process
 * (config-environment.ts), so it is always present here; the `~/.paseo` fallback
 * is the same default the daemon itself resolves (paseo-home.ts).
 */
export function paseoHome(): string {
  const home = process.env.PASEO_HOME?.trim()
  return home
    ? resolve(home)
    : join(homedir(), '.paseo')
}
