import type { CompletedTurn, Message } from '@ih-neo/contracts'

/** One completed turn is located by its original session, input and end revision. */
export interface TurnBoundary {
  readonly sourceSessionId?: string
  readonly inputId: string
  readonly end: number
}

/**
 * A cut position inside the completed surface. `messageIndex` is the zero-based
 * index of the last covered message inside its turn; omitting it means the whole
 * turn is covered.
 */
export interface MessageBoundary extends TurnBoundary {
  readonly messageIndex?: number
}

export interface SurfacePosition {
  readonly turnIndex: number
  readonly messageIndex: number
}

export interface SurfaceMessage {
  readonly turnIndex: number
  readonly messageIndex: number
  readonly revision: number | undefined
  readonly message: Message
}

/** Token estimate used for one attached image; the local heuristic is not a provider count. */
export const IMAGE_TOKEN_ESTIMATE = 1_200

const IMAGE_CHARS = IMAGE_TOKEN_ESTIMATE * 4

const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value)

const positive = (value: unknown): value is number => integer(value) && value > 0

export const nonblank = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

/** Validate the public shape and tool pairing of one completed turn. */
export function validateCompletedTurn(turn: CompletedTurn): void {
  if (!turn || typeof turn !== 'object') throw new TypeError('Expected a completed turn.')
  if (turn.sourceSessionId !== undefined && !nonblank(turn.sourceSessionId))
    throw new TypeError('Expected a non-empty source session ID.')
  if (!nonblank(turn.inputId) || !positive(turn.end))
    throw new TypeError('Expected a completed turn with an input ID and end revision.')
  if (!Array.isArray(turn.messages) || !turn.messages.length)
    throw new TypeError('Expected a completed turn with messages.')
  if (
    !Array.isArray(turn.revisions) ||
    turn.revisions.length !== turn.messages.length ||
    turn.revisions.some((revision) => !positive(revision))
  )
    throw new TypeError('Expected one original revision for every completed message.')
  const first = turn.messages[0]
  const last = turn.messages.at(-1)
  if (first?.role !== 'user')
    throw new TypeError('A completed turn must start with a user message.')
  if (last?.role !== 'assistant' || (last.toolCalls?.length ?? 0) > 0)
    throw new TypeError('A completed turn must end with a final assistant message.')

  let pending: Set<string> | undefined
  for (const message of turn.messages) {
    if (!message || typeof message !== 'object' || typeof message.content !== 'string')
      throw new TypeError('Expected public message content.')
    if (message.role === 'tool') {
      if (!nonblank(message.callId) || !pending?.delete(message.callId))
        throw new TypeError('A completed turn has an unmatched tool result.')
      continue
    }
    if (message.role !== 'user' && message.role !== 'assistant')
      throw new TypeError('Unexpected history message role.')
    if (pending?.size) throw new TypeError('A completed turn has an unanswered tool request.')
    if (message.role !== 'assistant' || message.toolCalls === undefined) continue
    if (!Array.isArray(message.toolCalls))
      throw new TypeError('Expected an assistant tool request array.')
    if (!message.toolCalls.length) continue
    pending ??= new Set()
    for (const call of message.toolCalls) {
      if (
        !call ||
        !nonblank(call.id) ||
        !nonblank(call.name) ||
        typeof call.argumentsJson !== 'string' ||
        pending.has(call.id)
      )
        throw new TypeError('Invalid or duplicate tool call inside one assistant request.')
      pending.add(call.id)
    }
  }
  if (pending?.size) throw new TypeError('A completed turn has an unanswered tool request.')
}

export function validateCompletedTurns(turns: readonly CompletedTurn[]): void {
  if (!Array.isArray(turns)) throw new TypeError('Expected completed turns.')
  for (const turn of turns) validateCompletedTurn(turn)
}

/** Return the exact turn boundary used to locate a completed turn in compaction records. */
export function turnBoundary(turn: Pick<CompletedTurn, 'sourceSessionId' | 'inputId' | 'end'>): TurnBoundary {
  if (!turn || typeof turn !== 'object') throw new TypeError('Expected a completed turn.')
  if (turn.sourceSessionId !== undefined && !nonblank(turn.sourceSessionId))
    throw new TypeError('Expected a non-empty source session ID.')
  if (!nonblank(turn.inputId) || !positive(turn.end))
    throw new TypeError('Expected a completed turn boundary with an input ID and end revision.')
  return Object.freeze({
    ...(turn.sourceSessionId !== undefined && { sourceSessionId: turn.sourceSessionId }),
    inputId: turn.inputId,
    end: turn.end,
  })
}

