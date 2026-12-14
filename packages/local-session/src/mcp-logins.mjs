import { randomUUID } from 'node:crypto'
import { prepareMcpLogin } from '@ih-neo/mcp-authorization'
import { connectionEndpoint } from './service-profiles.mjs'
import { localFailure } from './resource.mjs'

const expired = () => localFailure('MCP_LOGIN_CLOSED', '請重新核對本次 MCP 登入。')
const changed = () => localFailure('SERVICE_PROFILES_CHANGED', '服務設定已變更，請重新核對。')
const failed = () =>
  localFailure('MCP_LOGIN_FAILED', '未能完成 MCP 登入。請核對伺服器、公開客戶端與回呼網址。')

// Approval, the private browser transaction and the live service are three
// separate lifetimes. No grant, callback or user credential enters a journal.
export function mcpLogins(profiles, connect) {
  const pending = new Map()
  let closed = false
  async function selected(spec, signal) {
    signal.throwIfAborted()
    const list = await profiles.read()
    const row = list.profiles.find((p) => p.id === spec.profileId)
    if (list.revision !== spec.revision || row?.kind !== 'mcp' || row.transport !== 'http') throw changed()
    signal.throwIfAborted()
    return connectionEndpoint(row, { endpoint: spec.endpoint })
  }
  function dispose(entry) {
    pending.delete(entry.ticket)
    entry.signal.removeEventListener('abort', entry.close)
    entry.attempt?.dispose()
  }
  async function prepare(sessionId, p, scope) {
    if (closed) throw expired()
    const { profileId, revision, endpoint, registration, allowRefresh = false } = p
    if (typeof allowRefresh !== 'boolean') throw failed()
    const spec = structuredClone({ profileId, revision, endpoint, registration, allowRefresh })
    // The host handles a fixed public loopback callback registered with this issuer.
    const callback = URL.parse(spec.registration?.redirectUri ?? '')
    if (
      !callback ||
      callback.protocol !== 'http:' ||
      !['127.0.0.1', '[::1]'].includes(callback.hostname) ||
      !callback.port ||
      callback.username ||
      callback.password ||
      callback.hash ||
      callback.search
    )
      throw failed()
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, scope, AbortSignal.timeout(10 * 60 * 1000)])
    const entry = { sessionId, ticket: randomUUID(), spec, signal, controller }
    entry.close = () => dispose(entry)
    signal.throwIfAborted()
    signal.addEventListener('abort', entry.close, { once: true })
    pending.set(entry.ticket, entry)
    try {
      const address = await selected(spec, signal)
      const login = await prepareMcpLogin(
        { endpoint: address, registration: spec.registration, allowRefresh: spec.allowRefresh },
        {
          fetch: (url, init) => fetch(url, { ...init, redirect: 'error', credentials: 'omit' }),
        },
        signal,
      )
      entry.attempt = login
      await selected(spec, signal)
      const { issuer, clientId, redirectUri, authorizationEndpoint, tokenEndpoint, scopes } = login.approval
      return {
        ticket: entry.ticket,
        approval: {
          issuer,
          clientId,
          redirectUri,
          authorizationEndpoint,
          tokenEndpoint,
          scopes,
          ...(login.approval.allowRefresh && { allowRefresh: true }),
        },
      }
    } catch (err) {
      dispose(entry)
      if (err?.code === 'SERVICE_PROFILES_CHANGED' || err?.code === 'SERVICE_ACCESS_INVALID') throw err
      throw signal.aborted ? expired() : failed()
    }
  }
  async function login(sessionId, ticket, openAndWait) {
    const e = pending.get(ticket)
    if (!e?.attempt || e.sessionId !== sessionId || e.running || typeof openAndWait !== 'function')
      throw expired()
    const { spec, signal } = e
    e.running = true
    const done = Promise.withResolvers()
    e.done = done.promise
    let grant, browser
    try {
      const address = await selected(spec, signal)
      grant = await e.attempt.login((url, callback, active) => {
        browser = Promise.resolve(openAndWait(url, callback, active))
        return browser
      }, signal)
      signal.throwIfAborted()
      if (grant.endpoint !== address || (await selected(spec, signal)) !== address) throw changed()
      const result = await connect(
        sessionId,
        spec.profileId,
        spec.revision,
        { endpoint: address },
        grant,
        signal,
      )
      grant = undefined
      return result
    } catch (err) {
      if (
        ['SERVICE_PROFILES_CHANGED', 'SERVICE_RECONNECT_REQUIRED', 'MCP_CLEANUP_UNCONFIRMED'].includes(
          err?.code,
        )
      )
        throw err
      throw signal.aborted ? expired() : failed()
    } finally {
      grant?.dispose()
      dispose(e)
      await browser?.catch(() => {})
      done.resolve()
    }
  }
  async function cancel(sessionId, ticket) {
    const e = pending.get(ticket)
    if (!e || sessionId !== e.sessionId) return false
    e.controller.abort()
    await e.done
    return true
  }
  async function close() {
    closed = true
    await Promise.all([...pending.values()].map((e) => cancel(e.sessionId, e.ticket)))
  }
  return { prepare, login, cancel, close }
}
