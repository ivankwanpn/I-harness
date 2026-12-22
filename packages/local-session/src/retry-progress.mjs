import { createHash } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { boundFeatureJournal } from './bound-journal.mjs'
import { isGoalInput } from './goal-run-store.mjs'
import { isGoalV3RoundInput } from './goal-v3-coordinator.mjs'
import { localFailure } from './resource.mjs'

const count = n => Number.isSafeInteger(n) && n >= 0
const phases = new Set(['waiting', 'attempting', 'failed', 'stopped', 'recovered'])
const codes = new Set([
  'ABORTED', 'AUTH', 'INVALID_API_KEY', 'QUOTA', 'CONTEXT_WINDOW_EXCEEDED', 'CONTEXT_INPUT_STALE',
  'EXECUTION_IDENTITY_CHANGED', 'INVALID_ARGUMENT', 'MALFORMED_RESPONSE', 'TLS', 'RATE_LIMIT',
  'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'CAPACITY', 'UNKNOWN',
  'MODEL_RETRY_DECLINED', 'MODEL_RETRY_UNCONFIRMED',
])
const blocked = () => localFailure('MODEL_RETRY_UNCONFIRMED', '無法確認本次重試可以安全送出。')

// No payload, wire request id, endpoint or exception message is persisted. A
// fresh admission id cannot shorten a live server/backoff deadline for the
// same work. A different goal or an unrelated user message remains independent.
function workKey(birth, input, coordinate) {
  const work = input.origin?.kind === 'goal' ? ['goal', input.origin.goalId] : ['input', input.inputId]
  return createHash('sha256').update(JSON.stringify([
    birth, work, coordinate.step - coordinate.start, coordinate.contextRetry ?? 0,
  ])).digest('hex')
}

function checked(row) {
  const { key, retry } = row
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) ||
      (row.purpose !== undefined && (row.purpose !== 'aside' || retry?.step !== retry?.start ||
        retry?.contextRetry !== undefined || row.unsent !== undefined || row.legacyActivation !== undefined)) ||
      (row.legacyActivation !== undefined && !/^[a-f0-9]{64}$/.test(row.legacyActivation)) ||
      (row.unsent !== undefined && (row.unsent !== true || retry?.phase !== 'stopped')) ||
      !retry || typeof retry.inputId !== 'string' || !count(retry.start) || !retry.start ||
      !count(retry.step) || retry.step < retry.start ||
      !(retry.contextRetry === undefined || retry.contextRetry === 1) ||
      !phases.has(retry.phase) || !codes.has(retry.code) || retry.stopped !== (retry.phase === 'stopped') ||
      !count(retry.retriesUsed) || !(retry.maxRetries === null || count(retry.maxRetries)) ||
      !(retry.nextAttemptAt === null || count(retry.nextAttemptAt)) ||
      !(retry.httpStatus === undefined || count(retry.httpStatus) && retry.httpStatus >= 100 && retry.httpStatus <= 599))
    throw blocked()
  return row
}

