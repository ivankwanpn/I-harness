import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import { check, dispatcher, object, promptText, RpcError, validateInitialize, type Send } from './protocol.ts'
import { serve } from './stdio.ts'
import { workspaces } from './workspace.ts'

const stopReasons = ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'] as const
export type AcpStopReason = (typeof stopReasons)[number]

export interface AcpSessionOptions {
  readonly sessionId: string
  readonly workspace: string
  readonly additionalWorkspaces: readonly string[]
  /** Aborted on cancellation of this open or shutdown of the connection. */
  readonly signal: AbortSignal
}

export interface AcpPrompt {
  readonly text: string
  readonly signal: AbortSignal
  /** Await each write to respect stdout backpressure. */
  readonly emit: (text: string) => Promise<void>
}

export interface AcpSession {
  prompt(turn: AcpPrompt): AcpStopReason | Promise<AcpStopReason>
  dispose(): void | Promise<void>
}

export interface AcpStdioOptions {
  readonly workspace: string
  /** Other existing roots explicitly approved by the host for session/new. */
  readonly additionalWorkspaces?: readonly string[]
  readonly openSession: (options: AcpSessionOptions) => AcpSession | Promise<AcpSession>
  readonly input?: Readable
  readonly output?: Writable
}

export interface AcpConnection {
  readonly done: Promise<void>
  dispose(): Promise<void>
}

interface Session {
  driver: AcpSession
  active?: AbortController
}

async function prompt(sessionId: string, session: Session, text: string, send: Send, turn: AbortController) {
  check(!session.active, 'A prompt is already running for this session')
  session.active = turn
  let accepting = true
  let delivery = Promise.resolve()
  function emit(chunk: string) {
    if (!accepting || turn.signal.aborted) return Promise.resolve()
    if (typeof chunk !== 'string') throw new TypeError('Expected text from the driver')
    if (chunk.length) {
      delivery = send(
        {
          method: 'session/update',
          params: {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } },
          },
        },
        turn.signal,
      )
    }
    return delivery
  }

  try {
    let reason: AcpStopReason
    try {
      reason = await session.driver.prompt({ text, signal: turn.signal, emit })
    } finally {
      accepting = false
      // Delivery is ordered. On abort the queue owns any unfinished writes.
      await delivery
    }
    if (!stopReasons.includes(reason)) throw new TypeError('Invalid driver stop reason')
    return { stopReason: turn.signal.aborted ? 'cancelled' : reason }
  } catch (error) {
    if (turn.signal.aborted) return { stopReason: 'cancelled' }
    throw error
  } finally {
    delete session.active
  }
}

/** Start one ACP v1 connection. The caller retains ownership of both streams. */
export function startAcpStdio(options: AcpStdioOptions): AcpConnection {
  const { input = process.stdin, output = process.stdout, openSession } = options
  if (typeof openSession !== 'function') throw new TypeError('Expected a session factory')
  const roots = workspaces(options.workspace, options.additionalWorkspaces)
  const connection = new AbortController()
  const sessions = new Map<string, Session>()
  const releaseErrors: unknown[] = []
  let initialized = false

  async function dispose(driver: AcpSession) {
    try {
      await driver.dispose()
    } catch (error) {
      releaseErrors.push(error)
    }
  }

  const dispatch = dispatcher(
    async (method, params, send, controller) => {
      if (method === 'initialize') {
        if (initialized) throw new RpcError(-32600, 'Already initialized')
        check(object(params))
        validateInitialize(params)
        initialized = true
        return {
          protocolVersion: 1,
          agentInfo: { name: 'ih-neo-acp', version: '0.1.0-dev.0' },
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: { image: false, audio: false, embeddedContext: false },
            mcpCapabilities: { http: false, sse: false },
            sessionCapabilities: roots.capabilities,
          },
          authMethods: [],
        }
      }
      if (!initialized) throw new RpcError(-32600, 'Initialize first')
      if (method === 'session/new') {
        check(object(params))
        const selected = roots.select(params)
        const sessionId = randomUUID()
        const signal = AbortSignal.any([connection.signal, controller.signal])
        let driver: AcpSession
        try {
          driver = await openSession({ sessionId, ...selected, signal })
        } catch (error) {
          if (signal.aborted) throw new RpcError(-32800, 'Request cancelled')
          throw error
        }
        if (signal.aborted) {
          if (typeof driver?.dispose === 'function') await dispose(driver)
          throw new RpcError(-32800, 'Request cancelled')
        }
        if (typeof driver?.prompt !== 'function' || typeof driver.dispose !== 'function') {
          if (typeof driver?.dispose === 'function') await dispose(driver)
          throw new TypeError('Invalid ACP session driver')
        }
        sessions.set(sessionId, { driver })
        return { sessionId }
      }
      if (method === 'session/prompt') {
        check(object(params) && typeof params.sessionId === 'string')
        const { sessionId } = params
        const session = sessions.get(sessionId)
        if (!session) throw new RpcError(-32002, 'Resource not found', { sessionId })
        return prompt(sessionId, session, promptText(params.prompt), send, controller)
      }
      throw new RpcError(-32601, 'Method not found')
    },
    (sessionId) => sessions.get(sessionId)?.active?.abort(),
  )

  return serve(
    input,
    output,
    dispatch,
    () => {
      connection.abort()
      for (const session of sessions.values()) session.active?.abort()
    },
    async () => {
      await Promise.all(Array.from(sessions.values(), (session) => dispose(session.driver)))
      sessions.clear()
      if (releaseErrors.length) throw new AggregateError(releaseErrors, 'ACP session disposal failed')
    },
  )
}
