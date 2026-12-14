import type { ModelRequest, ToolCall, ToolDefinition } from '@ih-neo/contracts'
import type { PreparedResetEvidence } from './reset-evidence.ts'

type TextPart = { readonly type: 'text'; readonly text: string }
type ReferenceMessage =
  | { readonly role: 'user'; readonly content: string | readonly TextPart[] }
  | {
      readonly role: 'assistant'
      readonly content: string
      readonly toolCalls?: readonly {
        readonly id: string
        readonly name: string
        readonly args: unknown
      }[]
    }
  | { readonly role: 'tool'; readonly content: string; readonly toolCallId: string; readonly isError?: true }

export interface ActiveContextReferenceRequest {
  readonly systemPrompt: string
  readonly messages: readonly ReferenceMessage[]
  readonly tools: readonly ToolDefinition[]
  readonly signal: AbortSignal
}

export type PrepareActiveContextReference = (
  request: ActiveContextReferenceRequest,
) => Promise<PreparedResetEvidence>

type PendingReply = { readonly text: string; readonly calls?: readonly ToolCall[] }
export interface AuthorizedReference {
  readonly projection: string
  readonly prefix: string
  readonly messages: readonly ReferenceMessage[]
  pending: PendingReply | null
}

type CandidateMessage = {
  readonly role: string
  readonly content: unknown
  readonly toolCalls?: readonly { readonly id: string; readonly name: string; readonly args: unknown }[]
  readonly toolCallId?: string
  readonly isError?: true
  readonly providerContinuation?: unknown
  readonly thinkingBlocks?: unknown
}

const toolName = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/

// Reject executable or lossy JSON representations before giving data to the reference client.
function copyJson(value: unknown, ancestors = new Set<object>()): unknown {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return value
  if (!value || typeof value !== 'object' || ancestors.has(value)) throw new TypeError('Expected JSON')
  const array = Array.isArray(value)
  const prototype = Object.getPrototypeOf(value)
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    throw new TypeError('Expected plain JSON')
  const keys = Reflect.ownKeys(value).filter((key) => !array || key !== 'length')
  if (array && keys.length !== value.length) throw new TypeError('Expected a dense JSON array')
  ancestors.add(value)
  const entries = keys.map((key, index) => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (
      typeof key !== 'string' ||
      (array && key !== String(index)) ||
      !field?.enumerable ||
      !('value' in field)
    )
      throw new TypeError('Expected a JSON field')
    return [key, copyJson(field.value, ancestors)] as const
  })
  ancestors.delete(value)
  return Object.freeze(array ? entries.map(([, field]) => field) : Object.fromEntries(entries))
}

function ordinaryText(message: CandidateMessage): ReferenceMessage | undefined {
  if (message.toolCalls || message.providerContinuation !== undefined || message.thinkingBlocks !== undefined)
    return
  const { role, content } = message
  if (role !== 'user' && role !== 'assistant') return
  if (typeof content === 'string') return Object.freeze({ role, content })
  if (role !== 'user' || !Array.isArray(content) || content.length === 0) return
  const parts = content.map((part) => {
    if (part?.type !== 'text' || typeof part.text !== 'string') throw new TypeError('Expected text parts')
    return Object.freeze({ type: 'text' as const, text: part.text })
  })
  return Object.freeze({ role, content: Object.freeze(parts) })
}

function witnessedReply(
  messages: readonly CandidateMessage[],
  from: number,
  pending: PendingReply,
): ReferenceMessage[] | undefined {
  const assistant = messages[from]
  if (
    assistant?.role !== 'assistant' ||
    assistant.content !== pending.text ||
    assistant.providerContinuation !== undefined ||
    assistant.thinkingBlocks !== undefined
  )
    return
  if (!pending.calls) {
    // steer/applied preserves the completed answer before one or more user messages.
    if (!pending.text || assistant.toolCalls !== undefined || !messages[from + 1]) return
    return [Object.freeze({ role: 'assistant', content: pending.text })]
  }
  if (assistant.toolCalls?.length !== pending.calls.length) return
  const toolCalls = pending.calls.map((call, index) => {
    const actual = assistant.toolCalls![index]!
    if (
      actual.id !== call.id ||
      actual.name !== call.name ||
      !toolName.test(call.name) ||
      JSON.stringify(actual.args) !== call.argumentsJson
    )
      throw new TypeError('Unwitnessed tool call')
    return Object.freeze({ id: call.id, name: call.name, args: copyJson(JSON.parse(call.argumentsJson)) })
  })
  const output: ReferenceMessage[] = [
    Object.freeze({ role: 'assistant', content: pending.text, toolCalls: Object.freeze(toolCalls) }),
  ]
  for (const [index, call] of pending.calls.entries()) {
    const result = messages[from + 1 + index]
    if (result?.role !== 'tool' || result.toolCallId !== call.id || typeof result.content !== 'string') return
    output.push(
      Object.freeze({
        role: 'tool',
        content: result.content,
        toolCallId: call.id,
        ...(result.isError && { isError: true as const }),
      }),
    )
  }
  return output
}

