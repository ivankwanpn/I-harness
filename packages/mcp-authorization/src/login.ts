import { addAbortListener } from 'node:events'
import { fail } from './data.ts'
import type { McpAuthorization, McpAuthorizationProvider, McpPublicClient } from './index.ts'
import { sessionGrant, type McpLoginGrant } from './login-grant.ts'
import { discover, exchange, hostOperation, type McpLoginDependencies } from './login-http.ts'

export type { McpLoginGrant } from './login-grant.ts'
export type { McpLoginDependencies } from './login-http.ts'

export interface McpLoginOptions {
  readonly endpoint: string
  readonly registration: McpPublicClient
  /** Request approval for on-demand renewal within this connection only. Defaults to false. */
  readonly allowRefresh?: boolean
}

export interface McpLoginApproval extends McpAuthorizationProvider {
  /** Present only when the operator is asked to approve in-session renewal. */
  readonly allowRefresh?: true
  /** Exact requested scope string. Omitted for server defaults. */
  readonly scope?: string
}

/** The host starts its callback listener, opens the private URL and returns the complete callback URL. */
export type McpOpenAndWait = (url: string, redirectUri: string, signal: AbortSignal) => Promise<string>

export interface McpPreparedLogin {
  readonly approval: McpLoginApproval
  /** Call once, only after approval of these destinations and scopes. */
  login(openAndWait: McpOpenAndWait, signal?: AbortSignal): Promise<McpLoginGrant>
  dispose(): void
}

// Approval shows the actual destinations. Reject credential hints as well as the flow's reserved parameters.
const privateKeys = new Set([
  'authorization',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'idtokenhint',
  'loginhint',
  'clientsecret',
  'clientassertion',
  'assertion',
  'secret',
  'password',
  'apikey',
  'key',
  'signature',
  'sessionid',
  'state',
  'codechallenge',
  'codeverifier',
])

function publicDestination(value: string, error: 'INVALID_SELECTION' | 'INVALID_METADATA') {
  const url = new URL(value)
  for (const key of url.searchParams.keys()) {
    if (privateKeys.has(key.toLowerCase().replace(/[-_]/g, ''))) fail(error)
  }
  return url
}

function preparedLogin(
  flow: McpAuthorization,
  fetch: McpLoginDependencies['fetch'],
  provider: McpAuthorizationProvider,
  allowRefresh: boolean,
): McpPreparedLogin {
  const origin = new URL(provider.issuer).origin
  const authorization = publicDestination(provider.authorizationEndpoint, 'INVALID_METADATA')
  const token = publicDestination(provider.tokenEndpoint, 'INVALID_METADATA')
  if (authorization.origin !== origin || token.origin !== origin) fail('ISSUER_MISMATCH')
  const approval: McpLoginApproval = Object.freeze({
    ...provider,
    ...(allowRefresh && { allowRefresh: true as const }),
    ...(provider.scopes.length && { scope: provider.scopes.join(' ') }),
  })

  async function login(openAndWait: McpOpenAndWait, signal?: AbortSignal) {
    // Claim the attempt synchronously. A second caller must never dispose the first caller's flow.
    const url = flow.start()
    let listener: Disposable | undefined
    let cancelled = false
    try {
      if (typeof openAndWait !== 'function' || (signal !== undefined && !(signal instanceof AbortSignal))) {
        fail('INVALID_SELECTION')
      }
      if (signal?.aborted) fail('CANCELLED')
      if (signal)
        listener = addAbortListener(signal, () => {
          cancelled = true
          flow.dispose()
        })
      const callback = await hostOperation(flow, 'AUTHORIZATION_FAILED', () =>
        openAndWait(url, approval.redirectUri, flow.signal),
      )
      const form = flow.acceptRedirect(callback)
      const started = Date.now()
      const response = await exchange(flow, fetch, form)
      const binding = flow.acceptTokenResponse(response)
      return sessionGrant(provider, binding, response.body, started, allowRefresh ? fetch : undefined)
    } catch (error) {
      if (cancelled) fail('CANCELLED')
      throw error
    } finally {
      listener?.[Symbol.dispose]()
      flow.dispose()
    }
  }

  return Object.freeze({ approval, login, dispose: flow.dispose })
}

export async function discoverLogin(
  flow: McpAuthorization,
  client: McpPublicClient,
  fetch: McpLoginDependencies['fetch'],
  allowRefresh: boolean,
): Promise<McpPreparedLogin> {
  try {
    publicDestination(flow.resource, 'INVALID_SELECTION')
    flow.acceptResourceMetadata(await discover(flow, fetch, flow.resourceMetadataUrls))
    const urls = flow.selectClient(client)
    const provider = flow.acceptServerMetadata(await discover(flow, fetch, urls))
    return preparedLogin(flow, fetch, provider, allowRefresh)
  } catch (error) {
    flow.dispose()
    throw error
  }
}
