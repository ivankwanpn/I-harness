import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { inspect } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { McpAuthorizationError, prepareMcpLogin } from '@ih-neo/mcp-authorization'
import { callback, client, endpoint, issuer, refuses, rejected, reply, resource, server } from './fixtures.mjs'

const options = { endpoint, registration: client }
const root = 'https://docs.example/.well-known/oauth-protected-resource'
const resourceUrl = root + '/tenant/mcp'
const serverUrl = 'https://auth.example/.well-known/oauth-authorization-server/tenant'
const oidcUrl = 'https://auth.example/.well-known/openid-configuration/tenant'
const tenantUrl = issuer + '/.well-known/openid-configuration'
const tokenUrl = server.token_endpoint
const token = {
  token_type: 'Bearer', access_token: 'synthetic-private-value', expires_in: 60,
  refresh_token: 'synthetic-private-refresh', scope: 'catalogue',
}

function normal(url) {
  if (url === resourceUrl) return reply(url, resource)
  if (url === serverUrl) return reply(url, server)
  if (url === tokenUrl) return reply(url, token)
  throw new Error('unexpected synthetic destination')
}

const prepare = (fetch = async (url) => normal(url), signal) => prepareMcpLogin(options, { fetch }, signal)
const approve = async (url) => callback(url)
const active = () => new AbortController().signal

