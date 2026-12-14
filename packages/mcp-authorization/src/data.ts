import { isProxy } from 'node:util/types'

export type McpAuthorizationErrorCode =
  | 'INVALID_SELECTION'
  | 'INVALID_CHALLENGE'
  | 'INVALID_METADATA'
  | 'RESOURCE_MISMATCH'
  | 'ISSUER_MISMATCH'
  | 'UNEXPECTED_RESPONSE'
  | 'UNSUPPORTED_PROVIDER'
  | 'INVALID_REDIRECT'
  | 'ACCESS_DENIED'
  | 'AUTHORIZATION_FAILED'
  | 'TOKEN_REJECTED'
  | 'INVALID_STATE'
  | 'CANCELLED'
  | 'DISPOSED'

export class McpAuthorizationError extends Error {
  readonly code: McpAuthorizationErrorCode

  constructor(code: McpAuthorizationErrorCode) {
    super(code)
    this.name = 'McpAuthorizationError'
    this.code = code
  }
}

export function fail(code: McpAuthorizationErrorCode): never {
  throw new McpAuthorizationError(code)
}

function own(value: object, key: string, code: McpAuthorizationErrorCode): unknown {
  const field = Object.getOwnPropertyDescriptor(value, key)
  if (!field?.enumerable || !Object.hasOwn(field, 'value') || field.value === undefined) fail(code)
  return field.value
}

// Configuration has a closed set of choices. Wire documents may contain extensions.
export function fields(value: unknown, code: McpAuthorizationErrorCode, allowed?: readonly string[]) {
  if (!value || typeof value !== 'object' || isProxy(value) || Array.isArray(value)) fail(code)
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== null && prototype !== Object.prototype) fail(code)
  const copy: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || (allowed && !allowed.includes(key))) fail(code)
    copy[key] = own(value, key, code)
  }
  return copy
}

export function strings(value: unknown, { allowEmpty = false } = {}): readonly string[] {
  const invalid = 'INVALID_METADATA'
  if (
    isProxy(value) ||
    !Array.isArray(value) ||
    (!allowEmpty && !value.length) ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    fail(invalid)
  const values = new Set<string>()
  for (let index = 0; index < value.length; index++) {
    const item = own(value, String(index), invalid)
    if (typeof item !== 'string' || !item || !item.isWellFormed() || /[\x00-\x1f\x7f]/.test(item))
      fail(invalid)
    values.add(item)
  }
  return Object.freeze([...values])
}

export function scopes(values: readonly string[], code: McpAuthorizationErrorCode): readonly string[] {
  // RFC 6749 scope-token. A space separates tokens only on the wire.
  if (values.some((item) => !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(item))) fail(code)
  return Object.freeze([...new Set(values)])
}

const privateParameters = new Set([
  'access_token',
  'refresh_token',
  'id_token',
  'client_secret',
  'code',
  'code_verifier',
  'api_key',
])

export function webUrl(value: unknown, code: McpAuthorizationErrorCode, redirect = false): URL {
  if (typeof value !== 'string' || /[\s\\\x00-\x1f\x7f]|%(?![0-9a-f]{2})/i.test(value)) fail(code)
  const parts = /^https?:\/\/[^/?#@]+([/?][^#]*)?$/i.exec(value)
  if (!parts || !URL.canParse(value)) fail(code)
  const url = new URL(value)
  const suffix = parts[1] ?? ''
  // Reject path changes during URL parsing, including percent-encoded dot segments.
  if (url.pathname + url.search !== (suffix.startsWith('/') ? suffix : '/' + suffix)) fail(code)
  if (url.protocol !== 'https:' && !(redirect && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    fail(code)
  if (!redirect) {
    for (const key of url.searchParams.keys()) if (privateParameters.has(key.toLowerCase())) fail(code)
  }
  return url
}
