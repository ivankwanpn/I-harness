import { addAbortListener } from 'node:events'
import { fail, type McpAuthorizationErrorCode } from './data.ts'
import type { McpAuthorization, McpOAuthResponse, McpTokenRequest } from './index.ts'

export interface McpLoginDependencies {
  /** Restricted, non-retrying host fetch. The actual response URL must be available. */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>
}

const maxResponseBytes = 1024 * 1024

// A refresh has its own lifetime. The login signal has already ended by then.
interface Operation {
  readonly signal: AbortSignal
  readonly phase?: McpAuthorization['phase']
}

// A host callback can ignore cancellation or throw an error containing a private URL or body.
export async function hostOperation<T>(
  flow: Operation,
  failure: McpAuthorizationErrorCode,
  run: () => Promise<T>,
): Promise<T> {
  let listener: Disposable | undefined
  try {
    const value = await new Promise<T>((resolve, reject) => {
      if (flow.signal.aborted) return reject()
      listener = addAbortListener(flow.signal, () => reject())
      Promise.resolve(run()).then(resolve, reject)
    })
    if (!flow.signal.aborted) return value
  } catch {
    // Drop the entire exception, including its cause and any host-supplied error code.
  } finally {
    listener?.[Symbol.dispose]()
  }
  if (flow.phase === 'disposed') fail('DISPOSED')
  if (flow.signal.aborted) fail('CANCELLED')
  fail(failure)
}

async function jsonBody(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) fail('UNEXPECTED_RESPONSE')
  const reader = response.body.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  const listener = addAbortListener(signal, cancel)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let remaining = maxResponseBytes
  let text = ''
  try {
    if (Number(response.headers.get('content-length')) > remaining) fail('UNEXPECTED_RESPONSE')
    while (!signal.aborted) {
      const { value, done } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode())
      remaining -= value.byteLength
      if (remaining < 0) fail('UNEXPECTED_RESPONSE')
      text += decoder.decode(value, { stream: true })
    }
    fail('CANCELLED')
  } finally {
    listener[Symbol.dispose]()
    cancel()
    reader.releaseLock()
  }
}

async function request(
  flow: Operation,
  fetch: McpLoginDependencies['fetch'],
  url: string,
  form?: McpTokenRequest,
): Promise<McpOAuthResponse> {
  const response = await hostOperation(flow, form ? 'TOKEN_REJECTED' : 'INVALID_METADATA', async () => {
    const reply = await fetch(url, {
      method: form ? 'POST' : 'GET',
      headers: form?.headers ?? { Accept: 'application/json' },
      ...(form && { body: form.body }),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: flow.signal,
    })
    const { status } = reply
    const unexpected = reply.redirected || reply.url !== url || (status >= 300 && status < 400)
    if (flow.signal.aborted || unexpected || status !== 200) {
      void reply.body?.cancel().catch(() => {})
      return unexpected ? null : { url, status }
    }
    return { url, status, body: await jsonBody(reply, flow.signal) }
  })
  if (!response) fail('UNEXPECTED_RESPONSE')
  return response
}

export async function discover(
  flow: McpAuthorization,
  fetch: McpLoginDependencies['fetch'],
  urls: readonly string[],
): Promise<McpOAuthResponse> {
  for (const url of urls) {
    const response = await request(flow, fetch, url)
    if (response.status !== 404) return response
  }
  fail('INVALID_METADATA')
}

export function exchange(
  flow: Operation,
  fetch: McpLoginDependencies['fetch'],
  form: McpTokenRequest,
) {
  return request(flow, fetch, form.url, form)
}
