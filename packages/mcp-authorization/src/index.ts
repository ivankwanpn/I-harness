import { addAbortListener } from 'node:events'
import { fail, fields, McpAuthorizationError, webUrl } from './data.ts'
import {
  protectedResource,
  provider,
  publicClient,
  registration,
  selection,
  type McpAuthorizationOptions,
  type McpAuthorizationProvider,
  type McpOAuthResponse,
  type McpProtectedResource,
  type McpPublicClient,
} from './discovery.ts'
import { grant, start, tokenRequest, type McpGrant, type McpTokenRequest } from './exchange.ts'
import {
  discoverLogin,
  type McpLoginDependencies,
  type McpLoginOptions,
  type McpPreparedLogin,
} from './login.ts'

export { McpAuthorizationError, type McpAuthorizationErrorCode } from './data.ts'
export type {
  McpAuthorizationOptions,
  McpAuthorizationProvider,
  McpOAuthResponse,
  McpProtectedResource,
  McpPublicClient,
} from './discovery.ts'
export type { McpGrant, McpTokenRequest } from './exchange.ts'
export type {
  McpLoginApproval,
  McpLoginDependencies,
  McpLoginGrant,
  McpLoginOptions,
  McpOpenAndWait,
  McpPreparedLogin,
} from './login.ts'

type Active =
  | { phase: 'resource-metadata' }
  | { phase: 'client'; resource: McpProtectedResource }
  | {
      phase: 'server-metadata'
      resource: McpProtectedResource
      registration: ReturnType<typeof registration>
    }
  | { phase: 'ready'; provider: McpAuthorizationProvider }
  | { phase: 'redirect'; provider: McpAuthorizationProvider; pending: ReturnType<typeof start>['pending'] }
  | { phase: 'exchange'; provider: McpAuthorizationProvider }

type Terminal = 'complete' | 'denied' | 'failed' | 'cancelled' | 'disposed'
export type McpAuthorizationPhase = Active['phase'] | Terminal

export interface McpAuthorization {
  readonly phase: McpAuthorizationPhase
  /** Bound the host's discovery, interaction and exchange to this attempt. Ends at any terminal phase. */
  readonly signal: AbortSignal
  readonly resource: string
  readonly resourceMetadataUrls: readonly string[]
  acceptResourceMetadata(response: McpOAuthResponse): McpProtectedResource
  /** Returns the ordered OAuth and OpenID Connect discovery locations for this issuer. */
  selectClient(client: McpPublicClient): readonly string[]
  acceptServerMetadata(response: McpOAuthResponse): McpAuthorizationProvider
  /** Call once after host approval. Returns the URL for the external user agent. */
  start(): string
  acceptRedirect(url: string): McpTokenRequest
  acceptTokenResponse(response: McpOAuthResponse): McpGrant
  dispose(): void
}

/** One synchronous, in-memory attempt. The host owns every interaction and HTTP operation. */
export function createMcpAuthorization(
  options: McpAuthorizationOptions,
  signal?: AbortSignal,
): McpAuthorization {
  if (signal !== undefined && !(signal instanceof AbortSignal)) fail('INVALID_SELECTION')
  if (signal?.aborted) fail('CANCELLED')
  const selected = selection(options)
  const controller = new AbortController()
  let state: Active | { phase: Terminal } = { phase: 'resource-metadata' }
  const listener = signal && addAbortListener(signal, () => end('cancelled'))

  function end(phase: Terminal) {
    if (controller.signal.aborted) return
    state = { phase }
    listener?.[Symbol.dispose]()
    controller.abort()
  }

  function step<P extends Active['phase'], T>(
    expected: P,
    run: (current: Extract<Active, { phase: P }>) => T,
  ): T {
    if (state.phase === 'cancelled') fail('CANCELLED')
    if (state.phase === 'disposed') fail('DISPOSED')
    if (state.phase !== expected) fail('INVALID_STATE')
    try {
      return run(state as Extract<Active, { phase: P }>)
    } catch (error) {
      end(error instanceof McpAuthorizationError && error.code === 'ACCESS_DENIED' ? 'denied' : 'failed')
      throw error
    }
  }

  const flow: McpAuthorization = {
    get phase() {
      return state.phase
    },
    signal: controller.signal,
    resource: selected.resource,
    resourceMetadataUrls: selected.urls,
    acceptResourceMetadata(response) {
      return step('resource-metadata', () => {
        const resource = protectedResource(selected, response)
        state = { phase: 'client', resource }
        return resource
      })
    },
    selectClient(client) {
      return step('client', ({ resource }) => {
        const choice = registration(resource, client)
        state = { phase: 'server-metadata', resource, registration: choice }
        return choice.urls
      })
    },
    acceptServerMetadata(response) {
      return step('server-metadata', ({ resource, registration }) => {
        const description = provider(resource, registration, response)
        state = { phase: 'ready', provider: description }
        return description
      })
    },
    start() {
      return step('ready', ({ provider }) => {
        const { url, pending } = start(provider)
        state = { phase: 'redirect', provider, pending }
        return url
      })
    },
    acceptRedirect(url) {
      return step('redirect', ({ provider, pending }) => {
        const request = tokenRequest(provider, pending, url)
        state = { phase: 'exchange', provider }
        return request
      })
    },
    acceptTokenResponse(response) {
      return step('exchange', ({ provider }) => {
        const binding = grant(provider, response)
        end('complete')
        return binding
      })
    },
    dispose() {
      end('disposed')
    },
  }
  return Object.freeze(flow)
}

/** Discover only the selected resource and registered issuer. The host approves before calling login. */
export async function prepareMcpLogin(
  options: McpLoginOptions,
  dependencies: McpLoginDependencies,
  signal?: AbortSignal,
): Promise<McpPreparedLogin> {
  const invalid = 'INVALID_SELECTION'
  const { endpoint, registration, allowRefresh } = fields(options, invalid, [
    'endpoint',
    'registration',
    'allowRefresh',
  ])
  const { fetch } = fields(dependencies, invalid, ['fetch'])
  if (typeof endpoint !== 'string' || typeof fetch !== 'function') fail(invalid)
  if (allowRefresh !== undefined && typeof allowRefresh !== 'boolean') fail(invalid)
  const client = publicClient(registration)
  if (webUrl(client.issuer, invalid).search) fail(invalid)
  const flow = createMcpAuthorization({ endpoint }, signal)
  return discoverLogin(flow, client, dependencies.fetch, allowRefresh === true)
}
