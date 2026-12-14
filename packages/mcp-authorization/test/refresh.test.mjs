import { getEventListeners } from 'node:events'
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prepareMcpLogin } from '@ih-neo/mcp-authorization'
import { callback, client, endpoint, refuses, rejected, reply, resource, server } from './fixtures.mjs'

const tokenUrl = server.token_endpoint + '?tenant=one'
const initial = {
  token_type: 'Bearer', access_token: 'synthetic-private-first', expires_in: 10,
  refresh_token: 'synthetic-private-A /+&=%',
}
const next = {
  token_type: 'bearer', access_token: 'synthetic-private-second', expires_in: 5,
  refresh_token: 'synthetic-private-B',
}
const active = () => new AbortController().signal
const refreshForm = (init) => Object.fromEntries(new URLSearchParams(init.body))
const expired = 11000
let clock
beforeEach(() => { clock = vi.spyOn(Date, 'now').mockReturnValue(1000) })
afterEach(() => { clock.mockRestore() })

async function signIn({
  selection = { allowRefresh: true },
  scopes = ['catalogue'],
  first = initial,
  renew = () => reply(tokenUrl, next),
} = {}) {
  const calls = []
  const parent = new AbortController()
  const login = new AbortController()
  const input = { endpoint, registration: { ...client }, ...selection }
  const host = {
    async fetch(url, init) {
      calls.push({ url, init })
      if (url === 'https://docs.example/.well-known/oauth-protected-resource/tenant/mcp')
        return reply(url, { ...resource, scopes_supported: scopes })
      if (url === 'https://auth.example/.well-known/oauth-authorization-server/tenant')
        return reply(url, {
          ...server, token_endpoint: tokenUrl, grant_types_supported: ['authorization_code', 'refresh_token'],
          scopes_supported: ['catalogue', 'offline_access'],
        })
      if (url !== tokenUrl) throw new Error('unexpected synthetic destination')
      return calls.length === 3 ? reply(url, first) : renew(init)
    },
  }
  const preparing = prepareMcpLogin(input, host, parent.signal)
  input.allowRefresh = !input.allowRefresh
  input.registration.clientId = 'changed'
  host.fetch = async () => { throw new Error('changed') }
  const attempt = await preparing
  let requested
  const grant = await attempt.login(async (url) => {
    requested = new URL(url).searchParams
    return callback(url)
  }, login.signal)
  attempt.dispose()
  parent.abort()
  login.abort()
  return { grant, approval: attempt.approval, calls, requested }
}