describe('one explicitly approved MCP login', () => {
  it('pins the registration before discovery and exchanges a single callback only after approval', async () => {
    const parent = new AbortController()
    const login = new AbortController()
    const calls = []
    const docs = new Map([
      [root, { ...resource, extra: 'synthetic-private-extension' }],
      [tenantUrl, { ...server, extra: 'synthetic-private-extension' }],
      [tokenUrl, token],
    ])
    const input = { endpoint, registration: { ...client } }
    const host = {
      async fetch(url, init) {
        calls.push({ url, init })
        return docs.has(url) ? reply(url, docs.get(url)) : reply(url, 'not JSON', 404)
      },
    }
    const preparing = prepareMcpLogin(input, host, parent.signal)
    input.registration.issuer = 'https://other.example'
    input.registration.clientId = 'changed'
    input.registration.redirectUri = 'http://127.0.0.1:12346/return'
    host.fetch = async () => { throw new Error('changed') }
    const attempt = await preparing
    expect(calls.map(({ url }) => url)).toEqual([resourceUrl, root, serverUrl, oidcUrl, tenantUrl])
    expect(Object.keys(attempt).sort()).toEqual(['approval', 'dispose', 'login'])
    expect(attempt.approval).toEqual({
      endpoint, resource: endpoint, ...client, scope: 'catalogue', scopes: ['catalogue'],
      authorizationEndpoint: server.authorization_endpoint, tokenEndpoint: tokenUrl, requiresIssuer: true,
    })
    for (const value of [attempt, attempt.approval, attempt.approval.scopes]) expect(Object.isFrozen(value)).toBe(true)
    for (const { init } of calls) {
      expect(init.method).toBe('GET')
      expect(init.body).toBeUndefined()
      expect(Object.fromEntries(new Headers(init.headers))).toEqual({ accept: 'application/json' })
    }

    const wait = Promise.withResolvers()
    const opened = []
    const openAndWait = (...args) => { opened.push(args); return wait.promise }
    const pending = attempt.login(openAndWait, login.signal)
    await rejected(attempt.login(openAndWait), 'INVALID_STATE')
    expect(opened).toHaveLength(1)
    const [url, redirect, signal] = opened[0]
    expect(redirect).toBe(client.redirectUri)
    expect(signal.aborted).toBe(false)
    expect(url.startsWith(attempt.approval.authorizationEndpoint + '&')).toBe(true)
    const params = new URL(url).searchParams
    expect(params.get('scope')).toBe(attempt.approval.scope)
    expect(params.get('client_id')).toBe(client.clientId)
    expect(params.get('resource')).toBe(endpoint)
    expect(calls).toHaveLength(5)
    wait.resolve(callback(url))
    const grant = await pending
    expect(calls).toHaveLength(6)
    expect(calls.at(-1).url).toBe(attempt.approval.tokenEndpoint)
    const post = calls.at(-1).init
    expect(post.method).toBe('POST')
    expect(new Headers(post.headers).get('content-type')).toBe('application/x-www-form-urlencoded')
    const form = new URLSearchParams(post.body)
    expect(form.get('resource')).toBe(endpoint)
    expect(form.get('code')).toBe('sample+code')
    expect(form.get('redirect_uri')).toBe(redirect)
    expect(createHash('sha256').update(form.get('code_verifier')).digest('base64url') === params.get('code_challenge')).toBe(true)
    for (const { init } of calls) {
      expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' })
      expect(new Headers(init.headers).has('authorization')).toBe(false)
      expect(init.signal).toBe(signal)
    }
    expect(signal.aborted).toBe(true)
    for (const controller of [parent, login]) {
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
      controller.abort('synthetic-private-reason')
    }
    await rejected(attempt.login(openAndWait), 'INVALID_STATE')
    attempt.dispose()
    expect(Object.keys(grant).sort()).toEqual(['authorizationForRequest', 'dispose', 'endpoint', 'getAuthorization'])
    expect(Object.isFrozen(grant)).toBe(true)
    expect(JSON.stringify(grant)).toBe(JSON.stringify({ endpoint }))
    for (const secret of ['synthetic-private', params.get('state'), form.get('code_verifier'), form.get('code')]) {
      expect(inspect([attempt, grant], { showHidden: true }).includes(secret)).toBe(false)
    }
    const { getAuthorization } = grant
    expect(getAuthorization(active())).toBe('Bearer ' + token.access_token)
    refuses(() => getAuthorization(AbortSignal.abort('synthetic-private-reason')), 'CANCELLED')
    expect(getAuthorization(active())).toBe('Bearer ' + token.access_token)
    grant.dispose()
    grant.dispose()
    refuses(() => getAuthorization(active()), 'DISPOSED')
    expect(calls).toHaveLength(6)
  })

  it('omits an unspecified scope and keeps a grant without a lifetime only until disposal', async () => {
    const attempt = await prepare(async (url) => {
      if (url === resourceUrl) return reply(url, { ...resource, scopes_supported: [] })
      if (url === tokenUrl) return reply(url, { access_token: token.access_token, token_type: 'bearer' })
      return normal(url)
    })
    expect(attempt.approval).not.toHaveProperty('scope')
    let requested
    const grant = await attempt.login(async (url) => {
      requested = new URL(url).searchParams.has('scope')
      return callback(url)
    })
    expect(requested).toBe(false)
    expect(grant.getAuthorization(active())).toBe('Bearer ' + token.access_token)
    grant.dispose()
    refuses(() => grant.getAuthorization(active()), 'DISPOSED')
  })

  it('counts exchange time, checks expiry on each request and never refreshes', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      let posts = 0
      const attempt = await prepare(async (url) => {
        if (url === tokenUrl) {
          posts++
          clock.mockReturnValue(3000)
        }
        return normal(url)
      })
      const grant = await attempt.login(approve)
      clock.mockReturnValue(60999)
      expect(grant.getAuthorization(active())).toBe('Bearer ' + token.access_token)
      clock.mockReturnValue(61000)
      refuses(() => grant.getAuthorization(active()), 'TOKEN_REJECTED')
      clock.mockReturnValue(4000)
      refuses(() => grant.getAuthorization(active()), 'DISPOSED')
      expect(posts).toBe(1)
    } finally {
      clock.mockRestore()
    }
  })
})

