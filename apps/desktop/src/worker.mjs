import { createDesktopHost } from './host.mjs'
import { openLocalRunner } from './local-command.mjs'
import { withResource } from '@ih-neo/local-session'
import { publicFailure } from './records.mjs'

let host, closing, transport, diagnostic
const browsers = new Map()
function openAuthorization(id, url, signal) {
  signal.throwIfAborted()
  const opened = Promise.withResolvers()
  const cancel = () => opened.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  browsers.set(id, opened)
  send({ openMcp: id, url })
  return opened.promise.finally(() => {
    signal.removeEventListener('abort', cancel)
    browsers.delete(id)
  })
}
function send(message) {
  if (process.connected) process.send(message, () => {})
}
async function shutdown() {
  if (!closing)
    closing = withResource({ close: async () => transport?.closeSystemFetch() }, async () =>
      (await host)?.close(),
    )
  return closing
}
process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return
  try {
    if (msg.kind === 'mcp/browser-result') {
      const active = browsers.get(msg.request)
      if (msg.opened === true) active?.resolve()
      else active?.reject(Error('Browser unavailable'))
      return
    }
    if (msg.kind === 'discard-diagnostic') {
      if (diagnostic?.id === msg.request) diagnostic.controller.abort()
      return
    }
    if (msg.kind === 'init') {
      if (host) throw Error('Host already initialized')
      host = createDesktopHost(
        { ...msg.config, openLocalRunner },
        (notice) => send({ event: notice }),
        (module) => {
          transport = module
        },
      )
      await host
      send({ id: msg.id, ok: true })
      return
    }
    if (msg.kind === 'shutdown') {
      await shutdown()
      send({ id: msg.id, ok: true })
      process.disconnect()
      return
    }
    if (!host) throw Error('Host unavailable')
    if (msg.kind === 'diagnostics/read') {
      diagnostic?.controller.abort()
      const work = { id: msg.id, controller: new AbortController() }
      diagnostic = work
      try {
        const value = await (await host).request(msg.kind, msg.params, work.controller.signal)
        send({ id: msg.id, ok: true, value })
      } finally {
        if (diagnostic === work) diagnostic = undefined
      }
      return
    }
    const params =
      msg.kind === 'services/login'
        ? { ...msg.params, openExternal: (url, signal) => openAuthorization(msg.id, url, signal) }
        : msg.params
    const value = await (await host).request(msg.kind, params)
    send({ id: msg.id, ok: true, value })
  } catch (cause) {
    send({ id: msg.id, ok: false, error: publicFailure(cause) })
    if (msg.kind === 'shutdown' && process.connected) {
      process.exitCode = 1
      process.disconnect()
    }
  }
})
process.on('disconnect', () => {
  void shutdown().catch(() => {
    process.exitCode = 1
  })
})
