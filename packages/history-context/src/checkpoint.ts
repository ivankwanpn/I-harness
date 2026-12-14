import type { CompletedTurn } from '@ih-neo/contracts'

export type HistoryCheckpointUnit = 'bytes' | 'tokens'

export interface HistoryCheckpointSize<Unit extends HistoryCheckpointUnit = HistoryCheckpointUnit> {
  readonly unit: Unit
  readonly value: number
}

export interface HistoryCheckpointAnchor {
  readonly sourceSessionId: string
  readonly inputId: string
  readonly end: number
}

export interface HistoryCheckpointSession {
  readonly sessionId: string
  readonly sessionBirth?: string
}

export interface HistoryCheckpointInput extends HistoryCheckpointSession {
  /** Authoritative completed exchanges from the start, in conversation order. */
  readonly completed: readonly {
    readonly turn: CompletedTurn
    readonly recentCost: HistoryCheckpointSize
    readonly summaryInputCost: HistoryCheckpointSize
  }[]
  readonly previous?: HistoryCheckpointSession & { readonly through: HistoryCheckpointAnchor }
  /** Minimum recent history to keep verbatim, rounded outward to whole exchanges. */
  readonly keepRecent: HistoryCheckpointSize
  /** Available for new exchanges after reserving prior summary and request overhead. */
  readonly availableSummaryInput: HistoryCheckpointSize
  readonly pressure?: {
    /** Comparable evidence for the current route and its background threshold. */
    readonly provider?: {
      readonly input: HistoryCheckpointSize<'tokens'>
      readonly threshold: HistoryCheckpointSize<'tokens'>
    }
    /** A complete exchange omitted or reduced by the local history budget for this snapshot. */
    readonly localHistory?: HistoryCheckpointSession & { readonly displaced: HistoryCheckpointAnchor }
  }
}

interface HistoryCheckpointRange {
  readonly fromIndex: number
  readonly toIndexExclusive: number
  readonly first: HistoryCheckpointAnchor
  readonly through: HistoryCheckpointAnchor
}

interface OversizedExchange {
  readonly exchange: HistoryCheckpointAnchor
  readonly cost: HistoryCheckpointSize
  readonly available: HistoryCheckpointSize
}

interface PressureEvidence {
  readonly provider: boolean
  readonly localHistory: boolean
}

export type HistoryCheckpointResult =
  | {
      readonly kind: 'plan'
      readonly session: HistoryCheckpointSession
      readonly previousThrough?: HistoryCheckpointAnchor
      readonly pressure: PressureEvidence
      readonly summarize: HistoryCheckpointRange & { readonly inputCost: HistoryCheckpointSize }
      /** Starts at the cut, including any old exchanges deferred by the summary input budget. */
      readonly retained: HistoryCheckpointRange
      /** The suffix protected by the recent-history rule, independent of the summary input budget. */
      readonly protectedRecent: HistoryCheckpointRange
      readonly nextOversized?: OversizedExchange
    }
  | {
      readonly kind: 'skip'
      readonly reason:
        | 'invalid-completed-history'
        | 'invalid-previous-through'
        | 'no-eligible-prefix'
        | 'no-pressure-evidence'
    }
  | {
      readonly kind: 'skip'
      readonly reason: 'exchange-exceeds-summary-input'
      readonly pressure: PressureEvidence
      readonly oversized: OversizedExchange
    }

function assertSize(size: HistoryCheckpointSize, unit?: HistoryCheckpointUnit): void {
  if (
    (size?.unit !== 'bytes' && size?.unit !== 'tokens') ||
    (unit !== undefined && size.unit !== unit) ||
    !Number.isSafeInteger(size.value) ||
    size.value < 0
  )
    throw new RangeError('Expected a nonnegative safe integer history size in the required unit.')
}

function nonblank(value: string): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function sameSession(a: HistoryCheckpointSession, b: HistoryCheckpointSession): boolean {
  return a.sessionId === b.sessionId && a.sessionBirth === b.sessionBirth
}

function sourceOf(turn: CompletedTurn, sessionId: string): string {
  return turn.sourceSessionId === undefined ? sessionId : turn.sourceSessionId
}

function matches(
  anchor: HistoryCheckpointAnchor | undefined,
  sourceSessionId: string,
  turn: CompletedTurn,
): boolean {
  return (
    anchor?.sourceSessionId === sourceSessionId && anchor.inputId === turn.inputId && anchor.end === turn.end
  )
}

