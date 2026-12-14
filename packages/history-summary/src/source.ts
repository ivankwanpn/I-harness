import { createHash } from 'node:crypto'
import { isProxy } from 'node:util/types'

/** Structural subset of Neo's public messages. The transcript retains their full JSON data. */
export type HistoryMessage =
  | {
      readonly role: 'user'
      readonly content: string
      readonly images?: readonly unknown[]
      readonly imageInputId?: string
      readonly imageDelivery?: 'reference'
      readonly source?: 'workspace'
    }
  | {
      readonly role: 'assistant'
      readonly content: string
      readonly toolCalls?: readonly {
        readonly id: string
        readonly name: string
        readonly argumentsJson: string
      }[]
    }
  | {
      readonly role: 'tool'
      readonly content: string
      readonly callId: string
      readonly isError?: boolean
      readonly errorCode?: string
    }

export interface TurnBoundary {
  readonly sourceSessionId?: string
  readonly inputId: string
  readonly end: number
}

export interface CompletedExchange extends TurnBoundary {
  readonly admitted: number
  readonly start: number
  readonly revisions: readonly number[]
  readonly messages: readonly HistoryMessage[]
}

export interface HistoryPrefixInput {
  readonly sessionId: string
  /** Stable journal incarnation when the caller can reuse a session name. */
  readonly sessionBirth?: string
  /** Authoritative completed turns in conversation order, starting at the beginning. */
  readonly completed: readonly CompletedExchange[]
  /** Inclusive cut. An omitted sourceSessionId means the current session. */
  readonly through: TurnBoundary
}

export interface HistorySummarySource {
  readonly sessionId: string
  readonly sessionBirth?: string
  readonly first: Readonly<Required<TurnBoundary>>
  readonly through: Readonly<Required<TurnBoundary>>
  readonly turnCount: number
  readonly messageCount: number
  readonly sha256: string
}

export const nonblank = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

function ownData(object: object, key: string) {
  const property = Object.getOwnPropertyDescriptor(object, key)
  if (!property || !('value' in property)) throw new TypeError('History must contain plain JSON data.')
  return property.value as unknown
}

// Copy enumerable JSON fields in stable key order. Optional undefined object
// fields have the same representation after a JSON round trip. Never call toJSON.
function copyData(value: unknown, ancestors: Set<object>, onProxy?: () => void): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'object' || ancestors.has(value))
    throw new TypeError('History must be acyclic JSON data.')
  if (onProxy && isProxy(value)) onProxy()
  ancestors.add(value)
  let copy: unknown
  if (Array.isArray(value)) {
    const items = []
    for (let i = 0; i < value.length; i++) items.push(copyData(ownData(value, String(i)), ancestors, onProxy))
    copy = items
  } else {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null)
      throw new TypeError('Expected a plain JSON object.')
    const fields: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(value).sort()) {
      const field = ownData(value, key)
      if (field !== undefined) fields[key] = copyData(field, ancestors, onProxy)
    }
    copy = fields
  }
  ancestors.delete(value)
  return copy
}

export const canonicalJson = (value: unknown, onProxy?: () => void): string =>
  JSON.stringify(copyData(value, new Set(), onProxy))

