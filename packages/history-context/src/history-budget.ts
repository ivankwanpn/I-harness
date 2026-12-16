import type { HistorySelector } from '@ih-neo/contracts'

type HistoryLimits = Pick<
  Parameters<HistorySelector>[1],
  'maxHistoryBytes' | 'expandHistory' | 'fitReason'
>

/** UTF-8 bytes in the JSON array of prior public messages. The current turn is independent. */
export const DEFAULT_HISTORY_BYTES = 96 * 1024

function validBytes(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 2
}

export function historyByteBudget(value: number = DEFAULT_HISTORY_BYTES): number {
  if (!validBytes(value))
    throw Object.assign(new RangeError('History budget must fit a JSON array (at least 2 bytes).'), {
      code: 'INVALID_HISTORY_BUDGET',
      publicMessage: 'History budget must be an integer of at least 2 bytes.',
    })
  return value
}

/**
 * A measured candidate may raise only the implicit default, for this selection alone.
 * A fit reduction may also target a measured size above the implicit default: the request
 * was already planned against that larger candidate, so clamping it back to the default
 * would discard far more history than the fit needs.
 */
export function historyWindowBudget(
  bytes: number | undefined,
  { maxHistoryBytes, expandHistory, fitReason }: HistoryLimits,
) {
  const configuredBytes = historyByteBudget(bytes)
  const canExpand = bytes === undefined && (expandHistory === true || fitReason !== undefined)
  const budgetBytes =
    validBytes(maxHistoryBytes) && (maxHistoryBytes < configuredBytes || canExpand)
      ? maxHistoryBytes
      : configuredBytes
  return { budgetBytes, configuredBytes, budgetSource: bytes === undefined ? 'default' : 'explicit' } as const
}
