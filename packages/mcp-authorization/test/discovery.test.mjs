import { describe, expect, it } from 'vitest'
import { createMcpAuthorization } from '@ih-neo/mcp-authorization'
import { callback, client, endpoint, issuer, refuses, resource, response, select, server } from './fixtures.mjs'

describe('discovery for one explicitly selected HTTPS server', () => {
  it('offers the path before the root and never derives a scope from the authorization server', () => {
    const flow = createMcpAuthorization({ endpoint: 'HTTPS://DOCS.EXAMPLE:443/tenant/mcp' })
    const root = 'https://docs.example/.well-known/oauth-protected-resource'
    expect(flow.resource).toBe(endpoint)
    expect(flow.resourceMetadataUrls).toEqual([root + '/tenant/mcp', root])
    const doc = flow.acceptResourceMetadata(response(root, {
      resource: endpoint, authorization_servers: [issuer], bearer_methods_supported: ['header'],
    }))
    expect(doc.scopes).toEqual([])
    const urls = flow.selectClient(client)
    flow.acceptServerMetadata(response(urls[1], { ...server, scopes_supported: ['everything'] }))
    const url = new URL(flow.start())
    expect(url.searchParams.has('scope')).toBe(false)
    const request = flow.acceptRedirect(callback(url))
    const grant = flow.acceptTokenResponse(response(request.url, { token_type: 'bearer', access_token: 'example' }))
    expect(grant).not.toHaveProperty('scopes')
    expect(grant).not.toHaveProperty('expiresIn')
  })

  it.each([
    [{ wwwAuthenticate: 'Bearer scope="docs:read labels"' }, ['docs:read', 'labels']],
    [{}, []],
  ])('handles empty protected resource scopes through the full flow %#', (options, expected) => {
    const flow = createMcpAuthorization({ endpoint, ...options })
    const metadata = { ...resource, scopes_supported: [] }
    const doc = flow.acceptResourceMetadata(response(flow.resourceMetadataUrls[0], metadata))
    expect(doc.scopes).toEqual(expected)
    const urls = flow.selectClient(client)
    const provider = flow.acceptServerMetadata(response(urls[0], { ...server, scopes_supported: ['admin'] }))
    expect(provider.scopes).toEqual(expected)
    const url = new URL(flow.start())
    expect(url.searchParams.getAll('scope')).toEqual(expected.length ? [expected.join(' ')] : [])
    const request = flow.acceptRedirect(callback(url))
    const grant = flow.acceptTokenResponse(response(request.url, { token_type: 'Bearer', access_token: 'example' }))
    if (expected.length) expect(grant.scopes).toEqual(expected)
    else expect(grant).not.toHaveProperty('scopes')
    expect(flow.phase).toBe('complete')
  })

  it.each([null, 'read', [''], ['two scopes'], new Array(1)])(
    'still rejects malformed scope metadata with an explicit challenge %#',
    (value) => {
      const flow = createMcpAuthorization({ endpoint, wwwAuthenticate: 'Bearer scope="read"' })
      const metadata = { ...resource, scopes_supported: value }
      refuses(() => flow.acceptResourceMetadata(response(flow.resourceMetadataUrls[0], metadata)), 'INVALID_METADATA')
    },
  )

  it('offers root locations only once and selects the exact issuer, including its slash', () => {
    const origin = 'https://docs.example'
    const flow = createMcpAuthorization({ endpoint: origin })
    expect(flow.resourceMetadataUrls).toEqual([origin + '/.well-known/oauth-protected-resource'])
    const body = { resource: origin, authorization_servers: ['https://auth.example/'], scopes_supported: ['list', 'read'] }
    const description = flow.acceptResourceMetadata(response(flow.resourceMetadataUrls[0], body))
    body.authorization_servers[0] = 'https://changed.example'
    body.scopes_supported.push('other')
    expect(description.issuers).toEqual(['https://auth.example/'])
    expect(description.scopes).toEqual(['list', 'read'])
    expect(Object.isFrozen(description.issuers)).toBe(true)
    const urls = flow.selectClient({ ...client, issuer: 'https://auth.example/' })
    expect(urls).toEqual([
      'https://auth.example/.well-known/oauth-authorization-server',
      'https://auth.example/.well-known/openid-configuration',
    ])
    refuses(() => flow.acceptServerMetadata(response(urls[0], { ...server, issuer: 'https://auth.example' })), 'ISSUER_MISMATCH')
  })

  it('keeps public query parameters in the resource identity and discovery path', () => {
    const flow = createMcpAuthorization({ endpoint: endpoint + '?region=east' })
    expect(flow.resourceMetadataUrls[0]).toBe('https://docs.example/.well-known/oauth-protected-resource/tenant/mcp?region=east')
    refuses(() => flow.acceptResourceMetadata(response(flow.resourceMetadataUrls[0], resource)), 'RESOURCE_MISMATCH')
  })

  it('removes the terminating slash for discovery while preserving the exact resource', () => {
    const selected = endpoint + '/'
    const flow = createMcpAuthorization({ endpoint: selected })
    const url = flow.resourceMetadataUrls[0]
    expect(url).toBe('https://docs.example/.well-known/oauth-protected-resource/tenant/mcp')
    const doc = flow.acceptResourceMetadata(response(url, { ...resource, resource: selected }))
    expect(doc.resource).toBe(selected)
    flow.dispose()
  })

  it.each([
    { endpoint: 'http://docs.example/mcp' },
    { endpoint: 'https://user@docs.example/mcp' },
    { endpoint: endpoint + '#fragment' },
    { endpoint: endpoint + '/%2e%2E/mcp' },
    { endpoint: endpoint + '?access%5Ftoken=unused' },
    { endpoint: endpoint + '?client_secret=unused' },
    { endpoint: endpoint + '\n' },
    { endpoint, transport: 'stdio' },
    { endpoint, clientSecret: 'unused' },
    { endpoint, scopes: ['admin'] },
    { endpoint: [endpoint] },
  ])('refuses invalid or unsupported server selection %#', (options) => {
    refuses(() => createMcpAuthorization(options), 'INVALID_SELECTION')
  })

  it.each([
    'Basic realm="public"',
    'DPoP scope="read"',
    'Bearer error="insufficient_scope", scope="admin"',
    'Bearer scope="read", SCOPE="write"',
    'Bearer scope="read", Bearer scope="write"',
    'Bearer scope="read  write"',
    'Bearer scope="unterminated',
    'Bearer scope="read"\r\n',
    'Bearer resource_metadata="http://docs.example/metadata"',
    'Bearer resource_metadata="https://docs.example/metadata#fragment"',
    'Bearer resource_metadata="https://docs.example/metadata?refresh_token=unused"',
  ])('refuses ambiguous or unsupported challenge %#', (wwwAuthenticate) => {
    refuses(() => createMcpAuthorization({ endpoint, wwwAuthenticate }), 'INVALID_CHALLENGE')
  })

  it('ignores scopes in other challenges and quoted descriptions', () => {
    const wwwAuthenticate = 'Bearer realm="docs, scope=admin", scope=read, Basic realm="other", scope=write'
    const flow = createMcpAuthorization({ endpoint, wwwAuthenticate })
    const description = flow.acceptResourceMetadata(response(flow.resourceMetadataUrls[0], resource))
    expect(description.scopes).toEqual(['read'])
    flow.dispose()
  })

  it.each([
    [{ resource: 'https://docs.example/tenant' }, 'RESOURCE_MISMATCH'],
    [{ resource: endpoint + '/other' }, 'RESOURCE_MISMATCH'],
    [{ resource: 'https://other.example/tenant/mcp' }, 'RESOURCE_MISMATCH'],
    [{ authorization_servers: [] }, 'INVALID_METADATA'],
    [{ authorization_servers: [issuer + '?tenant=2'] }, 'INVALID_METADATA'],
    [{ authorization_servers: ['http://auth.example'] }, 'INVALID_METADATA'],
    [{ authorization_servers: [issuer, null] }, 'INVALID_METADATA'],
    [{ scopes_supported: ['two scopes'] }, 'INVALID_METADATA'],
    [{ scopes_supported: ['bad\\slash'] }, 'INVALID_METADATA'],
    [{ bearer_methods_supported: ['query'] }, 'UNSUPPORTED_PROVIDER'],
    [{ dpop_bound_access_tokens_required: true }, 'UNSUPPORTED_PROVIDER'],
    [{ dpop_bound_access_tokens_required: 'false' }, 'INVALID_METADATA'],
  ])('rejects inconsistent protected resource metadata %#', (change, code) => {
    const flow = createMcpAuthorization({ endpoint })
    refuses(() => flow.acceptResourceMetadata(response(flow.resourceMetadataUrls[0], { ...resource, ...change })), code)
  })

  it('ties each document to a discovery URL for this attempt', () => {
    const flow = createMcpAuthorization({ endpoint })
    refuses(() => flow.acceptResourceMetadata(response(endpoint, resource)), 'UNEXPECTED_RESPONSE')
    const next = select()
    refuses(() => next.flow.acceptServerMetadata(response(issuer, server)), 'UNEXPECTED_RESPONSE')
  })

  it('does not evaluate accessors in untrusted input', () => {
    const flow = createMcpAuthorization({ endpoint })
    const doc = { ...resource, get resource() { throw new Error('unreachable') } }
    refuses(() => flow.acceptResourceMetadata(response(flow.resourceMetadataUrls[0], doc)), 'INVALID_METADATA')
    refuses(() => createMcpAuthorization(new Proxy({ endpoint }, {})), 'INVALID_SELECTION')
  })
})

