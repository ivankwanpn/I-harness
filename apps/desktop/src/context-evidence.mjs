// Display only: a selected history, a sent request and a confirmed measurement
// are distinct facts. Never replace the model's request limits with UI values.
export function selectionOf(selection) {
  return { version: selection.version, key: selection.summary?.key ?? null }
}

function newer(old, row) {
  if (!old) return true
  if (old.start !== row.start) return old.start < row.start
  if (old.inputId !== row.inputId) return false
  return old.step < row.step || (old.step === row.step && (old.contextRetry ?? 0) < (row.contextRetry ?? 0))
}

// Never retain a second copy of a response, private continuation or reasoning.
function asReport(row) {
  if (row?.quality !== 'reported' || !Number.isSafeInteger(row.input) || row.input < 0) return null
  const { inputId, start, step, contextRetry, input, capacity, profile, model, quality } = row
  return { inputId, start, step, contextRetry, input, capacity, profile, model, quality }
}

function coversChoice(row, choice) {
  const history = row?.historyBudget
  if (!choice) return true
  if (!choice.key) return !history?.summaryKey && !history?.deferredSummary
  // A fresh report after deferral measures the original request, not the summary.
  const key = history?.summaryKey ?? history?.deferredSummary?.key
  const version = history?.summarySelectionVersion ?? history?.deferredSummary?.selectionVersion
  return key === choice.key && version === choice.version
}

// A selected summary may be deferred. A report for the original history
// cannot be carried across the first use of the summary (or the reverse).
function measurementsAfter(state, row) {
  const confirmed = asReport(row)
  const before = state.lastReading?.historyBudget
  const changed = !!state.lastReading && before?.summaryKey !== row.historyBudget?.summaryKey
  const pending = !coversChoice(row, state.contextChoice) || (!confirmed &&
    (state.contextPending || changed || !!reductionOf(row)))
  return {
    lastReading: row,
    lastReported: pending ? null : confirmed ?? state.lastReported ?? asReport(state.lastReading),
    contextPending: pending,
  }
}

export function restoreMeasurements(readings, selection) {
  // The host reads only the last turn, ordered by step and retry. Replay the
  // same transitions so an estimated retry can't revive its rejected attempt.
  let state = { lastReading: null, lastReported: null, contextPending: !!selection?.key, contextChoice: selection }
  for (const row of readings) state = { ...state, ...measurementsAfter(state, row) }
  return state
}

export function contextNotice(view, notice) {
  if (notice.birth && view.birth && view.birth !== notice.birth) return view
  if (notice.type === 'context/selection') {
    const choice = notice.selection
    if (!choice || choice.version <= (view.contextChoice?.version ?? 0)) return view
    return { ...view, contextChoice: choice, contextPending: true, lastReported: null }
  }
  const row = notice.reading ?? notice
  if (view.live && (row.inputId !== view.live.inputId || row.start !== view.live.start)) return view
  if (notice.type === 'model/presentation') {
    if (!newer(view.lastReading, row) || newer(row, view.modelSize ?? row)) return view
    return { ...view, ...measurementsAfter(view, row) }
  }
  if (!view.live) return view
  if (notice.type === 'context/window') {
    const previous = view.lastReading?.historyBudget?.summaryKey
    const next = notice.window?.summary?.key
    const changed = view.lastReading && previous !== next
    return { ...view, historyWindow: notice.window,
      ...(changed && { contextPending: true, lastReported: null }) }
  }
  if (notice.type === 'model/input-meter')
    return newer(view.inputMeter, row) && !newer(row, view.modelSize ?? row) ? { ...view, inputMeter: row } : view
  if (notice.type === 'model/size') {
    if (!newer(view.modelSize, row) || !newer(view.lastReading, row)) return view
    const cut = row.activeContext
    const folded = row.decision === 'selected' && cut && cut.step === row.step &&
      (cut.contextRetry ?? 0) === (row.contextRetry ?? 0)
    return { ...view, modelSize: row, ...(folded && { contextPending: true, lastReported: null }) }
  }
  return view
}

// A carried-forward epoch is not another fold. Key by the original cut,
// including its turn and retry. Only include confirmed, loaded readings.
export function reductionOf(row) {
  if (!row || row.status === 'unconfirmed' || row.status === 'streaming' || row.status === 'read-error') return
  const cut = row.activeContext
  if (cut && cut.step === row.step && (cut.contextRetry ?? 0) === (row.contextRetry ?? 0)) {
    return { id: 'fold:' + row.start + ':' + cut.epoch, kind: 'fold', row }
  }
}
