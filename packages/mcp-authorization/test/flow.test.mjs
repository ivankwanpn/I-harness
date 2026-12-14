import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { describe, expect, it } from 'vitest'
import { createMcpAuthorization } from '@ih-neo/mcp-authorization'
import { callback, client, endpoint, issuer, ready, refuses, resource, response, server } from './fixtures.mjs'

const success = { token_type: 'Bearer', access_token: 'synthetic-value', expires_in: 600 }

describe('one user-initiated authorization', () => {
  it('binds the selected tenant, registration, challenge, one PKCE exchange and public grant', () => {
    const controller = new AbortController()
    const metadata = 'https://docs.example/custom/metadata'
    const wwwAuthenticate = `Basic realm="a,b", Bearer realm="a, b", resource_metadata="${metadata}", Scope="read labels read"`
    const flow = createMcpAuthorization({ endpoint, wwwAuthenticate }, controller.signal)
    expect(flow.phase).toBe('resource-metadata')
    expect(flow.resourceMetadataUrls).toEqual([metadata])
    expect(flow.acceptResourceMetadata(response(metadata, resource))).toEqual({
      resource: endpoint, endpoint, issuers: resource.authorization_servers, scopes: ['read', 'labels'],
    })
    expect(flow.phase).toBe('client')
    const registration = { ...client }
    const urls = flow.selectClient(registration)
    registration.clientId = 'changed'
    expect(flow.phase).toBe('server-metadata')
    expect(urls).toEqual([
      'https://auth.example/.well-known/oauth-authorization-server/tenant',
      'https://auth.example/.well-known/openid-configuration/tenant',
      'https://auth.example/tenant/.well-known/openid-configuration',
    ])
    const metadataBody = { ...server, scopes_supported: ['openid'], extra: 'untrusted extension' }
    const provider = flow.acceptServerMetadata(response(urls[2], metadataBody))
    metadataBody.token_endpoint = 'https://other.example/token'
    expect(provider).toEqual({
      ...client, resource: endpoint, endpoint, scopes: ['read', 'labels'],
      authorizationEndpoint: server.authorization_endpoint, tokenEndpoint: server.token_endpoint, requiresIssuer: true,
    })
    expect(Object.isFrozen(provider)).toBe(true)
    expect(Object.isFrozen(provider.scopes)).toBe(true)
    expect(flow.phase).toBe('ready')

    const url = new URL(flow.start())
    const params = url.searchParams
    expect(url.origin + url.pathname).toBe('https://auth.example/authorize')
    expect(Object.fromEntries(params)).toEqual({
      tenant: 'one', response_type: 'code', client_id: client.clientId, redirect_uri: client.redirectUri,
      resource: endpoint, scope: 'read labels', code_challenge_method: 'S256',
      state: expect.stringMatching(/^[\w-]{43}$/), code_challenge: expect.stringMatching(/^[\w-]{43}$/),
    })
    expect(flow.phase).toBe('redirect')
    const request = flow.acceptRedirect(callback(url))
    expect(flow.phase).toBe('exchange')
    expect(request.url).toBe(server.token_endpoint)
    expect(request.method).toBe('POST')
    expect(request.headers).toEqual({ Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' })
    const form = Object.fromEntries(new URLSearchParams(request.body))
    expect(form).toEqual({
      grant_type: 'authorization_code', client_id: client.clientId, redirect_uri: client.redirectUri,
      code: 'sample+code', code_verifier: expect.stringMatching(/^[\w-]{43}$/), resource: endpoint,
    })
    expect(createHash('sha256').update(form.code_verifier).digest('base64url')).toBe(params.get('code_challenge'))
    refuses(() => flow.acceptRedirect(callback(url)), 'INVALID_STATE')

    const body = { ...success, scope: 'labels read', refresh_token: 'discarded' }
    const grant = flow.acceptTokenResponse(response(request.url, body))
    expect(grant).toEqual({
      endpoint, resource: endpoint, issuer, clientId: client.clientId, scopes: ['labels', 'read'], expiresIn: 600,
    })
    expect(JSON.stringify([flow, grant])).not.toContain(body.access_token)
    expect(flow.phase).toBe('complete')
    expect(flow.signal.aborted).toBe(true)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    refuses(() => flow.acceptTokenResponse(response(request.url, body)), 'INVALID_STATE')
    flow.dispose()
    expect(flow.phase).toBe('complete')
  })

  it('starts over with a new verifier and state, discarding late and repeated callbacks', () => {
    const first = ready()
    const original = new URL(first.start())
    first.dispose()
    first.dispose()
    expect(first.signal.aborted).toBe(true)
    refuses(() => first.acceptRedirect(callback(original)), 'DISPOSED')

    const second = ready()
    const next = new URL(second.start())
    for (const key of ['state', 'code_challenge']) expect(next.searchParams.get(key)).not.toBe(original.searchParams.get(key))
    refuses(() => second.acceptRedirect(callback(original)), 'INVALID_REDIRECT')
    expect(second.phase).toBe('failed')
    refuses(() => second.acceptRedirect(callback(next)), 'INVALID_STATE')
  })

  it('reopens on another endpoint while the cancelled exchange is still in flight at the same issuer', async () => {
    const old = ready()
    const pending = old.acceptRedirect(callback(old.start()))
    const late = Promise.withResolvers()
    const oldResult = late.promise.then(old.acceptTokenResponse)
    old.dispose()

    const replacement = 'https://docs.example/second/mcp'
    const flow = createMcpAuthorization({ endpoint: replacement })
    const doc = { ...resource, resource: replacement, scopes_supported: ['second:read'] }
    flow.acceptResourceMetadata(response(flow.resourceMetadataUrls[0], doc))
    const urls = flow.selectClient(client)
    flow.acceptServerMetadata(response(urls[0], server))
    const request = flow.acceptRedirect(callback(flow.start()))
    expect(request.url).toBe(pending.url)
    expect(new URLSearchParams(request.body).get('resource')).toBe(replacement)
    late.resolve(response(pending.url, success))
    await expect(oldResult).rejects.toMatchObject({ code: 'DISPOSED' })
    expect(flow.phase).toBe('exchange')
    const grant = flow.acceptTokenResponse(response(request.url, { ...success, access_token: 'second-value' }))
    expect(grant).toMatchObject({ endpoint: replacement, resource: replacement, scopes: ['second:read'] })
    expect(flow.phase).toBe('complete')
  })

  it('cancels before creation, while awaiting the browser, and after handing off the exchange', () => {
    refuses(() => createMcpAuthorization({ endpoint }, AbortSignal.abort('private reason')), 'CANCELLED')
    for (const exchange of [false, true]) {
      const parent = new AbortController()
      const flow = ready(parent.signal)
      const url = callback(flow.start())
      if (exchange) flow.acceptRedirect(url)
      expect(getEventListeners(parent.signal, 'abort')).toHaveLength(1)
      parent.abort('private reason')
      expect(flow.signal.aborted).toBe(true)
      expect(flow.phase).toBe('cancelled')
      expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0)
      refuses(() => flow.acceptRedirect(url), 'CANCELLED')
      refuses(() => flow.acceptTokenResponse(response(server.token_endpoint, success)), 'CANCELLED')
      flow.dispose()
    }
  })

  it('does not permit out-of-order operations or starting again during an attempt', () => {
    const parent = new AbortController()
    const flow = createMcpAuthorization({ endpoint }, parent.signal)
    refuses(() => flow.start(), 'INVALID_STATE')
    refuses(() => flow.selectClient(client), 'INVALID_STATE')
    expect(flow.phase).toBe('resource-metadata')
    flow.dispose()
    expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0)
    const active = ready()
    active.start()
    refuses(() => active.start(), 'INVALID_STATE')
    active.dispose()
  })
})

