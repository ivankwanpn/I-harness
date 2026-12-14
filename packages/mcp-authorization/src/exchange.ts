import { createHash, randomBytes } from 'node:crypto'
import { fail, scopes, webUrl } from './data.ts'
import { responseData, type McpAuthorizationProvider, type McpOAuthResponse } from './discovery.ts'

/** Private form for one host POST. Never pass the body to a logger or UI. */
export interface McpTokenRequest {
  readonly url: string
  readonly method: 'POST'
  readonly headers: Readonly<{
    'Content-Type': 'application/x-www-form-urlencoded'
    Accept: 'application/json'
  }>
  readonly body: string
}

/** Public binding for the host's private grant. Absent scopes mean unspecified server defaults. */
export interface McpGrant {
  readonly endpoint: string
  readonly resource: string
  readonly issuer: string
  readonly clientId: string
  readonly scopes?: readonly string[]
  readonly expiresIn?: number
}

export function start(provider: McpAuthorizationProvider) {
  const state = randomBytes(32).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: provider.clientId,
    redirect_uri: provider.redirectUri,
    resource: provider.resource,
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  })
  if (provider.scopes.length) params.set('scope', provider.scopes.join(' '))
  const base = provider.authorizationEndpoint
  return { url: base + (base.includes('?') ? '&' : '?') + params, pending: { state, verifier } }
}

export function tokenRequest(
  provider: McpAuthorizationProvider,
  pending: ReturnType<typeof start>['pending'],
  redirect: string,
): McpTokenRequest {
  const invalid = 'INVALID_REDIRECT'
  if (typeof redirect !== 'string' || !redirect.startsWith(provider.redirectUri + '?')) fail(invalid)
  const params = webUrl(redirect, invalid, true).searchParams
  const names = new Set<string>()
  for (const name of params.keys()) {
    if (names.has(name)) fail(invalid)
    names.add(name)
  }
  if (params.get('state') !== pending.state) fail(invalid)
  // Validate the decoded issuer even on errors. URL normalization here would change the comparison.
  const issuer = params.get('iss')
  if (issuer === null ? provider.requiresIssuer : issuer !== provider.issuer) fail('ISSUER_MISMATCH')
  if (params.has('access_token') || params.has('id_token') || params.has('refresh_token')) fail(invalid)
  if (params.has('error')) {
    if (params.has('code')) fail(invalid)
    fail(params.get('error') === 'access_denied' ? 'ACCESS_DENIED' : 'AUTHORIZATION_FAILED')
  }
  const code = params.get('code')
  if (!code || !/^[\x20-\x7e]+$/.test(code)) fail(invalid)
  return tokenForm(provider, {
    grant_type: 'authorization_code',
    code,
    code_verifier: pending.verifier,
    redirect_uri: provider.redirectUri,
  })
}

export function refreshRequest(provider: McpAuthorizationProvider, refreshToken: string): McpTokenRequest {
  // Omitting scope requests the original grant. Never repeat the code, verifier or redirect.
  return tokenForm(provider, { grant_type: 'refresh_token', refresh_token: refreshToken })
}

function tokenForm(provider: McpAuthorizationProvider, params: Record<string, string>): McpTokenRequest {
  const body = new URLSearchParams({
    ...params,
    client_id: provider.clientId,
    resource: provider.resource,
  })
  return Object.freeze({
    url: provider.tokenEndpoint,
    method: 'POST',
    headers: Object.freeze({
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    }),
    body: body.toString(),
  })
}

export function grant(
  provider: McpAuthorizationProvider,
  response: McpOAuthResponse,
  original?: McpGrant,
): McpGrant {
  const invalid = 'TOKEN_REJECTED'
  const data = responseData(response, [provider.tokenEndpoint], invalid)
  const { token_type: type, access_token: token, expires_in: expires, scope } = data
  if (
    'error' in data ||
    typeof type !== 'string' ||
    type.toLowerCase() !== 'bearer' ||
    typeof token !== 'string' ||
    !/^[a-zA-Z0-9._~+/-]+=*$/.test(token) ||
    (expires !== undefined &&
      (typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= 0)) ||
    (scope !== undefined && typeof scope !== 'string') ||
    (data.resource !== undefined && data.resource !== provider.resource) ||
    (original && data.iss !== undefined && data.iss !== original.issuer) ||
    (original && data.client_id !== undefined && data.client_id !== original.clientId)
  )
    fail(invalid)

  // The first response may have named the server defaults. A refresh cannot introduce new ones.
  const expected = original?.scopes ?? provider.scopes
  const granted = scope === undefined ? expected : scopes(scope.split(' '), invalid)
  if ((original || expected.length) && scope !== undefined) {
    const set = new Set(granted)
    if (set.size !== expected.length || expected.some((item) => !set.has(item))) fail(invalid)
  }
  return Object.freeze({
    endpoint: provider.endpoint,
    resource: provider.resource,
    issuer: provider.issuer,
    clientId: provider.clientId,
    ...(granted.length && { scopes: granted }),
    ...(expires !== undefined && { expiresIn: expires }),
  })
}
