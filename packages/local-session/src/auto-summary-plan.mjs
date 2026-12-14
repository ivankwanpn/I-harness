import { Buffer } from 'node:buffer'
import { historyByteBudget, DEFAULT_HISTORY_BYTES, planHistoryCheckpoint } from '@ih-neo/history-context'
import { prepareHistorySummary, prepareIncrementalHistorySummary } from '@ih-neo/history-summary'
import { createHash } from 'node:crypto'

const bytes = (value) => ({ unit: 'bytes', value })
const tokens = (value) => ({ unit: 'tokens', value })
const n = (v) => Number.isSafeInteger(v) && v >= 0
const sha = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const messageCost = (t) => Buffer.byteLength(JSON.stringify(t.messages))
const envelopeBytes = 256
const exchangeBytes = (id, turn) =>
  Buffer.byteLength(JSON.stringify({ ...turn, sourceSessionId: turn.sourceSessionId ?? id })) + 1
import { automaticSummaryPrompt, summaryInstructions } from './prompts.mjs'
export { automaticSummaryPrompt }

export function routeProof(client) {
  const b = client?.binding
  if (!b?.fingerprint || !client.protocol || !b.model) return
  return {
    profile: b.profile ?? null,
    model: b.model,
    protocol: client.protocol,
    fingerprint: b.fingerprint,
    reasoningEffort: b.reasoningEffort ?? null,
  }
}
export function sameRoute(a, b) {
  return (
    !!a &&
    !!b &&
    ['profile', 'model', 'protocol', 'fingerprint', 'reasoningEffort'].every(
      (k) => (a[k] ?? null) === (b[k] ?? null),
    )
  )
}
export function summaryInput({ id, birth, turns, through, selection, prior, outputBytes }) {
  const recipeId =
    'neo-automatic-summary-v2-' + sha([selection, summaryInstructions(outputBytes, true), outputBytes])
  const options = {
    sessionId: id,
    sessionBirth: birth,
    completed: turns,
    through,
    recipeId,
    maxSummaryBytes: outputBytes,
  }
  if (!prior) return prepareHistorySummary(options)
  return prepareIncrementalHistorySummary({
    ...options,
    previous: {
      sessionId: id,
      sessionBirth: birth,
      completed: turns,
      through: prior.source.through,
      record: prior,
    },
  })
}
export function summaryOutputLimit(historyBytes) {
  const limit = Math.floor(historyBytes / 4)
  return historyBytes - limit > envelopeBytes ? limit : 0
}

function batchBudget({ historyBytes, maxRequestBytes }, prior, firstBytes) {
  const overhead = envelopeBytes + (prior ? Buffer.byteLength(JSON.stringify(prior.text)) : 0)
  // Without a packet limit, one larger whole exchange needs a verifiable model capacity.
  const target = Math.max(DEFAULT_HISTORY_BYTES, historyByteBudget(historyBytes))
  const minimum = firstBytes + overhead
  const available = maxRequestBytes ?? Math.max(target, minimum)
  return {
    availableSummaryInput: bytes(Math.max(0, available - overhead)),
    requireKnownCapacity: maxRequestBytes === undefined && minimum > target,
  }
}

export function resumeRequiresKnownCapacity(id, turns, prior, budget, liveLimits) {
  const firstBytes = exchangeBytes(id, turns[prior?.source.turnCount ?? 0])
  // Check independently: adding a host HTTP cap cannot waive the reservation's capacity check.
  return [budget, liveLimits].some((limits) => batchBudget(limits, prior, firstBytes).requireKnownCapacity)
}