describe('authorization response validation', () => {
  it('accepts a missing iss only if support was not advertised', () => {
    const { authorization_response_iss_parameter_supported, ...metadata } = server
    const flow = ready(undefined, metadata)
    const url = new URL(callback(flow.start()))
    url.searchParams.delete('iss')
    const request = flow.acceptRedirect(url.href)
    const grant = flow.acceptTokenResponse(response(request.url, success))
    expect(grant.scopes).toEqual(['catalogue'])
  })

  it.each([
    ['denial', { error: 'access_denied' }, 'ACCESS_DENIED'],
    ['denial from the wrong issuer', { error: 'access_denied', iss: issuer + '/' }, 'ISSUER_MISMATCH'],
    ['unexpected error', { error: 'unavailable' }, 'AUTHORIZATION_FAILED'],
    ['missing issuer', { iss: null }, 'ISSUER_MISMATCH'],
    ['different issuer case', { iss: 'https://AUTH.example/tenant' }, 'ISSUER_MISMATCH'],
    ['missing state', { state: null }, 'INVALID_REDIRECT'],
    ['blank code', { code: '' }, 'INVALID_REDIRECT'],
    ['implicit response', { access_token: 'discarded' }, 'INVALID_REDIRECT'],
  ])('ends the attempt on %s without echoing input', (_, fields, code) => {
    const flow = ready()
    const url = new URL(callback(flow.start(), fields))
    if (fields.error) {
      url.searchParams.delete('code')
      url.searchParams.set('error_description', 'synthetic detail')
    }
    for (const [key, value] of Object.entries(fields)) if (value === null) url.searchParams.delete(key)
    refuses(() => flow.acceptRedirect(url.href), code)
    expect(flow.phase).toBe(code === 'ACCESS_DENIED' ? 'denied' : 'failed')
    expect(flow.signal.aborted).toBe(true)
  })

  it.each([
    (url) => url.replace('/return?', '/other?'),
    (url) => url.replace(':12345/', ':12346/'),
    (url) => url + '#fragment',
    (url) => url + '&%73tate=extra',
    (url) => url + '&error=access_denied',
  ])('rejects ambiguous callback targets or parameters', (change) => {
    const flow = ready()
    refuses(() => flow.acceptRedirect(change(callback(flow.start()))), 'INVALID_REDIRECT')
  })

  it('checks a present issuer even if the provider did not advertise it', () => {
    const flow = ready(undefined, { ...server, authorization_response_iss_parameter_supported: false })
    refuses(() => flow.acceptRedirect(callback(flow.start(), { iss: issuer + '/' })), 'ISSUER_MISMATCH')
  })

  it.each([
    ['wrong token endpoint', 'https://other.example/token', 200, success, 'UNEXPECTED_RESPONSE'],
    ['non-success status', server.token_endpoint, 400, success, 'TOKEN_REJECTED'],
    ['mixed result', server.token_endpoint, 200, { ...success, error: 'invalid_grant' }, 'TOKEN_REJECTED'],
    ['unsupported token', server.token_endpoint, 200, { ...success, token_type: 'DPoP' }, 'TOKEN_REJECTED'],
    ['invalid bearer', server.token_endpoint, 200, { ...success, access_token: 'line\nbreak' }, 'TOKEN_REJECTED'],
    ['different resource', server.token_endpoint, 200, { ...success, resource: issuer }, 'TOKEN_REJECTED'],
    ['scope change', server.token_endpoint, 200, { ...success, scope: 'catalogue admin' }, 'TOKEN_REJECTED'],
    ['expired result', server.token_endpoint, 200, { ...success, expires_in: 0 }, 'TOKEN_REJECTED'],
  ])('rejects a %s and discards the attempt', (_, url, status, body, code) => {
    const flow = ready()
    flow.acceptRedirect(callback(flow.start()))
    refuses(() => flow.acceptTokenResponse(response(url, body, status)), code)
    expect(flow.phase).toBe('failed')
    refuses(() => flow.acceptTokenResponse(response(server.token_endpoint, success)), 'INVALID_STATE')
  })
})
