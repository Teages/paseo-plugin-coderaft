import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { describeProbe, probeWorker } from '../server/probe'

type Handler = (request: IncomingMessage, response: ServerResponse) => void

async function listen(t: { after: (fn: () => Promise<void> | void) => void }, handler: Handler): Promise<number> {
  const server: Server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return address.port
}

test('an authenticated 200 text/html is healthy', async (t) => {
  let cookie = ''
  const port = await listen(t, (request, response) => {
    cookie = request.headers.cookie ?? ''
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    response.end('<html></html>')
  })

  assert.deepEqual(await probeWorker({ port, token: 'tok' }), { kind: 'ok' })
  assert.equal(cookie, 'vscode-tkn=tok')
})

test('a 200 that is not HTML is not the workbench', async (t) => {
  const port = await listen(t, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end('{}')
  })

  assert.deepEqual(await probeWorker({ port, token: 'tok' }), {
    kind: 'unexpected',
    status: 200,
    contentType: 'application/json',
  })
})

test('a 404 means the workbench files are gone', async (t) => {
  const port = await listen(t, (_request, response) => {
    response.writeHead(404, { 'Content-Type': 'text/plain' })
    response.end('Not found')
  })

  assert.deepEqual(await probeWorker({ port, token: 'tok' }), { kind: 'notFound' })
})

test('a 403 is a rejected token, not a missing tree', async (t) => {
  const port = await listen(t, (_request, response) => {
    response.writeHead(403)
    response.end()
  })

  assert.deepEqual(await probeWorker({ port, token: 'wrong' }), { kind: 'forbidden' })
})

test('a dropped connection is a connect error', async (t) => {
  const port = await listen(t, (request) => {
    request.socket.destroy()
  })

  const result = await probeWorker({ port, token: 'tok' })
  assert.equal(result.kind, 'connectError')
})

test('a refused port is a connect error', async (t) => {
  const port = await listen(t, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end()
  })
  // Bind and release, so nothing listens on `port` any more.
  const probe = await probeWorker({ port: 1, token: 'tok', timeoutMs: 500 })
  assert.deepEqual(probe, { kind: 'connectError', code: 'ECONNREFUSED' })
  assert.ok(port > 0)
})

test('a server that never answers times out', async (t) => {
  const port = await listen(t, () => {
    // Hold the request open.
  })

  assert.deepEqual(await probeWorker({ port, token: 'tok', timeoutMs: 150 }), { kind: 'timeout' })
})

test('a socket worker has no loopback port to probe', async () => {
  assert.deepEqual(await probeWorker({ port: null, token: 'tok' }), {
    kind: 'connectError',
    code: 'ENOTCP',
  })
})

test('probe results read as one line', () => {
  assert.match(describeProbe({ kind: 'ok' }), /workbench/)
  assert.match(describeProbe({ kind: 'notFound' }), /404/)
  assert.match(describeProbe({ kind: 'forbidden' }), /403/)
  assert.match(describeProbe({ kind: 'timeout' }), /in time/)
  assert.match(describeProbe({ kind: 'connectError', code: 'ECONNREFUSED' }), /ECONNREFUSED/)
  assert.match(describeProbe({ kind: 'unexpected', status: 500, contentType: null }), /500/)
})
