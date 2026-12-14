import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { readRecordedTurnEvidence } from '@ih-neo/history-context'
import { withResource } from './resource.mjs'

export const missingTurnEvidence = Object.freeze({ kind: 'unavailable', reason: 'receipt-unavailable' })

/** Resolve one receipt against its native birth. Reuse that immutable snapshot while paging. */
export async function openRecordedEvidence(location, selector, signal) {
  signal.throwIfAborted()
  const { inputId, start, step, contextRetry } = selector ?? {}
  if (
    typeof inputId !== 'string' ||
    !inputId ||
    !Number.isSafeInteger(start) ||
    start < 1 ||
    !Number.isSafeInteger(step) ||
    step < start ||
    (contextRetry !== undefined && contextRetry !== 1)
  )
    return
  const reader = await location.read(true)
  if (!reader) return
  return withResource(reader, async (log) => {
    const row = (await location.display(log, [inputId])).find(
      (r) => r.start === start && r.step === step && r.contextRetry === contextRetry,
    )
    signal.throwIfAborted()
    if (!row?.activeContext || row.activeContext.step > row.step) return
    const cut = row.activeContext,
      { entryAt } = openTextEventHistory(log)
    const scope = {
      inputId,
      start,
      step: cut.step,
      throughRevision: cut.throughRevision,
      coveredBatches: cut.coveredBatches,
      coveredCalls: cut.coveredCalls,
      coveredErrors: cut.coveredErrors,
    }
    return (query, pageSignal = signal) => {
      signal.throwIfAborted()
      const pageQuery =
        query?.kind === 'list' ? { fromBatch: 1, throughBatch: scope.coveredBatches, ...query } : query
      return readRecordedTurnEvidence(scope, entryAt, pageQuery, pageSignal)
    }
  })
}
