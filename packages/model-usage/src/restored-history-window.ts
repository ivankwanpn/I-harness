import { modelInput, type ModelRequest } from '@ih-neo/contracts'
import { isValidContextRetry } from './context-retry.ts'
import type { HistoryWindowComparison } from './history-window-comparison.ts'
import {
  isInputCoordinateOutOfOrder,
  publicMessageJson,
  readInputComparison,
  sameInputCoordinate,
} from './input-comparison.ts'
import type { UsageReceipt } from './index.ts'

export interface ProtectedHistoryRange {
  readonly sectionVersion: 2
  readonly offset: number
  /** Number of history messages, relative to offset. */
  readonly count: number
}

export interface RestoredHistoryEvidence {
  /** The host verified the protected checkpoint, same workspace/privacy scope, and the prior receipt and range binding. */
  readonly verified: true
  readonly previousBirth: string
  readonly previousReceipt: UsageReceipt
  readonly previousRange: ProtectedHistoryRange
  readonly currentBirth: string
  /** Carries the comparison attached to this exact prepared dispatch. */
  readonly currentReceipt: UsageReceipt
  /** Existing exact same-process observation, when available. */
  readonly live?: HistoryWindowComparison
}

export interface RestoredHistoryWindowCount {
  readonly kind: 'restored-count'
  readonly scope: 'protected-checkpoint'
  readonly commonMessages: number
  /** UTF-8 JSON-array size of the shared slice as serialized on the current side only. */
  readonly currentCommonJsonBytes: number
}

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const id = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const completedSingleAttempt = ({ outcome, attempts }: UsageReceipt) =>
  (outcome === 'end' || outcome === 'tools') && Array.isArray(attempts) && attempts.length === 1

/** Derive only the part of a restored canonical prefix covered by both verified history ranges. */
export function restoreHistoryWindowCount(
  request: ModelRequest,
  evidence: RestoredHistoryEvidence,
): RestoredHistoryWindowCount | undefined {
  try {
    const { verified, previousBirth, previousRange, previousReceipt, currentBirth, currentReceipt, live } =
      evidence
    if (verified !== true || live?.kind === 'compared' || !id(currentBirth) || previousBirth !== currentBirth)
      return undefined

    const {
      inputId,
      sessionId,
      start,
      step = start,
      contextRetry,
      historyMessageOffset: offset = 0,
      historyMessageCount: end,
    } = request
    const coordinate = { inputId, start, step, contextRetry }
    if (
      request.signal.aborted ||
      (request.purpose ?? 'turn') !== 'turn' ||
      !id(sessionId) ||
      !id(inputId) ||
      !count(start) ||
      start < 1 ||
      !count(step) ||
      step < start ||
      !isValidContextRetry(contextRetry, 'turn') ||
      !count(offset) ||
      !count(end) ||
      offset > end ||
      previousReceipt?.version !== 1 ||
      currentReceipt?.version !== 1 ||
      previousReceipt.purpose !== 'turn' ||
      currentReceipt.purpose !== 'turn' ||
      previousReceipt.sessionId !== sessionId ||
      currentReceipt.sessionId !== sessionId ||
      !sameInputCoordinate(currentReceipt, coordinate) ||
      !completedSingleAttempt(previousReceipt) ||
      !completedSingleAttempt(currentReceipt)
    )
      return undefined

    const input = modelInput(request)
    const comparison = readInputComparison(currentReceipt.inputComparison, { ...coordinate, purpose: 'turn' })
    if (
      comparison?.checkpoint?.state !== 'restored' ||
      !comparison.previous ||
      !sameInputCoordinate(comparison.previous, previousReceipt) ||
      isInputCoordinateOutOfOrder(comparison.previous, coordinate, 'turn') ||
      comparison.route !== 'same' ||
      comparison.instructionsChanged ||
      comparison.toolsChanged ||
      comparison.messages !== input.messages.length ||
      comparison.tools !== (input.tools?.length ?? 0) ||
      end > comparison.messages ||
      comparison.commonMessages < offset ||
      previousRange?.sectionVersion !== 2 ||
      previousRange.offset !== offset ||
      !count(previousRange.count) ||
      previousRange.count === 0 ||
      previousRange.count > comparison.previousMessages - offset
    )
      return undefined

    const commonMessages = Math.min(previousRange.count, end - offset, comparison.commonMessages - offset)
    let currentCommonJsonBytes = 2
    for (let index = 0; index < commonMessages; index++) {
      currentCommonJsonBytes +=
        Number(index > 0) + Buffer.byteLength(publicMessageJson(input.messages[offset + index]!))
    }
    if (!count(currentCommonJsonBytes)) return undefined
    return Object.freeze({
      kind: 'restored-count',
      scope: 'protected-checkpoint',
      commonMessages,
      currentCommonJsonBytes,
    })
  } catch {
    return undefined
  }
}