/**
 * Return the boundary of the message at `messageIndex`. Turn-end cuts omit
 * `messageIndex` so a full-turn cut retains the original turn boundary shape.
 */
export function messageBoundary(
  turn: Pick<CompletedTurn, 'sourceSessionId' | 'inputId' | 'end' | 'messages'>,
  messageIndex?: number,
): MessageBoundary {
  const boundary = turnBoundary(turn)
  if (!Array.isArray(turn.messages) || !turn.messages.length)
    throw new TypeError('Expected a completed turn with messages.')
  const index = messageIndex === undefined ? turn.messages.length - 1 : messageIndex
  if (!integer(index) || index < 0 || index >= turn.messages.length)
    throw new RangeError('messageIndex is outside the completed turn.')
  return Object.freeze(
    index === turn.messages.length - 1 ? boundary : { ...boundary, messageIndex: index },
  )
}

/** Flatten completed turns into one message-level surface, preserving turns and revisions. */
export function completedSurface(turns: readonly CompletedTurn[]): readonly SurfaceMessage[] {
  validateCompletedTurns(turns)
  const surface: SurfaceMessage[] = []
  for (const [turnIndex, turn] of turns.entries())
    for (const [messageIndex, message] of turn.messages.entries())
      surface.push(
        Object.freeze({
          turnIndex,
          messageIndex,
          revision: turn.revisions[messageIndex],
          message,
        }),
      )
  return Object.freeze(surface)
}

export function sameTurnBoundary(a: TurnBoundary, b: TurnBoundary): boolean {
  return a.sourceSessionId === b.sourceSessionId && a.inputId === b.inputId && a.end === b.end
}

export function sameMessageBoundary(a: MessageBoundary, b: MessageBoundary): boolean {
  return sameTurnBoundary(a, b) && (a.messageIndex ?? null) === (b.messageIndex ?? null)
}

function turnOrigin(turn: Pick<CompletedTurn, 'sourceSessionId'>, sessionId: string): string {
  return turn.sourceSessionId ?? sessionId
}

/**
 * Locate the last covered message of a boundary and return its flat surface index.
 * A missing `messageIndex` means the whole turn is covered.
 */
export function boundaryToFlatIndex(
  turns: readonly CompletedTurn[],
  boundary: MessageBoundary,
  sessionId: string,
): number | undefined {
  validateCompletedTurns(turns)
  if (!boundary || typeof boundary !== 'object') throw new TypeError('Expected a message boundary.')
  if (!nonblank(boundary.inputId) || !positive(boundary.end))
    throw new TypeError('Expected a boundary with an input ID and end revision.')
  if (boundary.sourceSessionId !== undefined && !nonblank(boundary.sourceSessionId))
    throw new TypeError('Expected a non-empty source session ID.')
  const owner = boundary.sourceSessionId ?? sessionId
  if (!nonblank(owner)) throw new TypeError('Expected a source session ID.')
  if (
    boundary.messageIndex !== undefined &&
    (!integer(boundary.messageIndex) || boundary.messageIndex < 0)
  )
    throw new TypeError('Expected a non-negative message index.')

  let offset = 0
  for (const turn of turns) {
    if (
      turnOrigin(turn, sessionId) === owner &&
      turn.inputId === boundary.inputId &&
      turn.end === boundary.end
    ) {
      const index = boundary.messageIndex ?? turn.messages.length - 1
      if (index >= turn.messages.length)
        throw new RangeError('The boundary message index is outside the completed turn.')
      return offset + index
    }
    offset += turn.messages.length
  }
  return undefined
}

/** Return the first kept message position after a covered boundary. */
export function firstKeptAfter(
  turns: readonly CompletedTurn[],
  boundary: MessageBoundary,
  sessionId: string,
): SurfacePosition | undefined {
  const covered = boundaryToFlatIndex(turns, boundary, sessionId)
  if (covered === undefined) return undefined
  const surface = completedSurface(turns)
  const next = surface[covered + 1]
  return next ? Object.freeze({ turnIndex: next.turnIndex, messageIndex: next.messageIndex }) : undefined
}

