import { Buffer } from 'node:buffer'
import {
  DEFAULT_COMPACTION_SETTINGS,
  compactionThreshold,
  prepareCompaction,
  prepareHistorySummary,
  prepareIncrementalHistorySummary,
  shouldCompact,
  summaryInstructions,
  turnBoundary,
} from '@ih-neo/compaction'
import { historyByteBudget, DEFAULT_HISTORY_BYTES } from '@ih-neo/history-context'
import { createHash } from 'node:crypto'

const bytes = (value) => ({ unit: 'bytes', value })
const tokens = (value) => ({ unit: 'tokens', value })
const n = (v) => Number.isSafeInteger(v) && v >= 0
const sha = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const messageCost = (t) => Buffer.byteLength(JSON.stringify(t.messages))
const envelopeBytes = 256
const exchangeBytes = (id, turn) =>
  Buffer.byteLength(JSON.stringify({ ...turn, sourceSessionId: turn.sourceSessionId ?? id })) + 1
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
  settings = DEFAULT_COMPACTION_SETTINGS,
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
  const outputBytes = summaryOutputLimit(configuredBytes)
  if (!outputBytes) return { kind: 'skip', reason: 'summary-will-not-fit' }
  if ((prior?.key ?? null) !== (reading.historyBudget?.summaryKey ?? null))
    return { kind: 'skip', reason: 'selection-changed' }
  const actual = reading.inputMeter?.comparison?.reported
  const capacity = reading.capacity
  const threshold =
    n(capacity) && capacity > 0 ? Math.max(0, compactionThreshold(capacity, settings)) : undefined
  const provider =
    n(actual) && n(capacity) && capacity > 0 && reading.inputMeter?.attempts === 1
      ? {
          input: tokens(actual),
          threshold: tokens(threshold),
          active: shouldCompact(actual, capacity, settings),
        }
      : undefined
  const displaced = reading.historyBudget?.displaced
  const localHistory = !!displaced
  if (!provider?.active && !localHistory)
    return { kind: 'skip', reason: 'no-pressure-evidence' }

  // Compaction keeps a fixed recent suffix and folds the older completed prefix into one
  // checkpoint. A previous checkpoint re-summarizes only the turns kept after its cut.
  const priorCount = prior?.source?.turnCount ?? 0
  if (prior && (!n(priorCount) || priorCount > turns.length))
    return { kind: 'skip', reason: 'selection-changed' }
  if (prior && priorCount === turns.length)
    return { kind: 'skip', reason: 'no-eligible-prefix' }
  const previous = prior
    ? { summary: prior.text, firstKept: turnBoundary(turns[priorCount]) }
    : undefined
  // An explicit history budget can be far smaller than the default token retention.
  // Keep the newer suffix proportional to that configured window so a compaction can
  // still fold something; the default window keeps the package's fixed token retention.
  const keepRecentTokens =
    configuredBytes >= DEFAULT_HISTORY_BYTES
      ? settings.keepRecentTokens
      : Math.min(settings.keepRecentTokens, Math.max(1, Math.floor(configuredBytes / 8)))
  let preparation
  try {
    preparation = prepareCompaction({
      completed: turns,
      settings: { ...settings, keepRecentTokens },
      ...(previous && { previous }),
    })
  } catch {
    return { kind: 'skip', reason: 'invalid-completed-history' }
  }
  if (!preparation) return { kind: 'skip', reason: 'no-eligible-prefix' }
  const from = prior ? priorCount : 0
  const to = preparation.firstKeptIndex
  if (to <= from) return { kind: 'skip', reason: 'no-eligible-prefix' }
  const { requireKnownCapacity } = batchBudget(
    { historyBytes: configuredBytes, maxRequestBytes },
    prior,
    exchangeBytes(id, turns[from]),
  )
  const covered = [1]
  for (let i = from; i < to; i++) covered.push(covered.at(-1) + messageCost(turns[i]) - 1)
  if (covered.at(-1) <= outputBytes + envelopeBytes)
    return { kind: 'skip', reason: 'insufficient-history-savings' }
  const pressure = { provider: !!provider?.active, localHistory }
  const keptTurn = turns[to]
  const retainedFrom = {
    sourceSessionId: keptTurn.sourceSessionId ?? id,
    inputId: keptTurn.inputId,
    end: keptTurn.end,
  }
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
      pressure,
      retainedFrom,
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
