import { createHash } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { goalUsageAttribution, observedInputTokens, usageId } from '@ih-neo/model-usage'
import { goalV3RoundInputId, isGoalV3RoundInput } from './goal-v3-coordinator.mjs'
import { boundFeatureJournal } from './bound-journal.mjs'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'

const count = n => Number.isSafeInteger(n) && n >= 0
const invalid = () => localFailure('GOAL_USAGE_INVALID', '無法核對目標用量的來源。')
const keyFor = row => JSON.stringify([usageId(row), row.attempt])

// Use the existing host command identity as the first watermark, including
// for sessions metered before per-attempt observations were introduced.
export function usageCommandId(sessionId, birth, { goalId, round, inputId }) {
  const digest = createHash('sha256').update('ih-neo/goal-v3-host/v1\0')
    .update(JSON.stringify(['usage', sessionId, birth, goalId, round, inputId])).digest('hex')
  return 'goal-v3-host-usage-' + digest
}

// Keep the lifecycle journal canonical. This independent, birth-bound ledger
// stores only attempt coordinates and metering facts, never model payloads.
export function goalV3Meter(storage, root, sessionId, birth, authorize, options) {
  const header = { kind: 'ih-neo/goal-v3-usage', schema: 1, sessionId, birth }
  const directory = path.join(root, '.meter')
  const journal = options?.stateRoot
    ? boundFeatureJournal(storage, directory, birth, header, { stateRoot: options.stateRoot })
    : featureJournal(storage, directory, birth, header)

  function coordinate(ticket) {
    const { goalId, round, revision, inputId } = ticket
    if (goalV3RoundInputId({ sessionId, birth, goalId, round, revision }) !== inputId) throw invalid()
    return { goalId, round, revision, inputId }
  }
  function fold(rows, decode) {
    const turns = new Map()
    for (const row of rows) {
      const event = decode(row)
      const identity = coordinate(event)
      const turn = turns.get(identity.inputId) ?? { ...identity, attempts: new Map(), released: new Set() }
      turns.set(identity.inputId, turn)
      if (event.kind === 'usage') {
        if (!(event.knownTokens === null || count(event.knownTokens)) ||
            typeof event.complete !== 'boolean' || event.complete && event.knownTokens === null) throw invalid()
        turn.usage = event
      } else if (event.kind === 'conflict') {
        turn.conflict = event
      } else {
        const { start, step, contextRetry, attempt } = event
        if (!count(start) || !start || !count(step) || step < start || !count(attempt) || !attempt ||
            (contextRetry !== undefined && contextRetry !== 1)) throw invalid()
        const request = { sessionId, inputId: identity.inputId, purpose: 'turn', start, step, attempt,
          ...(contextRetry && { contextRetry }) }
        const key = keyFor(request)
        if (event.kind === 'reserve' && !turn.attempts.has(key)) turn.attempts.set(key, request)
        else if (event.kind === 'unsent' && turn.attempts.has(key) && !turn.released.has(key))
          turn.released.add(key)
        else throw invalid()
      }
    }
    return turns
  }
  async function reserve(ticket, request) {
    const { inputId, start, step, contextRetry, attempt } = request
    if (request.sessionId !== sessionId || inputId !== ticket.inputId || request.purpose !== 'turn' ||
        !count(start) || !start || !count(step) || step < start || !count(attempt) || !attempt) throw invalid()
    const identity = { ...coordinate(ticket), start, step, attempt, ...(contextRetry && { contextRetry }) }
    const key = keyFor(request)
    await journal.change((rows, decode) => {
      const turn = fold(rows, decode).get(inputId)
      if (turn?.usage || turn?.attempts.has(key)) throw invalid()
      return { kind: 'reserve', ...identity }
    }, authorize)
    // Only the original metering wrapper can prove cancellation before handoff.
    return async () => {
      await journal.change((rows, decode) => {
        const turn = fold(rows, decode).get(inputId)
        if (!turn?.attempts.has(key) || turn.usage || turn.released.has(key)) throw invalid()
        return { kind: 'unsent', ...identity }
      }, authorize)
    }
  }
  async function observe(ticket, usage, snapshot) {
    const identity = coordinate(ticket)
    const knownTokens = count(usage?.knownTokens) ? usage.knownTokens : null
    const next = {
      ...identity, kind: 'usage', knownTokens,
      complete: knownTokens !== null && usage.complete !== false && !usage.missing && !usage.partialAttempts,
      ...(typeof usage?.observationId === 'string' && /^goal-usage:v1:[a-f0-9]{64}$/.test(usage.observationId) &&
        { observationId: usage.observationId }),
    }
    let accepted = next
    await journal.change((rows, decode) => {
      const turn = fold(rows, decode).get(identity.inputId)
      const prior = turn?.usage
      // Clear and a late receipt can read the same prefix concurrently.
      // Only a forward update for the same reserved attempts may still apply.
      if (snapshot && (!isDeepStrictEqual(snapshot.attempts, turn?.attempts) ||
          !isDeepStrictEqual(snapshot.released, turn?.released) ||
          (!isDeepStrictEqual(snapshot.usage, prior) &&
            (prior?.complete || (prior?.knownTokens ?? 0) > (knownTokens ?? 0))))) {
        accepted = null
        return
      }
      if (turn?.conflict) { accepted = null; return }
      if (usage?.conflict) { accepted = null; return { ...next, kind: 'conflict' } }
      if (!prior) return next
      if (isDeepStrictEqual(next, prior) || knownTokens === null) { accepted = prior; return }
      if (prior.complete || knownTokens < prior.knownTokens) {
        accepted = null
        return { ...next, kind: 'conflict' }
      }
      return next
    }, authorize)
    return accepted
  }
  return { read: () => journal.read(fold), reserve, observe }
}

