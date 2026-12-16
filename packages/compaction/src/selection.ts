import type { CompletedTurn, Message } from '@ih-neo/contracts'
import { compactionSummaryMessage } from './prompt.ts'
import {
  boundaryToFlatIndex,
  completedSurface,
  estimateTokens,
  toolPairingBalancedBefore,
  type MessageBoundary,
  type SurfaceMessage,
  type SurfacePosition,
} from './surface.ts'

/** A previously applied compaction checkpoint. */
export interface PreviousCompaction {
  readonly summary: string
  readonly through: MessageBoundary
}

export interface CompactionSelectionInput {
  readonly sessionId: string
  readonly completed: readonly CompletedTurn[]
  /** Tokens of recent surface kept verbatim; zero keeps only the last message. */
  readonly retainTokens: number
  readonly previous?: PreviousCompaction
}

export interface CompactionSelection {
  /** First kept message position; messages from here on stay verbatim. */
  readonly firstKept: SurfacePosition
  /** Flat message index of the first kept message. */
  readonly firstKeptIndex: number
  /** Last covered message; the summary record's `through`. */
  readonly through: MessageBoundary
  /** New source messages folded into this pass (after the previous cut). */
  readonly messagesToSummarize: readonly SurfaceMessage[]
  readonly previousSummary?: string
  /** Estimated tokens replaced by the new summary (previous summary message + new messages). */
  readonly tokensBefore: number
  /** Total covered messages in the new prefix. */
  readonly coveredMessages: number
  /** Turns touched by the new prefix. */
  readonly coveredTurns: number
  /** Estimated tokens of the logical surface used for the decision. */
  readonly surfaceTokens: number
  readonly retainTokens: number
  readonly keptTokens: number
}

const nonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function sourceBoundary(
  turn: CompletedTurn,
  messageIndex: number,
  sessionId: string,
  lastIndex: number,
): MessageBoundary {
  return Object.freeze({
    sourceSessionId: turn.sourceSessionId ?? sessionId,
    inputId: turn.inputId,
    end: turn.end,
    ...(messageIndex === lastIndex ? {} : { messageIndex }),
  })
}

/**
 * Decide which message span to compact. The walk starts at the newest surface
 * message and accumulates estimated tokens until the recent tail budget is
 * met, then snaps left to the nearest tool-pair boundary. A previous checkpoint
 * becomes one summary node at the front, so only messages after its cut are
 * folded into the next summary.
 */