/** Build the verbatim suffix from one message position onward. */
export function suffixTurnsFrom(
  turns: readonly CompletedTurn[],
  position: SurfacePosition,
): readonly CompletedTurn[] {
  validateCompletedTurns(turns)
  if (!position || typeof position !== 'object') throw new TypeError('Expected a surface position.')
  const { turnIndex, messageIndex } = position
  if (
    !integer(turnIndex) ||
    turnIndex < 0 ||
    turnIndex >= turns.length ||
    !integer(messageIndex) ||
    messageIndex < 0 ||
    messageIndex >= turns[turnIndex]!.messages.length
  )
    throw new RangeError('The suffix position is outside the completed history.')
  const first = turns[turnIndex]!
  const suffix: CompletedTurn[] = []
  if (messageIndex === 0) suffix.push(first)
  else
    suffix.push(
      Object.freeze({
        ...first,
        messages: Object.freeze(first.messages.slice(messageIndex)),
        revisions: Object.freeze(first.revisions.slice(messageIndex)),
      }),
    )
  for (let index = turnIndex + 1; index < turns.length; index++) suffix.push(turns[index]!)
  return Object.freeze(suffix)
}

function balancedBeforeMessages(
  messages: readonly { readonly role: string; readonly callId?: string; readonly toolCalls?: readonly { readonly id: string }[] }[],
  end: number,
): boolean {
  const pending = new Set<string>()
  for (let i = 0; i < end; i++) {
    const message = messages[i]
    if (!message) return false
    if (message.role === 'tool') {
      if (!message.callId || !pending.delete(message.callId)) return false
      continue
    }
    if (pending.size) return false
    if (message.role === 'assistant' && message.toolCalls?.length) {
      for (const call of message.toolCalls) {
        if (!call?.id || pending.has(call.id)) return false
        pending.add(call.id)
      }
    }
  }
  return pending.size === 0
}

/** True when no assistant tool call crosses the boundary before `index`. */
export function toolPairingBalancedBefore(
  surface: readonly SurfaceMessage[],
  index: number,
): boolean {
  if (!Array.isArray(surface)) throw new TypeError('Expected the completed surface.')
  if (!integer(index) || index < 0 || index > surface.length)
    throw new RangeError('The surface index is outside the completed history.')
  return balancedBeforeMessages(
    surface.map((item) => item.message),
    index,
  )
}

/** True when no assistant tool call crosses the boundary after `index`. */
export function toolPairingBalancedAfter(
  surface: readonly SurfaceMessage[],
  index: number,
): boolean {
  if (!Array.isArray(surface)) throw new TypeError('Expected the completed surface.')
  if (!integer(index) || index < 0 || index >= surface.length)
    throw new RangeError('The surface index is outside the completed history.')
  return toolPairingBalancedBefore(surface, index + 1)
}

/**
 * Estimate provider-visible tokens for one public message with the stable
 * chars/4 heuristic. This only guides cuts; it is not a billing measurement.
 */
export function estimateTokens(message: Message): number {
  if (!message || typeof message !== 'object' || typeof message.content !== 'string')
    throw new TypeError('Expected a public message.')
  let chars = message.content.length
  if (message.role === 'user') {
    if (Array.isArray(message.images)) chars += message.images.length * IMAGE_CHARS
  } else if (message.role === 'assistant') {
    for (const call of message.toolCalls ?? [])
      chars += (call?.name?.length ?? 0) + (call?.argumentsJson?.length ?? 0)
  } else if (message.role !== 'tool') {
    throw new TypeError('Unexpected history message role.')
  }
  return Math.ceil(chars / 4)
}

export function estimateConversationTokens(messages: readonly Message[]): number {
  if (!Array.isArray(messages)) throw new TypeError('Expected public messages.')
  let total = 0
  for (const message of messages) total += estimateTokens(message)
  return total
}

export function estimateTurnTokens(turn: CompletedTurn): number {
  if (!turn || !Array.isArray(turn.messages)) throw new TypeError('Expected a completed turn.')
  return estimateConversationTokens(turn.messages)
}