const revision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function validateExchange(turn: CompletedExchange) {
  const { messages, revisions, admitted, start, end } = turn
  const final = Array.isArray(messages) ? messages.at(-1) : undefined
  // Applied steering can put a lower revision after a higher one. Each
  // interior message still has its own revision between start and end.
  if (
    !nonblank(turn.inputId) ||
    !revision(admitted) ||
    !revision(start) ||
    !revision(end) ||
    admitted >= start ||
    start >= end ||
    !Array.isArray(messages) ||
    messages.length < 2 ||
    !Array.isArray(revisions) ||
    revisions.length !== messages.length ||
    revisions[0] !== admitted ||
    revisions.at(-1) !== end ||
    revisions.some(
      (r, i) => !revision(r) || (i > 0 && i < revisions.length - 1 && (r <= start || r >= end)),
    ) ||
    new Set(revisions).size !== revisions.length ||
    messages[0]?.role !== 'user' ||
    final?.role !== 'assistant' ||
    'toolCalls' in final
  )
    throw new TypeError('Expected a completed exchange with its original message revisions.')

  const pending = new Set<string>()
  for (const message of messages) {
    if (!message || typeof message.content !== 'string')
      throw new TypeError('Expected public message content.')
    if (message.role === 'tool') {
      if ('toolCalls' in message || !pending.delete(message.callId))
        throw new TypeError('Unmatched tool result.')
      continue
    }
    if (pending.size) throw new TypeError('A tool request is missing a result.')
    if ('callId' in message || (message.role !== 'assistant' && message.role !== 'user'))
      throw new TypeError('Unexpected history message role or call ID.')
    if (!('toolCalls' in message)) continue
    if (message.role !== 'assistant' || !Array.isArray(message.toolCalls) || !message.toolCalls.length)
      throw new TypeError('Expected an assistant tool request.')
    for (const call of message.toolCalls) {
      if (
        !call ||
        !nonblank(call.id) ||
        !nonblank(call.name) ||
        typeof call.argumentsJson !== 'string' ||
        pending.has(call.id)
      )
        throw new TypeError('Invalid or duplicate tool call within one request.')
      pending.add(call.id)
    }
  }
  if (pending.size) throw new TypeError('The completed boundary still has unanswered tool calls.')
}

function projection({ sessionId, sessionBirth, completed, through }: HistoryPrefixInput) {
  if (
    !nonblank(sessionId) ||
    (sessionBirth !== undefined && !nonblank(sessionBirth)) ||
    !through ||
    typeof through !== 'object' ||
    !Array.isArray(completed)
  )
    throw new TypeError('Expected a session and an exact completed-turn boundary.')

  const owner = { sessionId, ...(sessionBirth !== undefined && { sessionBirth }) }
  const targetInput = ownData(through, 'inputId')
  const targetEnd = ownData(through, 'end')
  const declaredOwner = Object.hasOwn(through, 'sourceSessionId')
    ? ownData(through, 'sourceSessionId')
    : undefined
  const targetOwner = declaredOwner === undefined ? sessionId : declaredOwner
  if (!nonblank(targetInput) || !revision(targetEnd) || !nonblank(targetOwner))
    throw new TypeError('Expected a source session, input ID and completed end revision.')
  const matches = (turn: TurnBoundary) =>
    turn.sourceSessionId === targetOwner && turn.inputId === targetInput && turn.end === targetEnd
  return { owner, completed, targetOwner, targetEnd, matches }
}

interface CapturedTurns {
  priorEnds: Map<string, number>
  turns: CompletedExchange[]
  bounds: Omit<HistorySummarySource, 'sha256'>
}

function captureTurns(
  { owner, completed, targetOwner, targetEnd, matches }: ReturnType<typeof projection>,
  previous?: CapturedTurns,
): CapturedTurns {
  if (previous && targetEnd <= (previous.priorEnds.get(targetOwner) ?? 0) && previous.turns.some(matches))
    throw new RangeError('The incremental boundary must advance beyond the previous cut.')
  const priorEnds = new Map(previous?.priorEnds)
  const turns: CompletedExchange[] = []
  let first = previous?.bounds.first
  let messageCount = previous?.bounds.messageCount ?? 0
  for (let i = previous?.bounds.turnCount ?? 0; i < completed.length; i++) {
    const turn = copyData(ownData(completed, String(i)), new Set()) as CompletedExchange
    if (!turn || typeof turn !== 'object') throw new TypeError('Expected a completed exchange.')
    const origin = turn.sourceSessionId === undefined ? owner.sessionId : turn.sourceSessionId
    if (!nonblank(origin)) throw new TypeError('Expected a source session ID.')
    validateExchange(turn)
    if (turn.start <= (priorEnds.get(origin) ?? 0))
      throw new TypeError('Completed exchanges overlap or are unordered.')
    priorEnds.set(origin, turn.end)
    turns.push({ sourceSessionId: origin, ...turn })
    messageCount += turn.messages.length
    const boundary = Object.freeze({ sourceSessionId: origin, inputId: turn.inputId, end: turn.end })
    first ??= boundary
    if (!matches(boundary)) continue
    return {
      priorEnds,
      turns,
      bounds: { ...owner, first, through: boundary, turnCount: i + 1, messageCount },
    }
  }
  throw new RangeError('The requested completed-turn boundary is absent from this history.')
}

