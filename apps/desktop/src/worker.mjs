import { createDesktopHost } from './host.mjs'
import { openLocalRunner } from './local-command.mjs'
import { withResource } from '@ih-neo/local-session'
import { publicFailure } from './records.mjs'

function openAuthorization(state, id, url, signal) {
  signal.throwIfAborted()
  if (state.closing || state.browsers.has(id)) throw Error('Browser unavailable')
  const opened = Promise.withResolvers()
  const cancel = () => opened.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  state.browsers.set(id, opened)
  state.send({ openMcp: id, url })
  return opened.promise.finally(() => {
    signal.removeEventListener('abort', cancel)
    state.browsers.delete(id)
  })
}
async function request(state, { kind, id, params }) {
  if (kind === 'diagnostics/read') {
    state.diagnostic?.controller.abort()
    const work = { id, controller: new AbortController() }
    state.diagnostic = work
    try {
      return await (await state.host).request(kind, params, work.controller.signal)
    } finally {
      if (state.diagnostic === work) state.diagnostic = undefined
    }
  }
  if (kind === 'services/login')
    params = { ...params, openExternal: (url, signal) => openAuthorization(state, id, url, signal) }
  // Routes to the workspace host that owns this channel's runtime and pending
  // prompts; the host accepts only a still-pending requestId and sessionId.
  if (kind === 'computer-use/pending' || kind === 'computer-use/answer')
    return (await state.host).request(kind, params)
  return (await state.host).request(kind, params)
}

function closeHost(state) {
  if (!state.closing) {
    state.closing = state.host.then((host) => host.close())
    state.diagnostic?.controller.abort()
    for (const opened of state.browsers.values()) opened.reject(Error('Browser unavailable'))
  }
  return state.closing
}
async function closeAll(items, close) {
  const results = await Promise.allSettled(Array.from(items.values(), async (item) => close(item)))
  items.clear()
  const failure = results.find((r) => r.status === 'rejected')
  if (failure) throw failure.reason
}

export function startDesktopWorker(ipc, createHost) {
  const channels = new Map()
  // Several hosts can load the same HTTP module, even across successive windows.
  const transports = new Set()
  let closing, multiplexed
  function shutdownAll() {
    return (closing ??= withResource(
      { close: () => closeAll(transports, (module) => module.closeSystemFetch()) },
      () => closeAll(channels, closeHost),
    ))
  }
  ipc.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object' || closing) return
    const { channel, kind, id } = msg
    const tagged = channel !== undefined
    if (tagged && (typeof channel !== 'string' || !channel)) return
    const state = channels.get(channel)
    if (kind === 'mcp/browser-result') {
      const active = state?.browsers.get(msg.request)
      if (msg.opened === true) active?.resolve()
      else active?.reject(Error('Browser unavailable'))
      return
    }
    if (kind === 'discard-diagnostic') {
      const work = state?.diagnostic
      if (work && work.id === msg.request) work.controller.abort()
      return
    }
    function send(message) {
      if (ipc.connected) ipc.send(tagged ? { ...message, channel } : message, () => {})
    }
    // The packaged audit client uses one untagged host and exits on shutdown.
    const stop = !tagged && (kind === 'shutdown-all' || (kind === 'shutdown' && !multiplexed))
    try {
      if (stop) {
        await shutdownAll()
        if (id !== undefined) send({ id, ok: true })
        return
      }
      if (kind === 'shutdown-all' || (multiplexed !== undefined && multiplexed !== tagged))
        throw Error('Host unavailable')
      if (kind === 'init') {
        if (state) throw Error('Host already initialized')
        multiplexed = tagged
        const host = createHost(
          { ...msg.config, openLocalRunner },
          (notice) => send({ event: notice }),
          (module) => {
            transports.add(module)
          },
        )
        channels.set(channel, { host, send, browsers: new Map() })
        await host
        send({ id, ok: true })
        return
      }
      if (kind === 'shutdown') {
        try {
          if (state) await closeHost(state)
        } finally {
          channels.delete(channel)
        }
        send({ id, ok: true })
        return
      }
      if (!state || state.closing) throw Error('Host unavailable')
      const value = await request(state, msg)
      send({ id, ok: true, value })
    } catch (cause) {
      if (id !== undefined) send({ id, ok: false, error: publicFailure(cause) })
      if (stop) ipc.exitCode = 1
    } finally {
      if (stop && ipc.connected) ipc.disconnect()
    }
  })
  ipc.once('disconnect', () => {
    void shutdownAll().catch(() => {
      ipc.exitCode = 1
    })
  })
}

if (import.meta.main) startDesktopWorker(process, createDesktopHost)
