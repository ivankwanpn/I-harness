import { inspect } from 'node:util'
import { expect } from 'vitest'
import { createMcpAuthorization, McpAuthorizationError } from '@ih-neo/mcp-authorization'

export const endpoint = 'https://docs.example/tenant/mcp'
export const issuer = 'https://auth.example/tenant'
export const client = {
  issuer,
  clientId: 'reader',
  redirectUri: 'http://127.0.0.1:12345/return',
}
export const resource = {
  resource: endpoint,
  authorization_servers: ['https://other.example', issuer],
  scopes_supported: ['catalogue'],
}
export const server = {
  issuer,
  authorization_endpoint: 'https://auth.example/authorize?tenant=one',
  token_endpoint: 'https://auth.example/token',
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code'],
  token_endpoint_auth_methods_supported: ['none'],
  code_challenge_methods_supported: ['S256'],
  authorization_response_iss_parameter_supported: true,
}
export const response = (url, body, status = 200) => ({ url, status, body })

export function reply(url, body, status = 200, redirected = false) {
  const response = typeof body === 'string' || body instanceof ReadableStream
    ? new Response(body, { status })
    : Response.json(body, { status })
  return Object.defineProperties(response, { url: { value: url }, redirected: { value: redirected } })
}

export async function rejected(promise, code) {
  const error = await promise.catch((reason) => reason)
  expect(error).toBeInstanceOf(McpAuthorizationError)
  expect(error).toMatchObject({ code, message: code })
  expect(error).not.toHaveProperty('cause')
  expect(inspect(error, { showHidden: true })).not.toContain('synthetic-private')
}

export function select(signal) {
  const flow = createMcpAuthorization({ endpoint }, signal)
  flow.acceptResourceMetadata(response(flow.resourceMetadataUrls[0], resource))
  const urls = flow.selectClient(client)
  return { flow, urls }
}

export function ready(signal, metadata = server) {
  const { flow, urls } = select(signal)
  flow.acceptServerMetadata(response(urls[0], metadata))
  return flow
}

export function callback(url, fields = {}) {
  return client.redirectUri + '?' + new URLSearchParams({
    state: new URL(url).searchParams.get('state'),
    iss: issuer,
    code: 'sample+code',
    ...fields,
  })
}

export function refuses(call, code) {
  expect(call).toThrowError(expect.objectContaining({ name: McpAuthorizationError.name, code, message: code }))
}