type Owner = Pick<HistoryPrefixInput, 'sessionId' | 'sessionBirth'>

function transcript(owner: Owner, turns: CompletedExchange[]) {
  return JSON.stringify({ kind: 'historical-transcript', version: 1, ...owner, turns })
}

export function capturePrefix(input: HistoryPrefixInput) {
  const history = projection(input)
  const { turns, bounds } = captureTurns(history)
  const transcriptJson = transcript(history.owner, turns)
  return { source: Object.freeze({ ...bounds, sha256: sha256(transcriptJson) }), transcriptJson }
}

// Hash the exact v1 envelope up to the last covered turn, leaving the turns array open.
function prefixHash(owner: Owner, turnsJson: string) {
  return createHash('sha256').update(transcript(owner, []).slice(0, -2)).update(turnsJson.slice(1, -1))
}

export function capturePrevious(
  previous: HistoryPrefixInput & { readonly record: unknown },
  input: HistoryPrefixInput,
) {
  // Resolve both bindings before scanning any turns. Reading caller options may run getters.
  const prior = projection(previous)
  const next = projection(input)
  const original = captureTurns(prior)
  const turnsJson = JSON.stringify(original.turns)
  const hash = prefixHash(prior.owner, turnsJson)
  const source = Object.freeze({ ...original.bounds, sha256: hash.copy().update(']}').digest('hex') })

  // Pin the original cut and content before loading the record. Only an accessor
  // or proxy can run caller code while reading otherwise plain record data.
  const field = isProxy(previous) ? undefined : Object.getOwnPropertyDescriptor(previous, 'record')
  let recheck = !field || !('value' in field)
  const recordJson = canonicalJson(previous.record, () => {
    recheck = true
  })
  if (recheck && JSON.stringify(captureTurns(prior).turns) !== turnsJson)
    throw new TypeError('The previous history changed while reading the summary record.')

  function extend() {
    // Only a single projection in this preparation can continue the validated scan.
    // Independent projections must also resolve and validate every inherited turn.
    const sameSession = next.owner.sessionId === source.sessionId
    const sameBirth = next.owner.sessionBirth === source.sessionBirth
    const shared = sameSession && sameBirth && next.completed === prior.completed
    const target = captureTurns(next, shared ? original : undefined)
    if (sameSession && !sameBirth)
      throw new TypeError('Rebind the previous summary before continuing the same session under a new birth.')
    const count = source.turnCount
    if (target.bounds.turnCount <= count)
      throw new RangeError('The incremental boundary must advance beyond the previous cut.')
    if (!shared && JSON.stringify(target.turns.slice(0, count)) !== turnsJson)
      throw new TypeError('The target history must preserve the previous completed prefix.')

    const turns = shared ? target.turns : target.turns.slice(count)
    // A fork has a different envelope, but the resolved prefix bytes must be identical.
    const full = sameSession ? hash.copy() : prefixHash(next.owner, turnsJson)
    const digest = full.update(',').update(JSON.stringify(turns).slice(1)).update('}').digest('hex')
    return { source: Object.freeze({ ...target.bounds, sha256: digest }), turns }
  }

  return { source, recordJson, extend }
}
