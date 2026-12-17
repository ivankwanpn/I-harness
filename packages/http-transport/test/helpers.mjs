import { createServer } from 'node:http'
import { connect as netConnect } from 'node:net'
import { once } from 'node:events'

export async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

export async function closeServer(server, sockets = []) {
  for (const socket of sockets) socket.destroy()
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(() => resolve()))
}

export async function startTarget(handler) {
  const requests = []
  const server = createServer((req, res) => {
    requests.push({ url: req.url, method: req.method, headers: req.headers })
    if (handler) return handler(req, res)
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' })
    res.end('direct-ok')
  })
  const port = await listen(server)
  return { server, port, requests, url: 'http://127.0.0.1:' + port, close: () => closeServer(server) }
}

/** Minimal HTTP CONNECT tunnel good enough for a loopback-only proxy test. */
export async function startTunnelProxy(targetPort) {
  const hits = []
  const sockets = new Set()
  const server = createServer((req, res) => {
    hits.push({ type: 'request', url: req.url })
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' })
    res.end('proxied-request')
  })
  server.on('connect', (req, clientSocket, head) => {
    hits.push({ type: 'connect', url: req.url })
    sockets.add(clientSocket)
    const upstream = netConnect(targetPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    sockets.add(upstream)
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
    upstream.on('close', () => sockets.delete(upstream))
    clientSocket.on('close', () => sockets.delete(clientSocket))
  })
  const port = await listen(server)
  return { server, port, hits, url: 'http://127.0.0.1:' + port, close: () => closeServer(server, sockets) }
}

export async function closedPort() {
  const probe = createServer()
  const port = await listen(probe)
  await closeServer(probe)
  return port
}

export function recordingFetch(handler) {
  const original = globalThis.fetch
  const calls = []
  const fetch = async (input, init) => {
    calls.push({ input, init })
    if (handler) return handler(input, init)
    return new Response('stub-ok', { status: 200 })
  }
  globalThis.fetch = fetch
  return {
    calls,
    restore() {
      if (globalThis.fetch === fetch) globalThis.fetch = original
    },
  }
}
