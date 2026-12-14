export type Fields = Record<string, unknown>
export type Send = (message: Fields, signal?: AbortSignal) => Promise<void>

export function object(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class RpcError extends Error {
  readonly code: number
  readonly data: Fields | undefined

  constructor(code: number, message: string, data?: Fields) {
    super(message)
    this.code = code
    this.data = data
  }
}

export function check(condition: unknown, message = 'Invalid params'): asserts condition {
  if (!condition) throw new RpcError(-32602, message)
}

export function validateInitialize(params: Fields): void {
  const { protocolVersion, clientCapabilities, clientInfo } = params
  check(
    typeof protocolVersion === 'number' &&
      Number.isInteger(protocolVersion) &&
      protocolVersion >= 0 &&
      protocolVersion <= 65535,
  )
  check(clientCapabilities === undefined || object(clientCapabilities))
  check(
    clientInfo == null ||
      (object(clientInfo) &&
        typeof clientInfo.name === 'string' &&
        typeof clientInfo.version === 'string' &&
        (clientInfo.title == null || typeof clientInfo.title === 'string')),
  )
}

export function promptText(blocks: unknown): string {
  check(Array.isArray(blocks))
  const text = blocks
    .map((block: unknown) => {
      check(object(block))
      if (block.type === 'text') {
        check(typeof block.text === 'string')
        return block.text
      }
      check(block.type === 'resource_link', 'Only text and resource links are supported')
      check(typeof block.name === 'string' && typeof block.uri === 'string' && URL.canParse(block.uri))
      // ACP v1 requires link references. Keep them inert and in their original position.
      return '\n' + JSON.stringify({ type: 'resource_link', name: block.name, uri: block.uri }) + '\n'
    })
    .join('')
  check(text.trim().length > 0, 'Empty prompt')
  return text
}

type Id = string | number | null

function isId(value: unknown): value is Id {
  return (
    value === null || typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value))
  )
}

export function dispatcher(
  request: (method: string, params: unknown, send: Send, controller: AbortController) => Promise<Fields>,
  cancel: (sessionId: string) => void,
) {
  const pending = new Map<Id, AbortController>()

  return async (value: unknown, send: Send): Promise<void> => {
    if (!object(value) || value.jsonrpc !== '2.0') {
      return send({ id: null, error: { code: -32600, message: 'Invalid request' } })
    }
    const { id, method, params } = value
    // This adapter never calls client methods. Do not answer unsolicited responses.
    if (method === undefined && ('result' in value || 'error' in value)) return
    if (typeof method !== 'string' || 'result' in value || 'error' in value) {
      return send({ id: null, error: { code: -32600, message: 'Invalid request' } })
    }
    if (id === undefined) {
      if (method === 'session/cancel' && object(params) && typeof params.sessionId === 'string') {
        cancel(params.sessionId)
      } else if (method === '$/cancel_request' && object(params) && isId(params.requestId)) {
        pending.get(params.requestId)?.abort()
      }
      return
    }
    if (!isId(id)) {
      return send({ id: null, error: { code: -32600, message: 'Invalid request' } })
    }
    if (pending.has(id)) return send({ id: null, error: { code: -32600, message: 'Duplicate request id' } })
    const controller = new AbortController()
    pending.set(id, controller)
    try {
      const result = await request(method, params, send, controller)
      return send({ id, result })
    } catch (error) {
      const { code, message, data } =
        error instanceof RpcError ? error : new RpcError(-32603, 'Internal error')
      return send({ id, error: { code, message, data } })
    } finally {
      pending.delete(id)
    }
  }
}
