import { addAbortListener } from 'node:events'
import { nodeTransport, type NodeCli } from './node.ts'
import {
  execute,
  history,
  usage,
  SdkError,
  type CliTransport,
  type History,
  type TurnEvent,
  type TurnResult,
  type UsageReport,
} from './protocol.ts'

export { SdkError } from './protocol.ts'
export type { NodeCli } from './node.ts'
export type {
  CliExit,
  CliRequest,
  CliTransport,
  History,
  TurnEvent,
  TurnResult,
  UsageReport,
} from './protocol.ts'

export type SessionOptions = {
  workspace: string
  sessionId: string
} & (NodeCli | { transport: CliTransport })

export interface Message {
  inputId: string
  prompt: string
  profile?: string
  model?: string
  signal?: AbortSignal
}

type Listener = (event: TurnEvent) => void | Promise<void>
const terminalEvents = new Set([
  'input/cancelled',
  'turn/stopped',
  'turn/failed',
  'turn/interrupted',
  'turn/end',
  'result',
])

export interface Session {
  readonly sessionId: string
  subscribe(listener: Listener): () => void
  send(message: Message): Promise<TurnResult>
  /** Request cancellation. Await send for the actual receipt or TURN_OUTCOME_UNKNOWN. */
  cancel(inputId: string): boolean
  /** Use limit and nextBefore for large histories, including after OUTPUT_LIMIT. */
  history(options?: { limit?: number; before?: string; signal?: AbortSignal }): Promise<History>
  usage(options?: { signal?: AbortSignal }): Promise<UsageReport>
  close(): Promise<void>
}

function argument(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || !value.isWellFormed()) {
    throw new SdkError('INVALID_ARGUMENT')
  }
  return value
}

/** Opening a handle is local. Only send starts an ask, always with the caller's stable input ID. */
export function createSession(options: SessionOptions): Session {
  if (!options) throw new SdkError('INVALID_ARGUMENT')
  const sessionId = argument(options.sessionId)
  const scope = ['--workspace=' + argument(options.workspace), '--session=' + sessionId]
  const cooperative = !('transport' in options) && options.cooperativeCancel === true
  const transport = 'transport' in options ? options.transport : nodeTransport(options)
  if (typeof transport !== 'function') throw new SdkError('INVALID_ARGUMENT')

  const listeners = new Set<Listener>()
  const pending = new Map<AbortController, Promise<void>>()
  let active: { inputId: string; controller: AbortController; settled: boolean } | undefined
  let closed = false

  async function emit(event: TurnEvent, signal: AbortSignal) {
    if (event.type === 'result' && active) active.settled = true
    const terminal = cooperative && terminalEvents.has(event.type)
    for (const listener of [...listeners]) {
      if (signal.aborted && !terminal) return
      if (!listeners.has(listener)) continue
      try {
        const response = listener(event)
        if (response?.then) {
          // A slow subscriber applies backpressure. Cancellation must still release the reader.
          const stopped = Promise.withResolvers<void>()
          const abort = addAbortListener(signal, () => stopped.resolve())
          try {
            await Promise.race([response, stopped.promise])
          } finally {
            abort[Symbol.dispose]()
          }
        }
      } catch {
        listeners.delete(listener)
      }
    }
  }

  async function run(args: string[], signal?: AbortSignal, message?: Message) {
    if (closed) throw new SdkError('CLOSED')
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new SdkError('INVALID_ARGUMENT')
    if (signal?.aborted) throw new SdkError('CANCELLED')
    if (message && active) throw new SdkError('BUSY')
    const controller = new AbortController()
    const done = Promise.withResolvers<void>()
    pending.set(controller, done.promise)
    if (message) active = { inputId: message.inputId, controller, settled: false }
    const abort = signal && addAbortListener(signal, () => controller.abort())
    try {
      const output = await execute(
        transport,
        { args, stdin: message?.prompt, signal: controller.signal },
        sessionId,
        message && { inputId: message.inputId, emit: (event) => emit(event, controller.signal) },
      )
      if (!message) controller.signal.throwIfAborted()
      return output
    } catch (error) {
      if (controller.signal.aborted) {
        if (!message) throw new SdkError('CANCELLED')
        throw new SdkError('TURN_OUTCOME_UNKNOWN', error instanceof SdkError ? error : undefined)
      }
      throw error instanceof SdkError ? error : new SdkError('TRANSPORT')
    } finally {
      abort?.[Symbol.dispose]()
      if (message) active = undefined
      pending.delete(controller)
      done.resolve()
    }
  }

  return {
    sessionId,
    subscribe(listener) {
      if (closed) throw new SdkError('CLOSED')
      if (typeof listener !== 'function') throw new SdkError('INVALID_ARGUMENT')
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async send(message) {
      if (!message) throw new SdkError('INVALID_ARGUMENT')
      const { inputId, prompt, profile, model, signal } = message
      const args = ['ask', ...scope, '--stream-json', '--input-id=' + argument(inputId)]
      if (profile !== undefined) args.push('--ih-profile=' + argument(profile))
      if (model !== undefined) args.push('--model=' + argument(model))
      return (await run(args, signal, { inputId, prompt: argument(prompt) })) as TurnResult
    },
    cancel(inputId) {
      if (!active || active.settled || active.inputId !== inputId || active.controller.signal.aborted)
        return false
      active.controller.abort()
      return true
    },
    async history({ limit, before, signal } = {}) {
      const args = ['history', ...scope, '--json', '--events']
      if (limit !== undefined) {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new SdkError('INVALID_ARGUMENT')
        args.push('--limit=' + limit)
      }
      if (before !== undefined) args.push('--before=' + argument(before))
      return history(await run(args, signal))
    },
    async usage({ signal } = {}) {
      return usage(await run(['usage', ...scope, '--json'], signal))
    },
    async close() {
      closed = true
      listeners.clear()
      for (const controller of pending.keys()) controller.abort()
      await Promise.all(pending.values())
    },
  }
}
