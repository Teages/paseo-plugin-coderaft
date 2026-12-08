import type { IncomingMessage } from 'node:http'
import { request } from 'node:http'

// Loopback only, like the worker itself (see manager.ts).
const HOST = '127.0.0.1'

const DEFAULT_TIMEOUT_MS = 2000

export type ProbeResult
  = | { kind: 'ok' }
    | { kind: 'notFound' }
    | { kind: 'forbidden' }
    | { kind: 'timeout' }
    | { kind: 'connectError', code: string }
    | { kind: 'unexpected', status: number | null, contentType: string | null }

export interface ProbeInput {
  /** Loopback port the worker bound; undefined when it listens on a socket. */
  port: number | null | undefined
  /** Connection token, sent the way the browser sends it. */
  token: string
  timeoutMs?: number
}

function isHtml(contentType: string | null): boolean {
  return contentType !== null && contentType.split(';')[0].trim().toLowerCase() === 'text/html'
}

/**
 * Ask the running worker for its workbench page the way a browser does: an
 * authenticated `GET /`. `/healthz` answers from memory and stays 200 even when
 * the workbench files are gone from disk (the failure this probe is for).
 * Redirects are never followed, and only `200 text/html` counts as healthy.
 */
export async function probeWorker(input: ProbeInput): Promise<ProbeResult> {
  const { port, token, timeoutMs = DEFAULT_TIMEOUT_MS } = input
  if (!port)
    return { kind: 'connectError', code: 'ENOTCP' }
  return await new Promise<ProbeResult>((resolve) => {
    let settled = false
    const finish = (result: ProbeResult): void => {
      if (settled)
        return
      settled = true
      resolve(result)
    }
    const outgoing = request({
      host: HOST,
      port,
      path: '/',
      method: 'GET',
      headers: {
        Cookie: `vscode-tkn=${token}`,
        Accept: 'text/html',
      },
    }, (response: IncomingMessage) => {
      // The body is not needed: drain it so the socket is released.
      response.resume()
      const status = response.statusCode ?? null
      const contentType = response.headers['content-type'] ?? null
      if (status === 404)
        return finish({ kind: 'notFound' })
      if (status === 403)
        return finish({ kind: 'forbidden' })
      if (status === 200 && isHtml(contentType))
        return finish({ kind: 'ok' })
      finish({ kind: 'unexpected', status, contentType })
    })
    outgoing.setTimeout(timeoutMs, () => {
      outgoing.destroy()
      finish({ kind: 'timeout' })
    })
    outgoing.on('error', (error: NodeJS.ErrnoException) => {
      // A destroy() from the timeout above lands here too; `finish` keeps the
      // first verdict.
      finish({ kind: 'connectError', code: error.code ?? 'UNKNOWN' })
    })
    outgoing.end()
  })
}

/** One-line description of a probe result for status messages. */
export function describeProbe(result: ProbeResult): string {
  switch (result.kind) {
    case 'ok':
      return 'answered the workbench page'
    case 'notFound':
      return 'answered 404: its workbench files are missing from disk'
    case 'forbidden':
      return 'answered 403: the connection token was rejected'
    case 'timeout':
      return 'did not answer in time'
    case 'connectError':
      return `could not be reached (${result.code})`
    case 'unexpected':
      return `answered ${result.status ?? 'no status'} instead of the workbench page`
  }
}
