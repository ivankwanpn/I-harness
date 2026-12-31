import { sameModel } from './model-choice.mjs'

const count = (n) => Number.isSafeInteger(n) && n >= 0
const ceiling = (n) => (Number.isSafeInteger(n) && n > 0 ? n : undefined)
const reported = (row) => row?.quality === 'reported' && count(row.input)

function percent(input, capacity, estimated) {
  if (!count(input) || !ceiling(capacity)) return null
  const value = Math.round((input * 100) / capacity)
  return estimated && input < capacity ? Math.min(value, 99) : value
}

function route(row) {
  const { model, profile } = row.selection ?? row
  return { model, profile: profile ?? null }
}

// Stored presentations are already scoped by the host. Check explicit session
// identities too, before comparing revisions (which are only session-local).
const sameSession = (a, b) =>
  (a.sessionId == null || b.sessionId == null || a.sessionId === b.sessionId) &&
  (a.birth == null || b.birth == null || a.birth === b.birth)
const sameTurn = (a, b) => a.start === b.start && a.inputId === b.inputId
function order(a, b) {
  if (a.start != null && b.start != null && a.start !== b.start) return a.start - b.start
  return (a.step ?? -1) - (b.step ?? -1) || (a.contextRetry ?? 0) - (b.contextRetry ?? 0)
}
function newest(a, b) {
  return !b || (a && order(a, b) >= 0) ? a : b
}
function sameRequest(a, b) {
  return a && b && sameSession(a, b) && sameTurn(a, b) && order(a, b) === 0 && sameModel(route(a), route(b))
}

// A retry replaces its rejected attempt; it is not an ordinary next step.
function continues(report, next, capacity) {
  return (
    report.model && sameModel(route(report), route(next)) && sameSession(report, next) &&
    (report.start == null || report.start !== next.start || sameTurn(report, next)) &&
    !next.contextRetry && order(next, report) > 0 &&
    ceiling(capacity) && report.capacity === capacity
  )
}

function meterBudget(meter, capacity) {
  const b = meter?.breakdown
  if (count(b?.total) && (b.coverage == null || b.coverage === 'complete'))
    return { input: b.total, capacity: ceiling(meter.capacity ?? capacity) }
}

// Only whole-request local estimates, never provider totals or projections.
function localBudget(measurement, reading, meter) {
  if (measurement?.coverage === 'complete' && count(measurement.estimatedInputTokens))
    return { input: measurement.estimatedInputTokens, capacity: ceiling(measurement.inputCeilingTokens) }
  return meterBudget(reading?.inputMeter, reading?.capacity) ??
    meterBudget(meter, measurement?.inputCeilingTokens ?? reading?.capacity)
}

export function contextIndicatorValue(view, current) {
  const live = view?.live, waiting = view?.contextPending === true
  const inSession = (row) => row && sameSession(view, row) && (!live || (
    sameSession(live, row) && (sameTurn(row, live) || row.start < live.start) &&
    (!live.contextRetry || order(row, live) >= 0)
  ))
  const inTurn = (row) => inSession(row) && (!live || (sameTurn(row, live) && order(row, live) >= 0))
  const prior = inSession(view?.lastReported) && reported(view.lastReported) ? view.lastReported : null
  const last = inSession(view?.lastReading) ? view.lastReading : prior
  const size = inTurn(view?.modelSize) ? view.modelSize : null
  const meter = inTurn(view?.inputMeter) ? view.inputMeter : null

  // Pick one dispatch before looking at the selected route. A route mismatch
  // must not resurrect a superseded measurement or blocked notice.
  const latest = newest(size, newest(last, meter))
  const matches = latest && (!current || sameModel(route(latest), route(current))) &&
    (!live?.selection || sameModel(route(latest), route(live)))
  const blocked = !!matches && latest === size && size.decision === 'blocked'
  const measurement = latest === size ? size?.measurement : undefined
  const limit = measurement?.inputCeilingTokens
  const reading = !blocked && sameRequest(last, latest) &&
    (limit == null || last.capacity == null || limit === last.capacity) ? last : null

  // After a cut, an older receipt (including its breakdown) no longer describes
  // the context. A newly prepared request can still show its own safety budget.
  const fresh = matches && inTurn(latest) && (!waiting || !last || order(latest, last) > 0)
  const liveMeter = !blocked && sameRequest(meter, latest) ? meter.meter : undefined
  const budget = fresh ? localBudget(measurement, reading, liveMeter) : undefined
  const estimate = budget ?? {
    input: reading?.quality === 'estimated' && count(reading.input) ? reading.input : undefined,
    capacity: limit ?? reading?.capacity,
  }

  // Keep an entire reported pair across ordinary steps. An intervening estimate
  // can confirm continuity, but must never supply the denominator of a report.
  const report = reported(last) ? last : prior
  const keep = matches && !waiting && !blocked && report && (
    reading === report || (
      continues(report, latest, limit ?? reading?.capacity ?? budget?.capacity) &&
      (last === report || last === latest || continues(report, last, last.capacity))
    )
  )
  const main = keep ? report : fresh && !waiting ? estimate : undefined
  const input = main?.input, capacity = ceiling(main?.capacity)
  return {
    input,
    capacity,
    value: percent(input, capacity, !keep),
    estimated: !keep,
    blocked,
    model: matches ? route(latest).model : undefined,
    waiting,
    safetyInput: budget?.input,
    safetyCapacity: budget?.capacity,
    safetyValue: percent(budget?.input, budget?.capacity, true),
  }
}