/** Chargeable work needs positive pressure and a prefix large enough to benefit from the output budget. */
export function automaticPlan({
  id,
  birth,
  turns,
  reading,
  selection,
  prior,
  historyBytes,
  maxRequestBytes,
}) {
  if (!reading || !turns.length) return { kind: 'skip', reason: 'no-confirmed-step' }
  const last = turns.at(-1)
  if (
    (last.sourceSessionId && last.sourceSessionId !== id) ||
    reading.inputId !== last.inputId ||
    reading.start !== last.start ||
    reading.status !== 'completed'
  )
    return { kind: 'skip', reason: 'no-confirmed-step' }
  const configuredBytes = historyByteBudget(reading.historyBudget?.configuredBytes ?? historyBytes)
  // An expanded foreground window protects more original turns, but grants no extra summary capacity.
  const retentionBytes = Math.max(configuredBytes, reading.historyBudget?.budgetBytes ?? 0)
  const outputBytes = summaryOutputLimit(configuredBytes)
  if (!outputBytes) return { kind: 'skip', reason: 'summary-will-not-fit' }
  if ((prior?.key ?? null) !== (reading.historyBudget?.summaryKey ?? null))
    return { kind: 'skip', reason: 'selection-changed' }
  const actual = reading.inputMeter?.comparison?.reported
  const capacity = reading.capacity
  const provider =
    n(actual) && n(capacity) && capacity > 0 && reading.inputMeter?.attempts === 1
      ? { input: tokens(actual), threshold: tokens(Math.ceil(capacity * 0.85)) }
      : undefined
  const displaced = reading.historyBudget?.displaced
  if (!displaced && (!provider || provider.input.value < provider.threshold.value))
    return { kind: 'skip', reason: 'no-pressure-evidence' }
  // A single JSON array costs one byte plus each turn's contribution including a separator.
  const completed = turns.map((turn) => ({
    turn,
    recentCost: bytes(messageCost(turn) - 1),
    summaryInputCost: bytes(exchangeBytes(id, turn)),
  }))
  const previous = prior ? { sessionId: id, sessionBirth: birth, through: prior.source.through } : undefined
  const pressure = {
    ...(provider && { provider }),
    ...(displaced && { localHistory: { sessionId: id, sessionBirth: birth, displaced } }),
  }
  const firstUncovered = prior?.source.turnCount ?? 0
  const { availableSummaryInput, requireKnownCapacity } = batchBudget(
    { historyBytes: configuredBytes, maxRequestBytes },
    prior,
    completed[firstUncovered]?.summaryInputCost.value ?? 0,
  )
  const plan = planHistoryCheckpoint({
    sessionId: id,
    sessionBirth: birth,
    completed,
    previous,
    keepRecent: bytes(Math.ceil(retentionBytes / 2) - 1),
    availableSummaryInput,
    pressure,
  })
  if (plan.kind !== 'plan') return { kind: 'skip', reason: plan.reason }
  const from = plan.summarize.fromIndex,
    to = plan.summarize.toIndexExclusive,
    covered = [1]
  for (let i = from; i < to; i++) covered.push(covered.at(-1) + completed[i].recentCost.value)
  if (covered.at(-1) <= outputBytes + envelopeBytes)
    return { kind: 'skip', reason: 'insufficient-history-savings' }
  const at = (length) => {
    const lastIncluded = turns[from + length - 1]
    const through = {
      sourceSessionId: lastIncluded.sourceSessionId ?? id,
      inputId: lastIncluded.inputId,
      end: lastIncluded.end,
    }
    const prepared = summaryInput({ id, birth, turns, through, selection, prior, outputBytes })
    return {
      kind: 'plan',
      length,
      through,
      prepared,
      historyBytes: configuredBytes,
      outputBytes,
      worthwhile: covered[length] > outputBytes + envelopeBytes,
      requireKnownCapacity,
      pressure: { provider: plan.pressure.provider, localHistory: plan.pressure.localHistory },
      retainedFrom: { ...plan.retained.first },
      evidence: {
        turn: { inputId: last.inputId, admitted: last.admitted, start: last.start, end: last.end },
        input: {
          step: reading.step,
          tokens: n(actual) ? actual : null,
          ceiling: n(capacity) && capacity > 0 ? capacity : null,
        },
        output: {
          step: reading.step,
          tokens: n(reading.inputMeter?.reportedTotals?.output)
            ? reading.inputMeter.reportedTotals.output
            : null,
        },
        source: {
          sha256: prepared.source.sha256,
          turnCount: prepared.source.turnCount,
          messageCount: prepared.source.messageCount,
        },
      },
    }
  }
  return { ...at(to - from), at }
}

/** Locate a fitting complete prefix using prepared handles only. No candidate sends a request. */
export async function fitAutomaticPacket(plan, check, signal) {
  let probes = 0
  async function fits(candidate) {
    signal.throwIfAborted()
    probes++
    const result = await check(candidate)
    signal.throwIfAborted()
    return result
  }
  const first = await fits(plan)
  if (first === 'fits') return { ...plan, preparations: probes }
  if (first === 'unknown') return { kind: 'skip', reason: 'summary-size-unavailable', preparations: probes }
  let lo = 1,
    hi = plan.length - 1,
    chosen
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2),
      candidate = plan.at(mid),
      v = await fits(candidate)
    if (v === 'unknown') return { kind: 'skip', reason: 'summary-size-unavailable', preparations: probes }
    if (v === 'fits') {
      chosen = candidate
      lo = mid + 1
    } else hi = mid - 1
  }
  return chosen?.worthwhile
    ? { ...chosen, preparations: probes }
    : {
        kind: 'skip',
        reason: chosen ? 'insufficient-history-savings' : 'exchange-exceeds-summary-input',
        preparations: probes,
      }
}
