import { challenge } from './challenge.ts'
import { fail, fields, scopes, strings, webUrl } from './data.ts'

export interface McpAuthorizationOptions {
  /** Exactly one host-approved Streamable HTTP endpoint. */
  readonly endpoint: string
  /** Optional WWW-Authenticate from a 401 on that endpoint. */
  readonly wwwAuthenticate?: string
}

export interface McpOAuthResponse {
  /** Actual destination of the host's request, with redirects disabled. */
  readonly url: string
  readonly status: number
  readonly body?: unknown
}

export interface McpProtectedResource {
  readonly endpoint: string
  readonly resource: string
  readonly issuers: readonly string[]
  readonly scopes: readonly string[]
}

/** One public registration belonging to the chosen issuer. */
export interface McpPublicClient {
  readonly issuer: string
  readonly clientId: string
  readonly redirectUri: string
}

export interface McpAuthorizationProvider extends McpPublicClient {
  readonly endpoint: string
  readonly resource: string
  readonly scopes: readonly string[]
  readonly authorizationEndpoint: string
  readonly tokenEndpoint: string
  readonly requiresIssuer: boolean
}

const invalid = 'INVALID_METADATA'
const unsupported = 'UNSUPPORTED_PROVIDER'

export function selection(options: McpAuthorizationOptions) {
  const { endpoint, wwwAuthenticate } = fields(options, 'INVALID_SELECTION', ['endpoint', 'wwwAuthenticate'])
  if (typeof endpoint !== 'string') fail('INVALID_SELECTION')
  const url = webUrl(endpoint, 'INVALID_SELECTION')
  const hint = wwwAuthenticate === undefined ? undefined : challenge(wwwAuthenticate)
  const resource = url.pathname === '/' && !url.search ? url.origin : url.href
  const suffix = url.pathname.replace(/\/$/, '') + url.search
  const root = url.origin + '/.well-known/oauth-protected-resource'
  return {
    endpoint,
    resource,
    urls: Object.freeze(hint?.metadata ? [hint.metadata] : suffix ? [root + suffix, root] : [root]),
    scopes: hint?.scopes,
  }
}

export function responseData(
  input: McpOAuthResponse,
  urls: readonly string[],
  error: 'INVALID_METADATA' | 'TOKEN_REJECTED',
) {
  const { url, status, body } = fields(input, 'UNEXPECTED_RESPONSE', ['url', 'status', 'body'])
  if (typeof url !== 'string' || !urls.includes(url)) fail('UNEXPECTED_RESPONSE')
  if (status !== 200) fail(error)
  return fields(body, error)
}

function flag(value: unknown): boolean {
  if (value !== undefined && typeof value !== 'boolean') fail(invalid)
  return value === true
}

export function protectedResource(
  selected: ReturnType<typeof selection>,
  response: McpOAuthResponse,
): McpProtectedResource {
  const data = responseData(response, selected.urls, invalid)
  if (data.resource !== selected.resource) fail('RESOURCE_MISMATCH')
  const issuers = strings(data.authorization_servers)
  for (const issuer of issuers) {
    if (webUrl(issuer, invalid).search) fail(invalid)
  }
  if (
    flag(data.dpop_bound_access_tokens_required) ||
    (data.bearer_methods_supported !== undefined &&
      !strings(data.bearer_methods_supported).includes('header'))
  )
    fail(unsupported)
  // Some servers send [] instead of omitting scopes_supported as required by RFC 9728 §3.2.
  const advertised =
    data.scopes_supported === undefined ? [] : strings(data.scopes_supported, { allowEmpty: true })
  // Protected resource hints must not opt an operator into offline access.
  const fallback = scopes(advertised.filter((item) => item !== 'offline_access'), invalid)
  return Object.freeze({
    endpoint: selected.endpoint,
    resource: selected.resource,
    issuers,
    scopes: selected.scopes ?? fallback,
  })
}

export function publicClient(client: unknown, issuers?: readonly string[]): McpPublicClient {
  const code = 'INVALID_SELECTION'
  const { issuer, clientId, redirectUri } = fields(client, code, ['issuer', 'clientId', 'redirectUri'])
  if (typeof issuer !== 'string' || (issuers && !issuers.includes(issuer))) fail('ISSUER_MISMATCH')
  if (typeof clientId !== 'string' || !/^[\x21-\x7e]+$/.test(clientId)) fail(code)
  const redirect = webUrl(redirectUri, code, true)
  if (redirect.search || redirect.href !== redirectUri) fail(code)
  return { issuer, clientId, redirectUri }
}

export function registration(resource: McpProtectedResource, client: McpPublicClient) {
  const choice = publicClient(client, resource.issuers)

  // Keep the original issuer for exact metadata and callback comparison.
  const { origin, pathname } = new URL(choice.issuer)
  const path = pathname.replace(/\/$/, '')
  const urls = [
    origin + '/.well-known/oauth-authorization-server' + path,
    origin + '/.well-known/openid-configuration' + path,
  ]
  if (path) urls.push(origin + path + '/.well-known/openid-configuration')
  return { client: choice, urls: Object.freeze(urls) }
}

const requestParameters = new Set([
  'response_type',
  'response_mode',
  'client_id',
  'redirect_uri',
  'state',
  'code_challenge',
  'code_challenge_method',
  'resource',
  'scope',
  'grant_type',
  'request',
  'request_uri',
])

function serverEndpoint(value: unknown) {
  const url = webUrl(value, invalid)
  // A fixed provider query must not preselect any OAuth parameters.
  for (const name of url.searchParams.keys()) {
    if (requestParameters.has(name.toLowerCase())) fail(unsupported)
  }
  return url.href
}

export function provider(
  resource: McpProtectedResource,
  selected: ReturnType<typeof registration>,
  response: McpOAuthResponse,
): McpAuthorizationProvider {
  const data = responseData(response, selected.urls, invalid)
  if (data.issuer !== selected.client.issuer) fail('ISSUER_MISMATCH')
  if (
    !strings(data.response_types_supported).includes('code') ||
    data.code_challenge_methods_supported === undefined ||
    !strings(data.code_challenge_methods_supported).includes('S256') ||
    data.token_endpoint_auth_methods_supported === undefined ||
    !strings(data.token_endpoint_auth_methods_supported).includes('none') ||
    (data.grant_types_supported !== undefined &&
      !strings(data.grant_types_supported).includes('authorization_code')) ||
    (data.response_modes_supported !== undefined &&
      !strings(data.response_modes_supported).includes('query')) ||
    flag(data.require_pushed_authorization_requests)
  )
    fail(unsupported)

  return Object.freeze({
    ...selected.client,
    endpoint: resource.endpoint,
    resource: resource.resource,
    scopes: resource.scopes,
    authorizationEndpoint: serverEndpoint(data.authorization_endpoint),
    tokenEndpoint: serverEndpoint(data.token_endpoint),
    requiresIssuer: flag(data.authorization_response_iss_parameter_supported),
  })
}