describe('issuer-specific public client support', () => {
  it.each([
    [{ issuer: 'https://unknown.example' }, 'ISSUER_MISMATCH'],
    [{ issuer: issuer + '/' }, 'ISSUER_MISMATCH'],
    [{ clientId: '' }, 'INVALID_SELECTION'],
    [{ clientSecret: 'unused' }, 'INVALID_SELECTION'],
    [{ redirectUri: 'http://not-localhost.example/return' }, 'INVALID_SELECTION'],
    [{ redirectUri: 'https://app.example/return?state=preset' }, 'INVALID_SELECTION'],
    [{ redirectUri: 'http://127.1/return' }, 'INVALID_SELECTION'],
    [{ redirectUri: 'custom://callback' }, 'INVALID_SELECTION'],
  ])('requires a usable registration for one advertised issuer %#', (change, code) => {
    const flow = createMcpAuthorization({ endpoint })
    flow.acceptResourceMetadata(response(flow.resourceMetadataUrls[0], resource))
    refuses(() => flow.selectClient({ ...client, ...change }), code)
  })

  it.each([
    [{ issuer: issuer.toUpperCase() }, 'ISSUER_MISMATCH'],
    [{ authorization_endpoint: 'file:///authorize' }, 'INVALID_METADATA'],
    [{ token_endpoint: 'http://auth.example/token' }, 'INVALID_METADATA'],
    [{ authorization_endpoint: 'https://auth.example/authorize?%73cope=write' }, 'UNSUPPORTED_PROVIDER'],
    [{ token_endpoint: 'https://auth.example/token?resource=other' }, 'UNSUPPORTED_PROVIDER'],
    [{ response_types_supported: ['token'] }, 'UNSUPPORTED_PROVIDER'],
    [{ grant_types_supported: ['client_credentials'] }, 'UNSUPPORTED_PROVIDER'],
    [{ code_challenge_methods_supported: ['plain'] }, 'UNSUPPORTED_PROVIDER'],
    [{ token_endpoint_auth_methods_supported: ['client_secret_post'] }, 'UNSUPPORTED_PROVIDER'],
    [{ response_modes_supported: ['form_post'] }, 'UNSUPPORTED_PROVIDER'],
    [{ require_pushed_authorization_requests: true }, 'UNSUPPORTED_PROVIDER'],
    [{ authorization_response_iss_parameter_supported: 'false' }, 'INVALID_METADATA'],
  ])('stops before authorization for unsupported or invalid metadata %#', (change, code) => {
    const { flow, urls } = select()
    refuses(() => flow.acceptServerMetadata(response(urls[0], { ...server, ...change })), code)
    expect(flow.phase).toBe('failed')
    refuses(() => flow.start(), 'INVALID_STATE')
  })

  it.each(['code_challenge_methods_supported', 'token_endpoint_auth_methods_supported'])(
    'requires explicit public PKCE support in %s even for OpenID discovery',
    (key) => {
      const { flow, urls } = select()
      const doc = { ...server }
      delete doc[key]
      refuses(() => flow.acceptServerMetadata(response(urls[2], doc)), 'UNSUPPORTED_PROVIDER')
    },
  )
})
