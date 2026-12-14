import { addAbortListener } from 'node:events'
import { fail } from './data.ts'
import { grant, refreshRequest, type McpGrant } from './exchange.ts'
import type { McpAuthorizationProvider } from './index.ts'
import { exchange, type McpLoginDependencies } from './login-http.ts'

export interface McpLoginGrant {
  readonly endpoint: string
  /** Read the current Bearer value synchronously. Never performs I/O. */
  getAuthorization(signal: AbortSignal): string
  /** Obtain one request's Bearer value, renewing an expired grant only when approved. */
  authorizationForRequest(signal: AbortSignal): Promise<string>
  dispose(): void
}

type Fetch = McpLoginDependencies['fetch']
type Tokens = {
  authorization: string | undefined
  expiresAt: number | undefined
  refreshToken: string | undefined
}

// Only called after validating the token response against the approved provider.
function tokensFrom(
  { expiresIn }: McpGrant,
  body: unknown,
  started: number,
  allowRefresh: boolean,
  previous?: string,
): Tokens {
  const expiresAt = expiresIn === undefined ? undefined : started + expiresIn * 1000
  if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt))
    fail('TOKEN_REJECTED')
  const { access_token, refresh_token } = body as { access_token: string; refresh_token?: unknown }
  let refreshToken: string | undefined
  if (allowRefresh && expiresAt !== undefined) {
    // A refresh token is an opaque form value. Preserve spaces and form delimiters exactly.
    const value = refresh_token === undefined ? previous : refresh_token
    if (value !== undefined && (typeof value !== 'string' || !/^[\x20-\x7e]+$/.test(value) || !value.trim()))
      fail('TOKEN_REJECTED')
    refreshToken = value
  }
  return { authorization: 'Bearer ' + access_token, expiresAt, refreshToken }
}

export function sessionGrant(
  provider: McpAuthorizationProvider,
  original: McpGrant,
  body: unknown,
  started: number,
  fetch: Fetch | undefined,
): McpLoginGrant {
  let tokens: Tokens | undefined = tokensFrom(original, body, started, !!fetch)
  let pending: { controller: AbortController; done: Promise<void>; waiters: number } | undefined

  function current(signal: AbortSignal) {
    if (!(signal instanceof AbortSignal)) fail('INVALID_SELECTION')
    if (signal.aborted) fail('CANCELLED')
    if (!tokens) fail('DISPOSED')
    if (tokens.expiresAt !== undefined && Date.now() >= tokens.expiresAt) {
      tokens.authorization = undefined
      return undefined
    }
    return tokens.authorization ?? fail('DISPOSED')
  }

  function getAuthorization(signal: AbortSignal) {
    return current(signal) ?? fail('TOKEN_REJECTED')
  }

  async function renew(controller: AbortController, send: Fetch) {
    // Let the first waiter subscribe before the host can re-enter or cancel the request.
    await Promise.resolve()
    if (controller.signal.aborted || !tokens?.refreshToken) return
    // A failed or interrupted POST may have rotated this token. Never retry an uncertain exchange.
    const token = tokens.refreshToken
    tokens.refreshToken = undefined
    try {
      const start = Date.now()
      const response = await exchange(controller, send, refreshRequest(provider, token))
      const binding = grant(provider, response, original)
      if (!controller.signal.aborted) tokens = tokensFrom(binding, response.body, start, true, token)
    } finally {
      if (pending?.controller === controller) pending = undefined
    }
  }

  async function authorizationForRequest(signal: AbortSignal) {
    const header = current(signal)
    if (header) return header
    if (!pending) {
      if (!tokens?.refreshToken || !fetch) fail('TOKEN_REJECTED')
      const controller = new AbortController()
      pending = { controller, done: renew(controller, fetch), waiters: 0 }
    }
    const operation = pending
    operation.waiters++
    const cancelled = Promise.withResolvers<void>()
    const listener = addAbortListener(signal, () => {
      if (--operation.waiters === 0 && pending === operation) {
        pending = undefined
        operation.controller.abort()
      }
      cancelled.resolve()
    })
    try {
      await Promise.race([operation.done, cancelled.promise])
    } catch {
      if (signal.aborted) fail('CANCELLED')
      if (!tokens) fail('DISPOSED')
      fail('TOKEN_REJECTED')
    } finally {
      listener[Symbol.dispose]()
    }
    return getAuthorization(signal)
  }

  return Object.freeze({
    endpoint: original.endpoint,
    getAuthorization,
    authorizationForRequest,
    dispose() {
      tokens = undefined
      fetch = undefined
      pending?.controller.abort()
      pending = undefined
    },
  })
}