export function prepareCompaction(input: CompactionSelectionInput): CompactionSelection | undefined {
  if (!input || typeof input !== 'object') throw new TypeError('Expected compaction input.')
  const { sessionId, completed, retainTokens, previous } = input
  if (typeof sessionId !== 'string' || !sessionId.trim())
    throw new TypeError('Expected a session ID for compaction.')
  if (!nonNegativeInteger(retainTokens))
    throw new RangeError('retainTokens must be a non-negative integer.')
  const surface = completedSurface(completed)
  if (!surface.length) return undefined

  let startIndex = 0
  let previousSummary: string | undefined
  let logical: readonly SurfaceMessage[]
  if (previous !== undefined) {
    if (!previous || typeof previous !== 'object' || typeof previous.summary !== 'string' || !previous.summary.trim())
      throw new TypeError('Expected a previous compaction summary.')
    const covered = boundaryToFlatIndex(completed, previous.through, sessionId)
    if (covered === undefined)
      throw new RangeError('The previous compaction boundary is absent from this history.')
    startIndex = covered + 1
    if (startIndex >= surface.length) return undefined
    previousSummary = previous.summary
    const summaryMessage: Message = Object.freeze({ role: 'user', content: previous.summary })
    logical = [
      Object.freeze({ turnIndex: -1, messageIndex: -1, revision: undefined, message: summaryMessage }),
      ...surface.slice(startIndex),
    ]
  } else {
    logical = surface
  }

  let accumulated = 0
  let keep = logical.length
  for (let index = logical.length - 1; index >= 0; index -= 1) {
    accumulated += estimateTokens(logical[index]!.message)
    keep = index
    if (accumulated >= retainTokens) break
  }
  if (keep <= 0) return undefined
  while (keep > 0 && !toolPairingBalancedBefore(logical, keep)) keep -= 1
  if (keep <= 0) return undefined

  const originalKeep = previous === undefined ? keep : startIndex + keep - 1
  if (originalKeep <= startIndex || originalKeep >= surface.length) return undefined
  if (!toolPairingBalancedBefore(surface, originalKeep)) return undefined

  const lastCovered = surface[originalKeep - 1]!
  const firstKeptSurface = surface[originalKeep]!
  const coveredTurn = completed[lastCovered.turnIndex]!
  const through = sourceBoundary(
    coveredTurn,
    lastCovered.messageIndex,
    sessionId,
    coveredTurn.messages.length - 1,
  )
  const surfaceTokens = logical.reduce((total, item) => total + estimateTokens(item.message), 0)
  const tokensBefore = logical
    .slice(0, keep)
    .reduce((total, item) => total + estimateTokens(item.message), 0)
  const keptTokens = logical
    .slice(keep)
    .reduce((total, item) => total + estimateTokens(item.message), 0)

  return Object.freeze({
    firstKept: Object.freeze({
      turnIndex: firstKeptSurface.turnIndex,
      messageIndex: firstKeptSurface.messageIndex,
    }),
    firstKeptIndex: originalKeep,
    through,
    messagesToSummarize: Object.freeze(surface.slice(startIndex, originalKeep)),
    ...(previousSummary !== undefined && { previousSummary }),
    tokensBefore,
    coveredMessages: originalKeep,
    coveredTurns: lastCovered.turnIndex + 1,
    surfaceTokens,
    retainTokens,
    keptTokens,
  })
}

export interface CompactionCheckpoint {
  readonly summary: string
  /** Last covered message. The first kept message is the next surface position. */
  readonly through: MessageBoundary
}

export interface AppliedCompaction {
  readonly messages: readonly Message[]
  /** Flat message index of the first kept message. */
  readonly firstKeptIndex: number
  readonly coveredMessages: number
  /** Turns touched by the covered prefix. */
  readonly coveredTurns: number
  readonly keptMessages: number
  readonly keptTurns: number
}

/**
 * Project a message-level checkpoint onto a completed history: one framed
 * summary user message followed by every message from the first kept position
 * onward. Returns undefined when the boundary is absent.
 */
export function applyCompaction(
  completed: readonly CompletedTurn[],
  checkpoint: CompactionCheckpoint,
  sessionId: string,
): AppliedCompaction | undefined {
  if (!checkpoint || typeof checkpoint !== 'object' || typeof checkpoint.summary !== 'string' || !checkpoint.summary.trim())
    throw new TypeError('Expected a compaction checkpoint with a non-empty summary.')
  if (typeof sessionId !== 'string' || !sessionId.trim())
    throw new TypeError('Expected a session ID for compaction.')
  const surface = completedSurface(completed)
  const covered = boundaryToFlatIndex(completed, checkpoint.through, sessionId)
  if (covered === undefined) return undefined
  const firstKeptIndex = covered + 1
  const messages = [
    compactionSummaryMessage(checkpoint.summary),
    ...surface.slice(firstKeptIndex).map((item) => item.message),
  ]
  const coveredTurns = covered >= 0 ? surface[covered]!.turnIndex + 1 : 0
  const keptStart = surface[firstKeptIndex]
  return Object.freeze({
    messages: Object.freeze(messages),
    firstKeptIndex,
    coveredMessages: firstKeptIndex,
    coveredTurns,
    keptMessages: surface.length - firstKeptIndex,
    keptTurns: keptStart ? completed.length - keptStart.turnIndex : 0,
  })
}
