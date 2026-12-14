type Fields = Readonly<Record<string, unknown>>

export interface TurnEvent extends Fields {
  readonly type: string
  readonly sessionId: string
  readonly inputId: string
}

export interface TurnResult extends TurnEvent {
  readonly type: 'result'
  readonly input: Fields & { readonly inputId: string } & (
      | { readonly status: 'completed'; readonly answer: string }
      | { readonly status: 'failed'; readonly code: string }
      | { readonly status: 'interrupted' | 'stopped' | 'cancelled' }
    )
}

export interface History extends Fields {
  readonly sessionId: string
  readonly events: readonly (Fields & {
    readonly revision: number
    readonly fact: Fields & { readonly type: string }
  })[]
  readonly headRevision?: number
  readonly nextBefore?: string | null
}

export interface UsageReport extends Fields {
  readonly sessionId: string
  readonly usage: Fields & {
    readonly attempts: number
    readonly knownInputTokens?: number | null
    readonly outputTokens?: number | null
    readonly totalTokens?: number | null
  }
}

export interface CliRequest {
  readonly args: readonly string[]
  readonly stdin: string | undefined
  readonly signal: AbortSignal
  stdout(chunk: Uint8Array): Promise<void>
}

export interface CliExit {
  readonly exitCode: number | null
  readonly cliCode?: string
}

/** Await each stdout write and settle only after the invocation has closed. */
export type CliTransport = (request: CliRequest) => Promise<CliExit>

type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'BUSY'
  | 'CLOSED'
  | 'CANCELLED'
  | 'TURN_OUTCOME_UNKNOWN'
  | 'TRANSPORT'
  | 'CLI_EXIT'
  | 'INVALID_OUTPUT'
  | 'OUTPUT_LIMIT'
  | 'MISSING_RESULT'

export class SdkError extends Error {
  readonly code: ErrorCode
  readonly exitCode?: number | null
  readonly cliCode?: string

  constructor(code: ErrorCode, exit?: Partial<CliExit>) {
    super(code)
    this.name = 'SdkError'
    this.code = code
    if (exit?.exitCode !== undefined) this.exitCode = exit.exitCode
    if (typeof exit?.cliCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(exit.cliCode))
      this.cliCode = exit.cliCode
  }
}

function object(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function valid(condition: unknown): asserts condition {
  if (!condition) throw new SdkError('INVALID_OUTPUT')
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

// Split on LF bytes before decoding. Keep at most one partial JSON value, even for tiny writes.
function frames(stream: boolean, receive: (value: Fields) => Promise<void>) {
  const maxBytes = (stream ? 8 : 32) * 1024 * 1024
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let buffer = new Uint8Array(4096)
  let size = 0

  function append(part: Uint8Array) {
    const length = size + part.length
    if (length > maxBytes) throw new SdkError('OUTPUT_LIMIT')
    if (length > buffer.length) {
      const larger = new Uint8Array(Math.min(maxBytes, Math.max(length, buffer.length * 2)))
      larger.set(buffer.subarray(0, size))
      buffer = larger
    }
    buffer.set(part, size)
    size = length
  }

  async function flush() {
    let value: unknown
    try {
      value = JSON.parse(decoder.decode(buffer.subarray(0, size)))
    } catch {
      throw new SdkError('INVALID_OUTPUT')
    }
    size = 0
    valid(object(value))
    await receive(value)
  }

  return {
    async stdout(chunk: Uint8Array) {
      valid(chunk instanceof Uint8Array)
      if (!stream) return append(chunk)
      let start = 0
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        append(chunk.subarray(start, end))
        await flush()
        start = end + 1
      }
      append(chunk.subarray(start))
    },
    async finish() {
      if (size) await flush()
    },
  }
}

function checkResult(event: TurnEvent): TurnResult {
  const { input } = event
  valid(object(input) && input.inputId === event.inputId)
  switch (input.status) {
    case 'completed':
      valid(typeof input.answer === 'string')
      break
    case 'failed':
      valid(typeof input.code === 'string' && input.code.length)
      break
    case 'interrupted':
    case 'stopped':
    case 'cancelled':
      break
    default:
      throw new SdkError('INVALID_OUTPUT')
  }
  Object.freeze(input)
  return event as TurnResult
}

type Turn = { inputId: string; emit: (event: TurnEvent) => Promise<void> }

export async function execute(
  transport: CliTransport,
  request: Omit<CliRequest, 'stdout'>,
  sessionId: string,
  turn?: Turn,
): Promise<Fields> {
  let output: Fields | undefined
  let expectedExit = 0
  const reader = frames(!!turn, async (value) => {
    valid(!output && value.sessionId === sessionId)
    if (!turn) {
      output = value
      return
    }
    valid(value.inputId === turn.inputId && typeof value.type === 'string' && value.type.trim())
    if (value.type === 'assistant/chunk') valid(typeof value.text === 'string')
    const event = Object.freeze(value) as TurnEvent
    if (event.type !== 'result') return turn.emit(event)
    const result = checkResult(event)
    const { status } = result.input
    expectedExit = status === 'completed' ? 0 : status === 'stopped' || status === 'cancelled' ? 130 : 1
    output = result
  })

  const exit = await transport({ ...request, stdout: reader.stdout })
  await reader.finish()
  if (exit.exitCode !== expectedExit) throw new SdkError('CLI_EXIT', exit)
  if (!output) throw new SdkError(turn ? 'MISSING_RESULT' : 'INVALID_OUTPUT', exit)
  // A valid receipt can be the only line on a duplicate. Wait for cleanup before publishing it.
  if (turn) await turn.emit(output as TurnResult)
  return output
}

export function history(value: Fields): History {
  const { events, headRevision, nextBefore } = value
  valid(
    Array.isArray(events) &&
      events.every(
        (item) =>
          object(item) &&
          count(item.revision) &&
          item.revision > 0 &&
          object(item.fact) &&
          typeof item.fact.type === 'string' &&
          item.fact.type.length,
      ),
  )
  valid(headRevision === undefined || count(headRevision))
  valid(
    nextBefore === undefined || nextBefore === null || (typeof nextBefore === 'string' && nextBefore.length),
  )
  return value as History
}

export function usage(value: Fields): UsageReport {
  valid(object(value.usage) && count(value.usage.attempts))
  for (const key of ['knownInputTokens', 'outputTokens', 'totalTokens']) {
    const tokens = value.usage[key]
    valid(tokens == null || count(tokens))
  }
  return value as UsageReport
}
