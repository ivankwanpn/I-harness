import { createServer } from 'node:http'
import { localFailure } from '@ih-neo/local-session'

const unavailable = () =>
  localFailure('MCP_LOGIN_UNAVAILABLE', '無法開啟本機登入回呼。請核對註冊的網址及連接埠。')

// Only a fixed loopback redirect registered with a public client is supported.
// The code and state go directly to the authorization flow in the worker.
export async function waitForMcpLogin(authorization, redirectUri, signal, openExternal) {
  signal.throwIfAborted()
  const callback = URL.parse(redirectUri),
    url = URL.parse(authorization)
  if (
    !callback ||
    callback.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(callback.hostname) ||
    !callback.port ||
    callback.search ||
    callback.hash ||
    callback.username ||
    callback.password ||
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !url.searchParams.get('state') ||
    url.searchParams.get('redirect_uri') !== redirectUri ||
    typeof openExternal !== 'function'
  )
    throw unavailable()
  const done = Promise.withResolvers()
  done.promise.catch(() => {})
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/plain; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.setHeader('referrer-policy', 'no-referrer')
    res.setHeader('content-security-policy', "default-src 'none'")
    res.setHeader('connection', 'close')
    const target = URL.parse(req.url, callback.origin)
    if (
      req.method !== 'GET' ||
      req.headers.host !== callback.host ||
      !req.url?.startsWith(callback.pathname + '?') ||
      target?.origin !== callback.origin ||
      target.pathname !== callback.pathname ||
      target.searchParams.get('state') !== url.searchParams.get('state')
    ) {
      res.writeHead(404).end()
      return
    }
    res.end('Return to I-Harness. You may close this window.', () => done.resolve(target.href))
  })
  const cancel = () => done.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    await new Promise((resolve, reject) => {
      server.once('error', () => reject(unavailable()))
      server.listen(
        { host: callback.hostname.replace(/[\[\]]/g, ''), port: Number(callback.port), exclusive: true },
        resolve,
      )
    })
    signal.throwIfAborted()
    await openExternal(url.href, signal)
    return await done.promise
  } finally {
    signal.removeEventListener('abort', cancel)
    if (server.listening)
      await new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
  }
}
