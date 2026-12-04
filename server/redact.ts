import { homedir } from 'node:os'
import { sep } from 'node:path'
import { paseoHome } from './paths'

/**
 * What a failure may show in the status snapshot and the logs: one line, home
 * paths shortened, a `$PASEO_HOME` that lives outside the home directory
 * replaced with a stable placeholder, connection tokens masked, truncated.
 * Spawn and RPC errors otherwise carry absolute paths and URL tokens.
 */
export function scrub(message: string, tokens: readonly (string | undefined | null)[] = []): string {
  const home = homedir()
  const paseo = paseoHome()
  let text = message.split('\n')[0].trim()
  if (home && paseo !== home && !paseo.startsWith(home + sep))
    text = text.split(paseo).join('<paseo-home>')
  if (home)
    text = text.split(home).join('~')
  for (const token of tokens) {
    if (token)
      text = text.split(token).join('<token>')
  }
  return text.length > 300
    ? `${text.slice(0, 297)}...`
    : text
}