// The only reset without an active-turn projection is the first dispatch
// after rejecting a measured expansion. Its current input must still be
// operator text. Follow-ups require this same projection and a witnessed reply.
function historyProjection(request: ModelRequest, previous: AuthorizedReference | null | undefined) {
  const w = request.historyWindow
  const boundary = request.historyMessageCount
  const offset = request.historyMessageOffset ?? 0
  if (
    request.activeContext !== undefined ||
    request.activeContextEpoch !== 1 ||
    request.purpose !== undefined ||
    request.continuation !== undefined ||
    !w ||
    w.budgetSource !== 'default' ||
    w.reason !== 'estimated-input' ||
    w.fullyRetained ||
    !Number.isSafeInteger(w.throughRevision) ||
    w.throughRevision < 1 ||
    !Number.isSafeInteger(w.selectedBytes) ||
    !Number.isSafeInteger(w.fullBytes) ||
    w.selectedBytes < 2 ||
    w.selectedBytes >= w.fullBytes ||
    boundary === undefined ||
    !Number.isSafeInteger(boundary) ||
    boundary < 0 ||
    boundary >= request.messages.length ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > boundary
  )
    return
  const projection = JSON.stringify([
    'history',
    request.activeContextEpoch,
    w.throughRevision,
    w.selectedBytes,
    boundary,
    offset,
  ])
  if (previous === undefined) {
    if (request.contextRetry !== 1 || request.messages.slice(boundary).some((m) => m.role !== 'user')) return
  } else if (request.contextRetry !== undefined || previous?.projection !== projection || !previous.pending)
    return
  return projection
}

export function canonicalResetReference(
  request: ModelRequest,
  wire: {
    readonly systemPrompt: string
    readonly messages: readonly CandidateMessage[]
    readonly tools: readonly ToolDefinition[]
  },
  previous: AuthorizedReference | null | undefined,
) {
  const context = request.activeContext
  // An exchanges projection can be entirely text just like a detached projection.
  if (request.continuation !== undefined) return
  const projection = context
    ? context.mode === 'detached' || context.mode === 'exchanges'
      ? JSON.stringify([context.mode, context.epoch, context.throughRevision])
      : undefined
    : historyProjection(request, previous)
  if (!projection) return
  try {
    // The neutral-to-wire projection drops undeclared private fields. Reject them at the source too.
    if (request.messages.some((m) => 'providerContinuation' in m || 'thinkingBlocks' in m)) return
    const same = previous?.projection === projection ? previous : undefined
    const messages: ReferenceMessage[] = same ? [...same.messages] : []
    let from = messages.length
    if (same) {
      if (!same.pending || JSON.stringify(wire.messages.slice(0, from)) !== same.prefix) return
      const reply = witnessedReply(wire.messages, from, same.pending)
      if (!reply) return
      messages.push(...reply)
      from += reply.length
    }
    const steering = same?.pending && !same.pending.calls
    for (const message of wire.messages.slice(from)) {
      // Only user steering may follow the witnessed reply.
      if (same && message.role !== 'user') return
      if (steering && (typeof message.content !== 'string' || !message.content.trim())) return
      const text = ordinaryText(message)
      if (!text) return
      messages.push(text)
    }
    // The initial text window ends at an operator message or the host's
    // checkpoint nudge. Leave assistant-prefill semantics to strict validation.
    if (messages[0]?.role !== 'user' || (!same && messages.at(-1)?.role !== 'user')) return
    const tools = wire.tools.map((tool) => {
      if (typeof tool.name !== 'string' || !toolName.test(tool.name) || typeof tool.description !== 'string')
        throw new TypeError('Expected a named tool')
      const inputSchema = copyJson(tool.inputSchema) as ToolDefinition['inputSchema']
      if (!inputSchema || inputSchema.type !== 'object') throw new TypeError('Expected an object schema')
      return Object.freeze({ name: tool.name, description: tool.description, inputSchema })
    })
    const body = Object.freeze({
      systemPrompt: wire.systemPrompt,
      messages: Object.freeze(messages),
      tools: Object.freeze(tools),
      signal: request.signal,
    })
    const authorization: AuthorizedReference = {
      projection,
      prefix: JSON.stringify(messages),
      messages: body.messages,
      pending: null,
    }
    return { body, authorization }
  } catch {
    return
  }
}
