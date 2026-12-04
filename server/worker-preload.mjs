// Loaded into coderaft's forked worker (and, through execArgv inheritance,
// into the VS Code child processes it forks) via --import, before worker.mjs.
//
// 1. VS Code's server occasionally leaves benign CancellationErrors
//    unhandled — e.g. a pty-host "resolved variables" reply arriving after
//    its requester was disposed, which happens within milliseconds of every
//    extension host launch. coderaft's worker.mjs treats every
//    unhandledRejection as fatal, turning these races into worker restarts;
//    a fresh worker then rejects the browser's reconnection token
//    ("Cannot reconnect. Please reload the window."). Wrap future
//    unhandledRejection registrations so VS Code cancellation errors are
//    logged (throttled) and swallowed. Everything else stays fatal.
//
// 2. If the parent plugin process dies without cleaning up, this process
//    would be reparented to PID 1 and keep running unmanaged. Watch for
//    that and exit cleanly so no orphaned servers hold ports.
//
// 3. coderaft proxies /proxy/<port>/… to any loopback port without asking for
//    the connection token. The manager asserts CODERAFT_REQUIRE_TOKEN=1 when it
//    configured one; a worker started without that assertion gets those requests
//    refused instead of becoming an open loopback proxy.
import http from 'node:http'
import process from 'node:process'

const PROXY_PATH = /^\/proxy\/\d+(?:\/|$)/
const tokenRequired = process.env.CODERAFT_REQUIRE_TOKEN === '1'

if (!tokenRequired) {
  // `import { createServer } from "node:http"` sees a snapshot of the export
  // taken when the consumer was instantiated, so patching that function would
  // not reach coderaft. `Server.prototype.emit` is looked up per event.
  const emit = http.Server.prototype.emit
  http.Server.prototype.emit = function (event, ...rest) {
    if (event === 'request' || event === 'upgrade') {
      const pathname = (rest[0]?.url ?? '').split('?')[0]
      if (PROXY_PATH.test(pathname)) {
        if (event === 'request') {
          const response = rest[1]
          response.writeHead?.(403, { 'Content-Type': 'text/plain' })
          response.end?.('coderaft: proxy routes require a connection token')
        }
        else {
          rest[1]?.destroy?.()
        }
        return false
      }
    }
    return emit.apply(this, [event, ...rest])
  }
}

const origOn = process.on.bind(process)

let lastLogAt = 0
let suppressed = 0

process.on = (event, listener, ...rest) => {
  if (event === 'unhandledRejection' && typeof listener === 'function') {
    const wrapped = (reason) => {
      if (isVsCodeCancellation(reason)) {
        logThrottled(reason)
        return
      }
      return listener(reason)
    }
    return origOn(event, wrapped, ...rest)
  }
  return origOn(event, listener, ...rest)
}

// VS Code children (pty host, extension host, ...) inherit this preload but
// are managed by the worker, not by the plugin process. Only the worker
// itself should self-destruct when the plugin process disappears.
if (process.argv[1]?.endsWith('/coderaft/worker.mjs') || process.argv[1]?.endsWith('\\coderaft\\worker.mjs')) {
  const watchParent = setInterval(() => {
    // ppid becomes 1 (or 0 on some platforms) once the real parent is gone.
    if (process.ppid <= 1) {
      clearInterval(watchParent)
      process.exit(0)
    }
  }, 5000)
  watchParent.unref?.()
}

function logThrottled(reason) {
  const now = Date.now()
  if (now - lastLogAt > 10_000) {
    const note = suppressed > 0
      ? ` (+${suppressed} more suppressed)`
      : ''
    suppressed = 0
    lastLogAt = now
    console.error(`[coderaft-preload] swallowed benign unhandledRejection: ${reason?.name ?? ''}${reason?.name ? ': ' : ''}${reason?.message ?? String(reason)}${note}`)
  }
  else {
    suppressed += 1
  }
}

function isVsCodeCancellation(reason) {
  return reason?.name === 'CancellationError'
    || reason?.message === 'Canceled'
    || String(reason) === 'Canceled'
}