// Account a late receipt using the original admission, even if the current
// goal has since changed. A native receipt conflict never replaces evidence.
export function withGoalV3Receipts(ledger, store, inputFor) {
  return {
    ...ledger,
    async record(receipt) {
      if (receipt.purpose !== 'turn' || !isGoalV3RoundInput(receipt.inputId))
        return ledger.record(receipt)
      const source = inputFor(receipt.inputId)
      if (source?.origin?.kind !== 'goal' || source.start !== receipt.start) throw invalid()
      const { goalId } = source.origin
      let result
      try {
        result = await ledger.record(receipt)
      } catch (error) {
        if (error?.code === 'MODEL_USAGE_CONFLICT') {
          const disputed = goalUsageAttribution([receipt], [receipt])
          await store.accountUsage({ ...source.origin, inputId: source.inputId }, { ...disputed, conflict: true })
        }
        throw error
      }
      if (source.status !== 'started') await store.reconcileUsage(goalId)
      else if ((await store.read())?.ref.id !== goalId)
        await store.reconcileUsage(goalId, source.inputId)
      return result
    },
  }
}

async function turnEvidence(meter, ledger, sessionId, inputId) {
  const turn = (await meter.read()).get(inputId)
  const rows = []
  await ledger.visit(receipt => {
    if (receipt.purpose === 'turn' && receipt.inputId === inputId && receipt.sessionId === sessionId)
      rows.push(receipt)
  })
  return { turn, rows }
}

export async function readGoalV3TurnUsage(meter, ledger, sessionId, inputId) {
  return measureTurn(await turnEvidence(meter, ledger, sessionId, inputId))
}

// The open turn has reservations, but no charge until it settles. Read the
// entire turn once per check, including earlier tool steps and failed calls.
// A sealed transport prefix may be missing only its own terminal receipt.
export async function allowGoalV3Retry(meter, ledger, view, request) {
  if (view.goal.budgetTokens === null) return true
  const prior = view.usage
  if (prior?.pending !== 1 || prior.conflicts || prior.budget.exhausted) return false
  const evidence = await turnEvidence(meter, ledger, view.sessionId, request.inputId)
  const { turn, rows } = evidence
  if (!turn?.attempts.size || turn.usage || turn.conflict) return false
  const transport = request.outcome === 'retry-pending'
  if (transport) {
    if (!rows.some(row => isDeepStrictEqual(row, request))) return false
  } else {
    const original = usageId({ ...request, contextRetry: undefined })
    if (!rows.some(row => usageId(row) === original && row.outcome === 'failed')) return false
  }
  const total = measureTurn(evidence)
  return !total.conflict && !total.partialAttempts && total.missing === (transport ? 1 : 0) &&
    total.attempts === turn.attempts.size - turn.released.size &&
    total.knownTokens !== null && total.knownTokens < prior.budget.remainingTokens
}

function measureTurn({ turn, rows }) {
  if (!turn && !rows.length) return null
  const expected = new Map()
  const pending = new Map()
  for (const [key, request] of turn?.attempts ?? []) {
    if (turn.released.has(key)) continue
    expected.set(usageId(request), request)
    pending.set(key, usageId(request))
  }
  let conflict = !!turn?.conflict, measured = false
  const reported = new Set()
  for (const r of rows) {
    // Legacy receipts are still countable. They cannot prove that no other
    // request was issued without an independent attempt record.
    expected.set(usageId(r), r)
    if (r.contextRetry === 1) {
      const original = { ...r, contextRetry: undefined }
      expected.set(usageId(original), original)
    }
    if (r.outcome !== 'retry-pending') reported.add(usageId(r))
    for (let i = 1; i <= r.attempts.length; i++) {
      const sample = r.attempts[i - 1]
      if (sample.measurementValidity !== 'invalid' &&
          (observedInputTokens(sample) !== undefined || count(sample.outputTokens))) measured = true
      const key = keyFor({ ...r, attempt: i })
      if (turn?.attempts.size && !pending.delete(key)) conflict = true
    }
  }
  const usage = goalUsageAttribution([...expected.values()], rows)
  // Count each incomplete physical step once. A terminal receipt can
  // itself be short of an individually reserved retry attempt.
  const missing = usage.missing + new Set([...pending.values()].filter(id => reported.has(id))).size
  const complete = !!turn?.attempts.size && usage.complete && !missing && !conflict
  return { knownTokens: measured || complete ? usage.knownTokens : null, complete, missing,
    attempts: usage.attempts, partialAttempts: usage.partialAttempts, receipts: rows.length,
    observationId: usage.observationId, ...(conflict && { conflict: true }) }
}