describe('operator-approved renewal of one login', () => {
  it.each([1, 'true', {}, null, undefined])('rejects non-boolean consent before discovery %#', async (allowRefresh) => {
    const fetch = vi.fn()
    await rejected(prepareMcpLogin({ endpoint, registration: client, allowRefresh }, { fetch }), 'INVALID_SELECTION')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([{}, { allowRefresh: false }])('keeps expiry final without explicit consent %#', async (selection) => {
    const { grant, calls, approval } = await signIn({ selection })
    expect(approval).not.toHaveProperty('allowRefresh')
    expect(await grant.authorizationForRequest(active())).toBe('Bearer ' + initial.access_token)
    clock.mockReturnValue(expired)
    await rejected(grant.authorizationForRequest(active()), 'TOKEN_REJECTED')
    refuses(() => grant.getAuthorization(active()), 'TOKEN_REJECTED')
    expect(calls).toHaveLength(3)
    grant.dispose()
  })

  it('keeps the login usable if the server issues no refresh token or reports no expiry', async () => {
    const { refresh_token, ...noRefresh } = initial
    const { expires_in, ...noExpiry } = initial
    const first = await signIn({ first: noRefresh })
    const second = await signIn({ first: noExpiry })
    clock.mockReturnValue(expired)
    await rejected(first.grant.authorizationForRequest(active()), 'TOKEN_REJECTED')
    expect(await second.grant.authorizationForRequest(active())).toBe('Bearer ' + initial.access_token)
    for (const { grant, calls } of [first, second]) {
      expect(calls).toHaveLength(3)
      grant.dispose()
    }
  })

  it('renews only at local expiry, using the approved endpoint, client, resource and latest rotation', async () => {
    const selected = 'HTTPS://DOCS.EXAMPLE:443/tenant/mcp'
    const { grant, approval, calls, requested } = await signIn({
      selection: { endpoint: selected, allowRefresh: true },
      scopes: ['catalogue', 'offline_access', 'labels'],
      renew() {
        clock.mockReturnValue(Date.now() + 500)
        return reply(tokenUrl, { ...next, scope: 'labels catalogue' })
      },
    })
    expect(approval.allowRefresh).toBe(true)
    expect(Object.isFrozen(approval)).toBe(true)
    expect(grant.endpoint).toBe(selected)
    expect(requested.get('resource')).toBe(endpoint)
    expect(approval.scopes).toEqual(['catalogue', 'labels'])
    expect(requested.get('scope')).toBe('catalogue labels')
    expect(refreshForm(calls[2].init)).not.toHaveProperty('scope')
    const { getAuthorization, authorizationForRequest } = grant
    clock.mockReturnValue(expired - 1)
    expect(await authorizationForRequest(active())).toBe('Bearer ' + initial.access_token)
    clock.mockReturnValue(expired)
    refuses(() => getAuthorization(active()), 'TOKEN_REJECTED')
    await rejected(authorizationForRequest(AbortSignal.abort('synthetic-private-reason')), 'CANCELLED')
    await rejected(authorizationForRequest({}), 'INVALID_SELECTION')
    expect(calls).toHaveLength(3)
    expect(await authorizationForRequest(active())).toBe('Bearer ' + next.access_token)
    expect(getAuthorization(active())).toBe('Bearer ' + next.access_token)
    expect(inspect([grant, approval], { showHidden: true })).not.toContain('synthetic-private')
    expect(JSON.stringify(grant)).toBe(JSON.stringify({ endpoint: selected }))
    clock.mockReturnValue(expired + 4999)
    expect(await authorizationForRequest(active())).toBe('Bearer ' + next.access_token)
    expect(calls).toHaveLength(4)
    clock.mockReturnValue(expired + 5000)
    await authorizationForRequest(active())
    expect(calls).toHaveLength(5)
    for (const [index, { url, init }] of calls.slice(3).entries()) {
      expect(url).toBe(tokenUrl)
      expect(init).toMatchObject({
        method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
      })
      expect(Object.fromEntries(new Headers(init.headers))).toEqual({
        accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded',
      })
      expect(refreshForm(init)).toEqual({
        grant_type: 'refresh_token', refresh_token: index ? next.refresh_token : initial.refresh_token,
        resource: endpoint, client_id: client.clientId,
      })
      expect(getEventListeners(init.signal, 'abort')).toHaveLength(0)
    }
    grant.dispose()
    await rejected(authorizationForRequest(active()), 'DISPOSED')
  })

  it('retains the original grant when a successful response omits scope and the replacement token', async () => {
    const { refresh_token, ...replyWithoutRotation } = next
    const { grant, calls, requested } = await signIn({
      scopes: [], first: { ...initial, scope: 'read' }, renew: () => reply(tokenUrl, replyWithoutRotation),
    })
    expect(requested.has('scope')).toBe(false)
    for (const now of [expired, expired + 5000]) {
      clock.mockReturnValue(now)
      expect(await grant.authorizationForRequest(active())).toBe('Bearer ' + next.access_token)
      expect(refreshForm(calls.at(-1).init).refresh_token).toBe(initial.refresh_token)
    }
    expect(calls).toHaveLength(5)
    grant.dispose()
  })
})

describe('concurrent requests and connection lifetime', () => {
  it.each([0, 1])('shares one exchange when waiter %i cancels independently', async (cancelled) => {
    const started = Promise.withResolvers()
    const result = Promise.withResolvers()
    const { grant, calls } = await signIn({
      renew({ signal }) { started.resolve(signal); return result.promise },
    })
    clock.mockReturnValue(expired)
    const controllers = [new AbortController(), new AbortController()]
    const pending = controllers.map(({ signal }) => grant.authorizationForRequest(signal))
    const shared = await started.promise
    refuses(() => grant.getAuthorization(active()), 'TOKEN_REJECTED')
    controllers[cancelled].abort('synthetic-private-reason')
    await rejected(pending[cancelled], 'CANCELLED')
    expect(shared.aborted).toBe(false)
    const follower = grant.authorizationForRequest(active())
    result.resolve(reply(tokenUrl, next))
    for (const request of [pending[1 - cancelled], follower])
      expect(await request).toBe('Bearer ' + next.access_token)
    expect(calls).toHaveLength(4)
    for (const { signal } of controllers) expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    expect(getEventListeners(shared, 'abort')).toHaveLength(0)
    grant.dispose()
  })

  it.each(['cancel', 'dispose'])('interrupts a stalled exchange on %s and drops the late body', async (action) => {
    const started = Promise.withResolvers()
    const result = Promise.withResolvers()
    const { grant, calls } = await signIn({
      renew({ signal }) { started.resolve(signal); return result.promise },
    })
    const other = await signIn({ first: { ...initial, access_token: 'synthetic-private-other' } })
    clock.mockReturnValue(expired)
    const controllers = [new AbortController(), new AbortController()]
    const pending = controllers.map(({ signal }) => grant.authorizationForRequest(signal))
    const shared = await started.promise
    if (action === 'cancel') {
      for (const controller of controllers) controller.abort('synthetic-private-reason')
    } else {
      grant.dispose()
      grant.dispose()
      expect(shared.aborted).toBe(true)
    }
    await Promise.all(pending.map((item) => rejected(item, action === 'cancel' ? 'CANCELLED' : 'DISPOSED')))
    expect(shared.aborted).toBe(true)
    expect(shared.reason).not.toBe('synthetic-private-reason')
    for (const { signal } of controllers) expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    const discarded = Promise.withResolvers()
    result.resolve(reply(tokenUrl, new ReadableStream({ cancel: () => discarded.resolve() })))
    await discarded.promise
    const error = action === 'cancel' ? 'TOKEN_REJECTED' : 'DISPOSED'
    await rejected(grant.authorizationForRequest(active()), error)
    refuses(() => grant.getAuthorization(active()), error)
    expect(calls).toHaveLength(4)
    expect(await other.grant.authorizationForRequest(active())).toBe('Bearer ' + next.access_token)
    expect(other.calls).toHaveLength(4)
    other.grant.dispose()
    grant.dispose()
  })

  it('cancels the body reader and releases its lock when the connection ends', async () => {
    const reading = Promise.withResolvers()
    const cancel = vi.fn()
    const body = new ReadableStream({ pull: () => reading.resolve(), cancel }, { highWaterMark: 0 })
    const { grant } = await signIn({ renew: () => reply(tokenUrl, body) })
    clock.mockReturnValue(expired)
    const pending = grant.authorizationForRequest(active())
    await reading.promise
    grant.dispose()
    await rejected(pending, 'DISPOSED')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(body.locked).toBe(false)
  })

  it.each(['cancel', 'dispose'])('does not dispatch a pending exchange after immediate %s', async (action) => {
    const { grant, calls } = await signIn()
    clock.mockReturnValue(expired)
    const controller = new AbortController()
    const pending = grant.authorizationForRequest(controller.signal)
    if (action === 'dispose') grant.dispose()
    else controller.abort()
    await rejected(pending, action === 'dispose' ? 'DISPOSED' : 'CANCELLED')
    expect(calls).toHaveLength(3)
    if (action === 'cancel') {
      expect(await grant.authorizationForRequest(active())).toBe('Bearer ' + next.access_token)
      expect(calls).toHaveLength(4)
    }
    grant.dispose()
  })
})

describe('renewal response boundaries', () => {
  it.each([
    ['rejected grant', () => reply(tokenUrl, { error: 'invalid_grant', error_description: 'synthetic-private-detail' }, 400)],
    ['temporary failure', () => reply(tokenUrl, 'synthetic-private-detail', 503)],
    ['wrong destination', () => reply(server.token_endpoint, next)],
    ['redirect', () => reply(tokenUrl, next, 200, true)],
    ['bad JSON', () => reply(tokenUrl, 'synthetic-private-detail')],
    ['oversize response', () => reply(tokenUrl, ' '.repeat(1024 * 1024) + JSON.stringify(next))],
    ['host error', (init) => { throw new Error('synthetic-private-detail' + init.body) }],
    ['ambiguous result', () => reply(tokenUrl, { ...next, error: 'invalid_grant' })],
    ['other resource', () => reply(tokenUrl, { ...next, resource: endpoint + '/other' })],
    ['other issuer', () => reply(tokenUrl, { ...next, iss: client.issuer + '/' })],
    ['other client', () => reply(tokenUrl, { ...next, client_id: 'writer' })],
    ['added scope', () => reply(tokenUrl, { ...next, scope: 'catalogue admin' })],
    ['wrong token type', () => reply(tokenUrl, { ...next, token_type: 'other' })],
    ['malformed bearer', () => reply(tokenUrl, { ...next, access_token: 'synthetic-private-\nvalue' })],
    ['invalid rotation', () => reply(tokenUrl, { ...next, refresh_token: '' })],
    ['invalid lifetime', () => reply(tokenUrl, { ...next, expires_in: 0 })],
    ['overflow', () => reply(tokenUrl, { ...next, expires_in: Number.MAX_SAFE_INTEGER })],
    ['expired in transit', () => { clock.mockReturnValue(expired + 5000); return reply(tokenUrl, next) }],
  ])('refuses %s for all waiters without retry or private details', async (_, renew) => {
    const { grant, calls } = await signIn({ renew })
    clock.mockReturnValue(expired)
    const signal = active()
    await Promise.all([
      rejected(grant.authorizationForRequest(signal), 'TOKEN_REJECTED'),
      rejected(grant.authorizationForRequest(signal), 'TOKEN_REJECTED'),
    ])
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    await rejected(grant.authorizationForRequest(signal), 'TOKEN_REJECTED')
    refuses(() => grant.getAuthorization(signal), 'TOKEN_REJECTED')
    expect(calls).toHaveLength(4)
    grant.dispose()
  })

  it.each([
    [initial, 'admin'],
    [{ ...initial, scope: 'read' }, 'read admin'],
    [{ ...initial, scope: 'read labels' }, 'read'],
  ])('pins the originally granted server defaults, even when unspecified %#', async (first, scope) => {
    const { grant, calls } = await signIn({
      scopes: [], first, renew: () => reply(tokenUrl, { ...next, scope }),
    })
    clock.mockReturnValue(expired)
    await rejected(grant.authorizationForRequest(active()), 'TOKEN_REJECTED')
    expect(calls).toHaveLength(4)
    grant.dispose()
  })

  it.each(['', '   ', 'synthetic-private-\rvalue', 42, null])('rejects a malformed optional credential %#', async (value) => {
    await rejected(signIn({ first: { ...initial, refresh_token: value } }), 'TOKEN_REJECTED')
  })
})
