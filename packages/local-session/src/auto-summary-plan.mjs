import { Buffer } from 'node:buffer'
import {
  DEFAULT_COMPACTION_POLICY,
  compactionSummaryMessage,
  completedSurface,
  messageBoundary,
  prepareCompaction,
  prepareHistorySummary,
  prepareIncrementalHistorySummary,
  resolveCompactionBudgetForCapacity,
  shouldCompact,
  summaryInstructions,
  toolPairingBalancedBefore,
} from '@ih-neo/compaction'
import { historyByteBudget, DEFAULT_HISTORY_BYTES } from '@ih-neo/history-context'
import { createHash } from 'node:crypto'

const bytes = (value) => ({ unit: 'bytes', value })
const tokens = (value) => ({ unit: 'tokens', value })
const n = (v) => Number.isSafeInteger(v) && v >= 0
const sha = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const messageCost = (message) => Buffer.byteLength(JSON.stringify(message)) + 1
const envelopeBytes = 256
/** Framed checkpoint bytes above the summary's raw UTF-8 allowance, including message-list punctuation. */
const summaryFrameBytes = messageCost(compactionSummaryMessage('x')) - Buffer.byteLength('x')
/** A summary is worth paying for only when it replaces more bytes than its largest permitted framed checkpoint. */
export const worthwhileSummary = (coveredBytes, outputBytes) =>
  coveredBytes > outputBytes + summaryFrameBytes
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
    'neo-automatic-summary-v3-' + sha([selection, summaryInstructions(outputBytes, true), outputBytes])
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
  // Without a packet limit, one larger new message needs a verifiable model capacity.
  const target = Math.max(DEFAULT_HISTORY_BYTES, historyByteBudget(historyBytes))
  const minimum = firstBytes + overhead
  const available = maxRequestBytes ?? Math.max(target, minimum)
  return {
    availableSummaryInput: bytes(Math.max(0, available - overhead)),
    requireKnownCapacity: maxRequestBytes === undefined && minimum > target,
  }
}

export function resumeRequiresKnownCapacity(id, turns, prior, budget, liveLimits) {
  const surface = completedSurface(turns)
  const from = prior?.source?.messageCount ?? 0
  const first = surface[from]
  const firstBytes = first ? messageCost(first.message) : 0
  // Check independently: adding a host HTTP cap cannot waive the reservation's capacity check.
  return [budget, liveLimits].some((limits) => batchBudget(limits, prior, firstBytes).requireKnownCapacity)
}

function boundaryOf(turns, surface, index, id) {
  const item = surface[index]
  const turn = turns[item.turnIndex]
  const boundary = messageBoundary(turn, item.messageIndex)
  return {
    sourceSessionId: turn.sourceSessionId ?? id,
    inputId: turn.inputId,
    end: turn.end,
    ...(boundary.messageIndex !== undefined && { messageIndex: boundary.messageIndex }),
  }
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
  policy = DEFAULT_COMPACTION_POLICY,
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
  const knownCapacity = n(capacity) && capacity > 0
  let budget, budgetError = false
  if (knownCapacity) {
    try {
      budget = resolveCompactionBudgetForCapacity(policy, { contextWindow: capacity })
    } catch {
      budget = undefined
      budgetError = true
    }
  }
  const threshold = budget?.thresholdTokens
  const provider =
    n(actual) && budget && reading.inputMeter?.attempts === 1
      ? {
          input: tokens(actual),
          threshold: tokens(threshold),
          active: shouldCompact(actual, budget),
        }
      : undefined
  const displaced = reading.historyBudget?.displaced
  const localHistory = !!displaced
  if (!provider?.active && !localHistory)
    return { kind: 'skip', reason: budgetError ? 'invalid-compaction-policy' : 'no-pressure-evidence' }

  const surface = completedSurface(turns)
  const priorCount = prior?.source?.messageCount ?? 0
  if (prior && (!n(priorCount) || priorCount > surface.length))
    return { kind: 'skip', reason: 'selection-changed' }
  if (prior && priorCount === surface.length)
    return { kind: 'skip', reason: 'no-eligible-prefix' }
  const previous = prior ? { summary: prior.text, through: prior.source.through } : undefined
  // DSH retention scales with the routed capacity. When pressure comes only from
  // local displacement (or the route capacity is unknown), keep the byte-scaled
  // conservative tail so a small configured window can still fold older history.
  const retainTokens =
    provider?.active && budget
      ? budget.retainTokens
      : Math.min(
          budget?.retainTokens ?? 20_000,
          configuredBytes >= DEFAULT_HISTORY_BYTES
            ? 20_000
            : Math.max(1, Math.floor(configuredBytes / 8)),
        )
  let preparation
  try {
    preparation = prepareCompaction({
      sessionId: id,
      completed: turns,
      retainTokens,
      ...(previous && { previous }),
    })
  } catch {
    return { kind: 'skip', reason: 'invalid-completed-history' }
  }
  if (!preparation) return { kind: 'skip', reason: 'no-eligible-prefix' }
  const from = prior ? priorCount : 0
  const to = preparation.coveredMessages
  if (to <= from) return { kind: 'skip', reason: 'no-eligible-prefix' }

  let coveredBytes = 0
  const cutPoints = []
  for (let p = from + 1; p <= to; p++) {
    coveredBytes += messageCost(surface[p - 1].message)
    if (toolPairingBalancedBefore(surface, p)) cutPoints.push({ p, coveredBytes })
  }
  const totalCoveredBytes = cutPoints.at(-1)?.coveredBytes ?? 0
  if (!worthwhileSummary(totalCoveredBytes, outputBytes))
    return { kind: 'skip', reason: 'insufficient-history-savings' }
  const first = surface[from]
  const { requireKnownCapacity } = batchBudget(
    { historyBytes: configuredBytes, maxRequestBytes },
    prior,
    first ? messageCost(first.message) : 0,
  )
  const pressure = { provider: !!provider?.active, localHistory }
  const retained = surface[to]
  const retainedTurn = retained ? turns[retained.turnIndex] : undefined
  const retainedFrom = retainedTurn
    ? {
        sourceSessionId: retainedTurn.sourceSessionId ?? id,
        inputId: retainedTurn.inputId,
        end: retainedTurn.end,
      }
    : undefined
  const at = (length) => {
    const point = cutPoints[length - 1]
    if (!point) return undefined
    const through = boundaryOf(turns, surface, point.p - 1, id)
    const prepared = summaryInput({ id, birth, turns, through, selection, prior, outputBytes })
    return {
      kind: 'plan',
      length,
      through,
      prepared,
      historyBytes: configuredBytes,
      outputBytes,
      worthwhile: worthwhileSummary(point.coveredBytes, outputBytes),
      requireKnownCapacity,
      pressure,
      ...(retainedFrom && { retainedFrom }),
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
  return { ...at(cutPoints.length), at }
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
