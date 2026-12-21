import { isDeepStrictEqual } from 'node:util'
import { createUsageSummary, usageId } from '@ih-neo/model-usage'
import { usageExpense } from './prices.mjs'
import { localFailure } from './resource.mjs'

// Usage identity is local to a session. Two members can have identical
// input/step coordinates. Never merge by member name or summary text.
function unique(receipts) {
  const seen = new Map()
  for (const receipt of receipts) {
    const key = JSON.stringify([receipt.sessionId, usageId(receipt)])
    const prior = seen.get(key)
    if (prior && !isDeepStrictEqual(prior, receipt))
      throw localFailure('MODEL_USAGE_CONFLICT', '同一個模型步驟有多份用量收據。')
    if (!prior) seen.set(key, receipt)
  }
  return [...seen.values()]
}

function counts(receipts) {
  const meter = createUsageSummary()
  for (const receipt of receipts) meter.add(receipt)
  const { models, ...summary } = meter.snapshot()
  return summary
}

// Read only foreground calls of the original input. An idle actor can receive
// another task before the previous receipt is delivered, including on recovery.
export async function turnUsage(ledger, sessionId, inputId, start) {
  if (!inputId || !Number.isSafeInteger(start) || start < 1) return null
  const rows = []
  await ledger.visit(receipt => {
    if (receipt.sessionId === sessionId && receipt.inputId === inputId && receipt.start === start &&
        receipt.purpose === 'turn') rows.push(receipt)
  })
  if (!rows.length) return null
  return { scope: 'turn', ...counts(unique(rows)) }
}

// Keep completion messages small. Prices and detailed coverage belong to
// the on-demand breakdown, never in the durable completion identity.
export function completionUsage(usage) {
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null
  return {
    knownInputTokens: count(usage?.knownInputTokens),
    outputTokens: count(usage?.outputTokens),
    totalTokens: count(usage?.totalTokens),
    ...(usage?.scope === 'turn' && {
      scope: 'turn',
      attempts: count(usage.attempts),
      totalReports: count(usage.totalReports),
      cacheReadTokens: count(usage.cacheReadTokens),
      cacheMissTokens: count(usage.cacheMissTokens),
      cacheReadReports: count(usage.cacheReadReports),
    }),
  }
}

// A rate from the local catalog can estimate API cost. Subscription usage
// and missing coverage do not establish a cash amount, including zero.
function measured(rows, catalog, incomplete = false) {
  const {
    steps, attempts, knownInputTokens, outputTokens, totalTokens,
    cacheReadTokens, cacheMissTokens, cacheWriteTokens, inputReports,
    outputReports, totalReports, cacheReadReports, cacheMissReports, cacheWriteReports,
    pendingRetrySteps, invalidAttempts,
  } = counts(rows)
  const complete = !incomplete && attempts > 0 && totalReports === attempts &&
    !pendingRetrySteps && !invalidAttempts && totalTokens !== null
  const pricing = catalog && attempts > 0 ? usageExpense(rows, catalog).pricing : null
  const subscriptions = pricing?.billingAttempts.subscription ??
    rows.reduce((n, r) => n + (r.billingKind === 'subscription' ? r.attempts.length : 0), 0)
  const billing = attempts && subscriptions === attempts ? 'subscription'
    : attempts && pricing?.billingAttempts.api === attempts ? 'api' : 'unknown'
  return {
    steps, attempts, knownInputTokens, outputTokens, knownTotalTokens: totalTokens, complete,
    cacheReadTokens, cacheMissTokens, cacheWriteTokens,
    inputReports, outputReports, totalReports, cacheReadReports, cacheMissReports, cacheWriteReports,
    billing,
    estimatedCosts: complete && billing === 'api' && pricing?.pricedAttempts === attempts && pricing.costs.length
      ? pricing.costs : null,
  }
}

// The turn log supplies expected requests. Missing, pending, or unmatched
// receipts must never turn an otherwise known subtotal into a complete one.
export async function agentTurnRecords(ledger, id, history, signal) {
  // A queued report may be retired because the lead already read it in
  // wait_agent. It has no turn/start and cannot have a model receipt.
  const turns = new Map(history.inputs
    .filter(input => input.status !== 'cancelled' || input.start !== undefined)
    .map(input => [input.inputId, {
      start: input.start, status: input.status, expected: 0, rows: [],
    }]))
  for (let i = 1; i <= history.headRevision; i++) {
    signal?.throwIfAborted()
    const fact = history.entryAt(i).record.fact
    if (fact.type !== 'tool/request' && fact.type !== 'turn/end') continue
    const turn = turns.get(fact.inputId)
    if (turn && turn.start === fact.start) turn.expected++
  }
  const observed = []
  let unmatched = false
  await ledger.visit(receipt => {
    signal?.throwIfAborted()
    if (receipt.purpose !== 'turn') return
    const turn = turns.get(receipt.inputId)
    if (!turn || receipt.sessionId !== id || receipt.start !== turn.start) {
      unmatched = true
      return
    }
    observed.push(receipt)
  })
  const rows = unique(observed)
  for (const row of rows) turns.get(row.inputId).rows.push(row)
  const all = [...turns.values()]
  for (const turn of all) {
    // The ledger visits ordinary calls, recoveries and pending attempts in separate groups.
    // Restore dispatch order so a recovery follows its rejected call at the same step.
    turn.rows.sort((a, b) => a.step - b.step || (a.contextRetry ?? 0) - (b.contextRetry ?? 0))
    const missingOriginal = turn.rows.some((row, i, rows) => row.contextRetry === 1 &&
      (rows[i - 1]?.outcome !== 'failed' || rows[i - 1].step !== row.step))
    const terminal = turn.rows.filter(row => ['tools', 'end'].includes(row.outcome))
    turn.incomplete = turn.status !== 'completed' || missingOriginal || !turn.expected ||
      terminal.length !== turn.expected || !terminal.some(row => row.outcome === 'end')
  }
  return { rows, turns: all, incomplete: unmatched || !all.length || all.some(turn => turn.incomplete) }
}

export function agentUsageDetails(records, catalog) {
  const { rows, turns, incomplete } = records
  const cap = 20
  const start = Math.max(0, turns.length - cap)
  return {
    ...measured(rows, catalog, incomplete),
    turnCount: turns.length,
    turns: turns.slice(start).map((turn, i) => {
      const last = turn.rows.at(-1)?.inputComparison
      return {
        number: start + i + 1, status: turn.status,
        ...measured(turn.rows, catalog, turn.incomplete),
        lastToolCount: last?.tools ?? null, lastMessageCount: last?.messages ?? null,
      }
    }),
  }
}

export function teamUsageDetails(sources, catalog) {
  const rows = unique(sources.flatMap(source => source.records?.rows ?? []))
  const byAgent = sources.map(({ memberId, isRoot, records }) => ({
    memberId, isRoot, turns: records?.turns.length ?? null,
    ...measured(records?.rows ?? [], catalog, !records || records.incomplete),
  }))
  return {
    scope: 'conversation-turns', ...measured(rows, catalog,
      !byAgent.some(agent => agent.isRoot) || byAgent.some(agent => !agent.complete)),
    byAgent,
  }
}