export function retryJournal(storage, usageRoot, stateRoot, sessionId, birth, authorize) {
  const header = { kind: 'ih-neo/model-retry-progress', schema: 1, sessionId, birth }
  const journal = boundFeatureJournal(storage, path.join(usageRoot, '.retry-progress'), birth, header, { stateRoot })
  const latestRow = (rows, decode, matches) => {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = checked(decode(rows[i]))
      if (matches(row)) return row
    }
    return null
  }
  const latest = (rows, decode, matches) => latestRow(rows, decode, row => !row.purpose && matches(row))?.retry ?? null
  const read = (inputId, step) => journal.read((rows, decode) => latest(rows, decode, ({ retry }) =>
    (inputId === undefined || retry.inputId === inputId) && (step === undefined || retry.step === step)))
  // An aside ID has its own namespace and admission. A passive open reads
  // the journal once, regardless of how many questions the session contains.
  const asideRetries = () => journal.read((rows, decode) => {
    const byAside = new Map()
    for (const row of rows) {
      const { purpose, retry } = checked(decode(row))
      if (purpose === 'aside') byAside.set(retry.inputId, retry)
    }
    return [...byAside.values()]
  })
  const validate = () => journal.read((rows, decode) => {
    for (const row of rows) checked(decode(row))
  })
  // Before admitting another Goal round, check the same first-step key used
  // at dispatch. A later result consumes the old wait, even across input ids.
  const pendingGoal = goalId => journal.read((rows, decode) => {
    if (typeof goalId !== 'string' || !goalId) return null
    const key = workKey(birth, { origin: { kind: 'goal', goalId } }, { start: 0, step: 0 })
    const row = latestRow(rows, decode, candidate => !candidate.purpose && candidate.key === key)
    if (!row) return null
    if (row.unsent) return { ...row.retry, unsent: true }
    if (row.retry.phase === 'failed' && row.retry.nextAttemptAt > Date.now()) return row.retry
    return ['waiting', 'attempting'].includes(row.retry.phase) ? row.retry : null
  })

  function owner(inputFor, notify, authority = {}) {
    // This map is scoped to a single writer. A passive reader never acquires
    // a dispatch permit, even if the saved deadline has already passed.
    let history
    const claims = new Set()
    const byWork = new Map()
    const continuations = new Map()
    const claimId = r => JSON.stringify([r.inputId, r.start, r.step ?? r.start, r.contextRetry])
    function remember(row) {
      if (row.purpose === 'aside') return
      claims.add(claimId(row.retry))
      byWork.set(row.key, row)
    }
    function publish(row) {
      remember(row)
      const type = row.purpose === 'aside' ? 'model/aside-retry-progress' : 'model/retry-progress'
      try { notify?.({ type, retry: { ...row.retry } }) } catch { /* View only. */ }
    }
    function identify(request) {
      const { inputId, start, step = start, contextRetry } = request
      if (request.sessionId !== sessionId) throw blocked()
      if (request.purpose === 'aside') {
        const aside = authority.aside?.(inputId)
        if (!aside || aside.asideId !== inputId || aside.status !== 'asking' || aside.admitted !== start ||
            step !== start || contextRetry !== undefined) throw blocked()
        const key = createHash('sha256').update(JSON.stringify([birth, 'aside', inputId, start])).digest('hex')
        return { coordinate: { inputId, start, step }, key }
      }
      const input = inputFor(inputId)
      if (!input || input.start !== start) throw blocked()
      const coordinate = { inputId, start, step, ...(contextRetry === 1 && { contextRetry }) }
      return { input, coordinate, key: workKey(birth, input, coordinate) }
    }
    function legacyActivation(input) {
      if (!isGoalInput(input.inputId)) return
      const owner = authority.legacy?.()
      if (!owner || owner.closed || owner.permit?.inputId !== input.inputId || owner.permit.signal.aborted) return
      const { state, operations } = owner.data
      const [id, operation] = [...operations].at(-1) ?? []
      if (!id || state.current !== input.inputId || state.goalId !== input.origin.goalId ||
          state.runId !== operation.runId) return
      return { id: createHash('sha256').update(id).digest('hex'), operation, data: owner.data }
    }
    async function mayResume(input, row, binding) {
      const prior = inputFor(row.retry.inputId)
      const { origin } = input
      if (input.status !== 'started' || origin?.kind !== 'goal' || prior?.origin?.kind !== 'goal' ||
          prior.origin.goalId !== origin.goalId || prior.start !== row.retry.start ||
          !['interrupted', 'failed', 'stopped'].includes(prior.status) || !(origin.round > prior.origin.round) ||
          !binding?.fingerprint || !isDeepStrictEqual(input.binding, binding) ||
          !isDeepStrictEqual(prior.binding, binding)) return false
      // The v3 revision changes on a user resume, never on an automatic
      // round. Require its actual command and a closed predecessor receipt.
      if (isGoalV3RoundInput(input.inputId) && isGoalV3RoundInput(prior.inputId)) {
        if (!(origin.revision > prior.origin.revision)) return false
        const ledger = await authority.v3?.()
        const current = ledger?.current
        if (!ledger?.runId || current?.runId !== ledger.runId || current.inputId !== input.inputId ||
            ledger.goalId !== origin.goalId || ledger.revision !== origin.revision ||
            !ledger.rounds?.some(r => r.inputId === prior.inputId && r.status === prior.status &&
              r.round === prior.origin.round && r.revision === prior.origin.revision)) return false
        const command = await authority.command(ledger.activationCommandId)
        return command?.type === 'resume' && command.actor === 'user' && command.expected?.id === origin.goalId &&
          command.expected.sessionId === sessionId && command.expected.revision + 1 === origin.revision
      }
      // Legacy resumes reuse runId and can leave the goal revision unchanged.
      // Only a newer explicit operation can take over a saved wait.
      const active = legacyActivation(input)
      return !!active && !!row.legacyActivation && active.id !== row.legacyActivation &&
        active.operation.request?.resume?.runId === active.operation.runId &&
        active.data.rounds.get(prior.inputId)?.runId === active.operation.runId
    }
    async function reserve(request, binding) {
      if (request.purpose !== 'turn' || request.attempt !== 1) return
      history ??= journal.read((rows, decode) => {
        for (const row of rows) remember(checked(decode(row)))
      })
      await history
      if (!claims.size) return
      const { key, coordinate, input } = identify(request)
      if (claims.has(claimId(coordinate))) throw blocked()
      const row = byWork.get(key)
      const prior = row?.retry
      if (!prior) return
      if (prior.nextAttemptAt > Date.now() || prior.phase === 'attempting') throw blocked()
      if (prior.phase !== 'waiting' && !row.unsent) return
      if (!count(prior.nextAttemptAt) || !count(prior.maxRetries) || prior.retriesUsed >= prior.maxRetries ||
          !await mayResume(input, row, binding)) throw blocked()
      return async () => {
        const retry = { ...prior, ...coordinate, phase: 'attempting', stopped: false, retriesUsed: prior.retriesUsed + 1 }
        const next = checked({ key, retry })
        const activation = legacyActivation(input)
        // A competing writer or a crash after this commit must see an
        // ambiguous attempt, never another usable waiting reservation.
        await journal.change((rows, decode) => {
          const current = latest(rows, decode, candidate => candidate.key === key)
          if (prior.nextAttemptAt > Date.now() || !isDeepStrictEqual(current, prior)) throw blocked()
          return next
        }, authorize)
        continuations.set(claimId(retry), retry)
        publish(next)
        // Only the original metering wrapper can prove cancellation before
        // handoff. A process exit cannot produce this release receipt.
        return async () => {
          if (!continuations.delete(claimId(retry))) return
          const unsent = checked({
            key, unsent: true, ...(activation && { legacyActivation: activation.id }),
            retry: { ...prior, ...coordinate, phase: 'stopped', stopped: true },
          })
          const saved = await journal.change((rows, decode) => {
            if (isDeepStrictEqual(latest(rows, decode, candidate => candidate.key === key), retry)) return unsent
          }, authorize)
          if (saved) publish(unsent)
        }
      }
    }
    function takeRetry(request) {
      const id = claimId(request)
      const retry = continuations.get(id)
      continuations.delete(id)
      return retry
    }
    async function observe(request, update) {
      const { phase, retriesUsed, retry, failure } = update
      const stopped = phase === 'stopped'
      const status = failure?.httpStatus ?? retry?.httpStatus
      const reason = failure?.code ?? retry?.code
      if (!retry && !stopped && !status && !failure?.retryAfterAt && !codes.has(reason)) return
      const code = codes.has(reason) ? reason : stopped ? 'ABORTED' : 'UNKNOWN'
      const max = retry?.maxRetries ?? update.maxRetries
      const deadline = failure?.retryAfterAt ?? retry?.nextAttemptAt
      const { coordinate, key, input } = identify(request)
      const summary = {
        ...coordinate, phase, retriesUsed, stopped, code,
        maxRetries: count(max) ? max : null,
        nextAttemptAt: phase !== 'recovered' && count(deadline) ? deadline : null,
        ...(count(status) && status >= 100 && status <= 599 && { httpStatus: status }),
      }
      const activation = input && phase === 'waiting' && legacyActivation(input)
      const row = checked({ key, retry: summary, ...(activation && { legacyActivation: activation.id }),
        ...(request.purpose === 'aside' && { purpose: 'aside' }) })
      if (phase === 'attempting' && (summary.nextAttemptAt > Date.now() ||
          summary.maxRetries !== null && retriesUsed > summary.maxRetries)) throw blocked()
      await journal.change(() => row, authorize)
      publish(row)
    }
    return { reserve, observe, takeRetry }
  }
  return { read, asideRetries, pendingGoal, validate, owner }
}