function isComplete(turn: CompletedTurn): boolean {
  const { start, end, admitted, messages, revisions } = turn
  const final = messages.at(-1)
  if (
    !nonblank(turn.inputId) ||
    !Number.isSafeInteger(admitted) ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    admitted <= 0 ||
    admitted >= start ||
    start >= end ||
    revisions.length !== messages.length ||
    revisions[0] !== admitted ||
    revisions.at(-1) !== end ||
    messages[0]?.role !== 'user' ||
    final?.role !== 'assistant' ||
    final.toolCalls !== undefined
  )
    return false

  let pending: Set<string> | undefined
  for (const message of messages) {
    if (message.role === 'tool') {
      if (!pending?.delete(message.callId)) return false
      continue
    }
    if (pending?.size) return false
    if (message.role !== 'assistant' || !message.toolCalls) continue
    pending ??= new Set()
    for (const call of message.toolCalls) {
      if (!nonblank(call.id) || pending.has(call.id)) return false
      pending.add(call.id)
    }
  }
  return true
}

/** Plan one advancing cut without changing or serializing the history. */
export function planHistoryCheckpoint(input: HistoryCheckpointInput): HistoryCheckpointResult {
  const { sessionId, sessionBirth, completed, previous, keepRecent, availableSummaryInput, pressure } = input
  assertSize(keepRecent)
  assertSize(availableSummaryInput)
  const provider = pressure?.provider
  if (provider) {
    assertSize(provider.input, 'tokens')
    assertSize(provider.threshold, 'tokens')
  }
  if (!nonblank(sessionId) || (sessionBirth !== undefined && !nonblank(sessionBirth)))
    return { kind: 'skip', reason: 'invalid-completed-history' }
  if (previous && (!sameSession(input, previous) || !previous.through))
    return { kind: 'skip', reason: 'invalid-previous-through' }
  const localHistory = pressure?.localHistory
  const displaced = localHistory && sameSession(input, localHistory) ? localHistory.displaced : undefined

  let priorIndex = -1
  let displacedIndex = -1
  const ends = new Map<string, number>()
  for (const [index, entry] of completed.entries()) {
    const { turn, recentCost, summaryInputCost } = entry
    const source = sourceOf(turn, sessionId)
    if (!nonblank(source) || !isComplete(turn) || turn.start <= (ends.get(source) ?? 0))
      return { kind: 'skip', reason: 'invalid-completed-history' }
    ends.set(source, turn.end)
    assertSize(recentCost, keepRecent.unit)
    assertSize(summaryInputCost, availableSummaryInput.unit)
    if (matches(previous?.through, source, turn)) priorIndex = index
    if (matches(displaced, source, turn)) displacedIndex = index
  }
  if (previous && priorIndex === -1) return { kind: 'skip', reason: 'invalid-previous-through' }

  const firstUncovered = priorIndex + 1
  if (completed.length - firstUncovered <= 1) return { kind: 'skip', reason: 'no-eligible-prefix' }

  // Deduct from the target instead of summing unbounded history sizes.
  let protectedFrom = completed.length - 1
  let recentNeeded = keepRecent.value - completed[protectedFrom]!.recentCost.value
  while (recentNeeded > 0 && protectedFrom > firstUncovered) {
    protectedFrom--
    recentNeeded -= completed[protectedFrom]!.recentCost.value
  }
  if (protectedFrom === firstUncovered) return { kind: 'skip', reason: 'no-eligible-prefix' }

  const evidence: PressureEvidence = {
    provider: provider !== undefined && provider.input.value >= provider.threshold.value,
    localHistory: displacedIndex >= firstUncovered && displacedIndex < protectedFrom,
  }
  if (!evidence.provider && !evidence.localHistory) return { kind: 'skip', reason: 'no-pressure-evidence' }

  function anchorAt(index: number): HistoryCheckpointAnchor {
    const { turn } = completed[index]!
    return { sourceSessionId: sourceOf(turn, sessionId), inputId: turn.inputId, end: turn.end }
  }

  function range(fromIndex: number, toIndexExclusive: number): HistoryCheckpointRange {
    return {
      fromIndex,
      toIndexExclusive,
      first: anchorAt(fromIndex),
      through: anchorAt(toIndexExclusive - 1),
    }
  }

  let cut = firstUncovered
  let remaining = availableSummaryInput.value
  let oversized: OversizedExchange | undefined
  for (; cut < protectedFrom; cut++) {
    const cost = completed[cut]!.summaryInputCost
    if (cost.value > remaining) {
      if (cost.value > availableSummaryInput.value) {
        oversized = { exchange: anchorAt(cut), cost: { ...cost }, available: { ...availableSummaryInput } }
        if (cut === firstUncovered)
          return { kind: 'skip', reason: 'exchange-exceeds-summary-input', pressure: evidence, oversized }
      }
      break
    }
    remaining -= cost.value
  }

  return {
    kind: 'plan',
    session: { sessionId, ...(sessionBirth === undefined ? {} : { sessionBirth }) },
    ...(previous && { previousThrough: anchorAt(priorIndex) }),
    pressure: evidence,
    summarize: {
      ...range(firstUncovered, cut),
      inputCost: { unit: availableSummaryInput.unit, value: availableSummaryInput.value - remaining },
    },
    retained: range(cut, completed.length),
    protectedRecent: range(protectedFrom, completed.length),
    ...(oversized && { nextOversized: oversized }),
  }
}