describe('destination, issuer and approval boundaries', () => {
  it.each([
    { ...options, endpoint: 'http://docs.example/tenant/mcp' },
    { ...options, endpoint: endpoint + '?access_token=synthetic-private-value' },
    { ...options, endpoint: endpoint + '?%73tate=synthetic-private-value' },
    { ...options, registration: { ...client, clientSecret: 'synthetic-private-value' } },
    { ...options, registration: { ...client, issuer: 'http://auth.example' } },
    { ...options, registration: { ...client, redirectUri: 'http://other.example/return' } },
    { ...options, wwwAuthenticate: 'Bearer resource_metadata="https://other.example"' },
  ])('rejects unsupported input before any fetch %#', async (input) => {
    const fetch = vi.fn()
    await rejected(prepareMcpLogin(input, { fetch }), 'INVALID_SELECTION')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('requires an injected fetch and a pre-registered client', async () => {
    await rejected(prepareMcpLogin(options, {}), 'INVALID_SELECTION')
    const fetch = vi.fn()
    await rejected(prepareMcpLogin({ endpoint }, { fetch }), 'INVALID_SELECTION')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    ['another candidate URL', resourceUrl, () => reply(root, resource), 'UNEXPECTED_RESPONSE'],
    ['missing URL', resourceUrl, () => Response.json(resource), 'UNEXPECTED_RESPONSE'],
    ['redirected 404', resourceUrl, (url) => reply(url, {}, 404, true), 'UNEXPECTED_RESPONSE'],
    ['HTTP failure', resourceUrl, (url) => reply(url, 'synthetic-private-detail', 503), 'INVALID_METADATA'],
    ['bad JSON', resourceUrl, (url) => reply(url, 'synthetic-private-detail'), 'INVALID_METADATA'],
    ['different resource', resourceUrl, (url) => reply(url, { ...resource, resource: issuer }), 'RESOURCE_MISMATCH'],
    ['other issuer only', resourceUrl, (url) => reply(url, { ...resource, authorization_servers: [issuer + '/'] }), 'ISSUER_MISMATCH'],
    ['redirect status', serverUrl, (url) => reply(url, {}, 307), 'UNEXPECTED_RESPONSE'],
    ['issuer mismatch', serverUrl, (url) => reply(url, { ...server, issuer: issuer + '/' }), 'ISSUER_MISMATCH'],
    ['external browser', serverUrl, (url) => reply(url, { ...server, authorization_endpoint: 'https://other.example' }), 'ISSUER_MISMATCH'],
    ['external form', serverUrl, (url) => reply(url, { ...server, token_endpoint: 'https://auth.example:8443/token' }), 'ISSUER_MISMATCH'],
    ['insecure form', serverUrl, (url) => reply(url, { ...server, token_endpoint: 'http://auth.example' }), 'INVALID_METADATA'],
    ['private form query', serverUrl, (url) => reply(url, {
      ...server, token_endpoint: tokenUrl + '?client%5Fassertion=synthetic-private-assertion',
    }), 'INVALID_METADATA'],
    ['private browser query', serverUrl, (url) => reply(url, {
      ...server, authorization_endpoint: server.authorization_endpoint + '&ID-Token-Hint=synthetic-private-hint',
    }), 'INVALID_METADATA'],
    ['missing PKCE', serverUrl, (url) => reply(url, { ...server, code_challenge_methods_supported: ['plain'] }), 'UNSUPPORTED_PROVIDER'],
    ['wrong POST target', tokenUrl, () => reply(tokenUrl + '/other', token), 'UNEXPECTED_RESPONSE'],
    ['redirected token', tokenUrl, (url) => reply(url, token, 200, true), 'UNEXPECTED_RESPONSE'],
    ['denied token', tokenUrl, (url) => reply(url, 'synthetic-private-response', 400), 'TOKEN_REJECTED'],
    ['changed scope', tokenUrl, (url) => reply(url, { ...token, scope: 'admin' }), 'TOKEN_REJECTED'],
    ['expired token', tokenUrl, (url) => reply(url, { ...token, expires_in: 0 }), 'TOKEN_REJECTED'],
  ])('stops on %s without retries or disclosing details', async (_, target, makeReply, code) => {
    const calls = []
    const parent = new AbortController()
    const preparing = prepare(async (url) => {
      calls.push(url)
      return url === target ? makeReply(url) : normal(url)
    }, parent.signal)
    await rejected(target === tokenUrl ? (await preparing).login(approve) : preparing, code)
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0)
    const expected = [resourceUrl, serverUrl, tokenUrl]
    expect(calls).toEqual(expected.slice(0, expected.indexOf(target) + 1))
  })

  it.each([
    ['denied', (url) => {
      const denied = new URL(callback(url, { error: 'access_denied', error_description: 'synthetic-private-message' }))
      denied.searchParams.delete('code')
      return denied.href
    }, 'ACCESS_DENIED'],
    ['wrong issuer', (url) => callback(url, { iss: issuer + '/' }), 'ISSUER_MISMATCH'],
    ['wrong state', (url) => callback(url, { state: 'synthetic-private-state' }), 'INVALID_REDIRECT'],
    ['wrong callback', (url) => callback(url).replace('/return?', '/different?'), 'INVALID_REDIRECT'],
    ['host exception', (url) => { throw new Error(url + 'synthetic-private-error') }, 'AUTHORIZATION_FAILED'],
  ])('never sends a form after %s', async (_, redirect, code) => {
    const calls = []
    const attempt = await prepare(async (url) => { calls.push(url); return normal(url) })
    await rejected(attempt.login(redirect), code)
    await expect(attempt.login(approve)).rejects.toBeInstanceOf(McpAuthorizationError)
    expect(calls).toEqual([resourceUrl, serverUrl])
  })

  it('discards host errors even if they impersonate package errors', async () => {
    const attempt = await prepare(async (url, init) => {
      if (url !== tokenUrl) return normal(url)
      const error = new McpAuthorizationError('ACCESS_DENIED')
      error.cause = 'synthetic-private-value' + init.body
      throw error
    })
    await rejected(attempt.login(approve), 'TOKEN_REJECTED')
  })
})

describe('cancellation and bounded response streams', () => {
  it('performs no work for a pre-aborted signal or a declined preparation', async () => {
    const signal = AbortSignal.abort('synthetic-private-reason')
    const fetch = vi.fn()
    const open = vi.fn()
    await rejected(prepare(fetch, signal), 'CANCELLED')
    expect(fetch).not.toHaveBeenCalled()
    const cancelled = await prepare()
    await rejected(cancelled.login(open, signal), 'CANCELLED')
    const declined = await prepare()
    declined.dispose()
    declined.dispose()
    await rejected(declined.login(open), 'DISPOSED')
    expect(open).not.toHaveBeenCalled()
  })

  it.each(['parent', 'login', 'disposal'])('interrupts an uncooperative callback via %s and ignores a late URL', async (when) => {
    const parent = new AbortController()
    const login = new AbortController()
    const wait = Promise.withResolvers()
    const calls = []
    const attempt = await prepare(async (url) => { calls.push(url); return normal(url) }, parent.signal)
    let result
    let interaction
    const pending = attempt.login((url, _, signal) => {
      interaction = signal
      result = callback(url)
      return wait.promise
    }, login.signal)
    if (when === 'disposal') attempt.dispose()
    else (when === 'parent' ? parent : login).abort('synthetic-private-reason')
    await rejected(pending, when === 'disposal' ? 'DISPOSED' : 'CANCELLED')
    expect(interaction.aborted).toBe(true)
    expect(interaction.reason).not.toBe('synthetic-private-reason')
    wait.resolve(result)
    await wait.promise
    expect(calls).toEqual([resourceUrl, serverUrl])
    for (const controller of [parent, login]) expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it.each([resourceUrl, tokenUrl])('interrupts a pending fetch and cancels the late body %#', async (target) => {
    const parent = new AbortController()
    const late = Promise.withResolvers()
    const started = Promise.withResolvers()
    const preparing = prepare(async (url, { signal }) => {
      if (url !== target) return normal(url)
      started.resolve(signal)
      return late.promise
    }, parent.signal)
    const pending = target === resourceUrl ? preparing : (await preparing).login(approve)
    const signal = await started.promise
    parent.abort('synthetic-private-reason')
    await rejected(pending, 'CANCELLED')
    expect(signal.aborted).toBe(true)
    const discarded = Promise.withResolvers()
    late.resolve(reply(target, new ReadableStream({ cancel: () => discarded.resolve() })))
    await discarded.promise
  })

  it('cancels a stalled reader, releases its lock and ignores private cleanup errors', async () => {
    const reading = Promise.withResolvers()
    const cancel = vi.fn(() => Promise.reject(new Error('synthetic-private-cleanup')))
    const stream = new ReadableStream({ pull: () => reading.resolve(), cancel }, { highWaterMark: 0 })
    const attempt = await prepare(async (url) => url === tokenUrl ? reply(url, stream) : normal(url))
    const pending = attempt.login(approve)
    await reading.promise
    attempt.dispose()
    await rejected(pending, 'DISPOSED')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(stream.locked).toBe(false)
  })

  it.each([resourceUrl, serverUrl, tokenUrl])('limits streamed bytes without trusting Content-Length %#', async (target) => {
    const cancel = vi.fn()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024).fill(32))
        controller.enqueue(new Uint8Array([32]))
      },
      cancel,
    })
    const preparing = prepare(async (url) => {
      if (url !== target) return normal(url)
      const response = reply(url, stream)
      response.headers.set('content-length', '1')
      return response
    })
    if (target === tokenUrl) await rejected((await preparing).login(approve), 'TOKEN_REJECTED')
    else await rejected(preparing, 'INVALID_METADATA')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(stream.locked).toBe(false)
  })
})
