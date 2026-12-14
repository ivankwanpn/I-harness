import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'

export interface ProcessInputBinding {
  readonly sessionId: string
  readonly birth: string
  readonly jobId: string
  readonly runId: string
}

export interface ProcessInput {
  readonly requestId: string
  readonly text: string
  readonly eof: boolean
}

export type ProcessInputRequest = ProcessInputBinding & ProcessInput

export interface ProcessInputReceipt extends ProcessInputBinding {
  readonly requestId: string
  /** Requested UTF-8 bytes. Delivery is unknown unless confirmed. */
  readonly bytes: number
  readonly eof: boolean
  readonly confirmed: boolean
}

/** Return true only after verifying this request's acknowledgement from the bound process. */
export type ProcessInputSender = (input: ProcessInput, signal: AbortSignal) => boolean | PromiseLike<boolean>

export interface ProcessInputChannel {
  /** Authorize the exact request first. Only the first dispatch can cancel its pending send. */
  dispatch(request: ProcessInputRequest, signal?: AbortSignal): Promise<ProcessInputReceipt>
  /** Revoke this run's channel, including any in-flight send. */
  close(): void
}

export class ProcessInputError extends Error {
  readonly code:
    | 'PROCESS_INPUT_INVALID'
    | 'PROCESS_INPUT_BINDING_MISMATCH'
    | 'PROCESS_INPUT_CONFLICT'
    | 'PROCESS_INPUT_BUSY'
    | 'PROCESS_INPUT_CANCELLED'
    | 'PROCESS_INPUT_CLOSED'

  constructor(code: ProcessInputError['code']) {
    super(code)
    this.name = 'ProcessInputError'
    this.code = code
  }
}

const bindingKeys = ['sessionId', 'birth', 'jobId', 'runId'] as const
const requestKeys = [...bindingKeys, 'requestId', 'text', 'eof'] as const
const maxBytes = 4096
const invalid = () => new ProcessInputError('PROCESS_INPUT_INVALID')

// Read own data properties once. Accessors must not substitute different values after validation.
function snapshot<T extends object>(input: T, keys: readonly (keyof T)[]): T {
  try {
    if (
      !input ||
      typeof input !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))
    )
      throw invalid()
    if (Reflect.ownKeys(input).length !== keys.length) throw invalid()
    const copy = {} as T
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(input, key)
      if (!field || !Object.hasOwn(field, 'value')) throw invalid()
      copy[key] = field.value
    }
    return copy
  } catch {
    // Even malformed objects with throwing proxy traps yield a fixed public error.
    throw invalid()
  }
}

function validId(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    value === value.trim() &&
    !/[\x00-\x1f\x7f\ud800-\udfff]/u.test(value) &&
    Buffer.byteLength(value) <= 256
  )
}

function inputBytes({ requestId, text, eof }: ProcessInput): number {
  if (
    !validId(requestId) ||
    typeof eof !== 'boolean' ||
    typeof text !== 'string' ||
    (!text && !eof) ||
    text.length > maxBytes ||
    /[\0\ud800-\udfff]/u.test(text)
  )
    throw invalid()
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxBytes) throw invalid()
  return bytes
}

interface Entry {
  readonly digest: string
  readonly eof: boolean
  readonly receipt: Promise<ProcessInputReceipt>
}

export function createProcessInputChannel(
  binding: ProcessInputBinding,
  send: ProcessInputSender,
  { ackTimeoutMs = 30_000 }: { readonly ackTimeoutMs?: number } = {},
): ProcessInputChannel {
  const owner = snapshot(binding, bindingKeys)
  if (bindingKeys.some((key) => !validId(owner[key])) || typeof send !== 'function') throw invalid()
  if (!Number.isInteger(ackTimeoutMs) || ackTimeoutMs < 1 || ackTimeoutMs > 2_147_483_647) throw invalid()

  const controller = new AbortController()
  const history = new Map<string, Entry>()
  let pending: ((confirmed: boolean) => void) | undefined

  function close(): void {
    if (pending) pending(false)
    else controller.abort()
  }

  async function dispatch(input: ProcessInputRequest, signal?: AbortSignal): Promise<ProcessInputReceipt> {
    const request = snapshot(input, requestKeys)
    if (bindingKeys.some((key) => request[key] !== owner[key]))
      throw new ProcessInputError('PROCESS_INPUT_BINDING_MISMATCH')

    const bytes = inputBytes(request)
    const { requestId, text, eof } = request
    const digest = createHash('sha256').update(text, 'utf8').digest('hex')
    const previous = history.get(requestId)
    if (previous) {
      if (previous.digest !== digest || previous.eof !== eof)
        throw new ProcessInputError('PROCESS_INPUT_CONFLICT')
      return previous.receipt
    }
    if (controller.signal.aborted) throw new ProcessInputError('PROCESS_INPUT_CLOSED')
    if (pending) throw new ProcessInputError('PROCESS_INPUT_BUSY')
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw invalid()
    if (signal?.aborted) throw new ProcessInputError('PROCESS_INPUT_CANCELLED')

    let resolve!: (result: ProcessInputReceipt) => void
    const receipt = new Promise<ProcessInputReceipt>((accept) => {
      resolve = accept
    })
    function finish(confirmed: boolean): void {
      if (pending !== finish) return
      pending = undefined
      clearTimeout(timer)
      cancellation?.[Symbol.dispose]()
      resolve(Object.freeze({ ...owner, requestId, bytes, eof, confirmed }))
      if (eof || !confirmed) controller.abort()
    }

    // Only the first dispatch owns cancellation. A replay can only observe its receipt.
    const cancellation = signal && addAbortListener(signal, () => finish(false))
    // Reserve before invoking the host. A synchronous callback can re-enter dispatch or close.
    history.set(requestId, { digest, eof, receipt })
    pending = finish
    const timer = setTimeout(() => finish(false), ackTimeoutMs)
    try {
      const ack = send(Object.freeze({ requestId, text, eof }), controller.signal)
      if (typeof ack === 'boolean') finish(ack)
      else
        void Promise.resolve(ack).then(
          (value) => finish(value === true),
          () => finish(false),
        )
    } catch {
      finish(false)
    }
    return receipt
  }

  return Object.freeze({ dispatch, close })
}
