import { jobParentInput } from './job-origin.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { goalRoundInputId } from '@ih-neo/session-goal'
import { goalUsageAttribution } from '@ih-neo/model-usage'
import { localFailure, withResource } from './resource.mjs'

export const goalDigest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const isGoalInput = (id) => typeof id === 'string' && /^goal-round:[0-9a-f]{64}$/.test(id)
const fail = (code, reason) => {
  throw localFailure(code, reason)
}
const phases = new Set([
  'ready',
  'reserved',
  'waiting',
  'blocked',
  'paused',
  'complete',
  'budget-exhausted',
  'verifying',
])
const hash = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const coordinate = (r) =>
  JSON.stringify([r.sessionId, r.inputId, r.start, r.step, r.purpose, ...(r.contextRetry === 1 ? [1] : [])])
const blank = () => ({
  state: null,
  elapsedMs: 0,
  activeSince: null,
  rounds: new Map(),
  dispatches: new Map(),
  costs: new Map(),
  events: 0,
  operations: new Map(),
  roundsByGoal: new Map(),
  evidence: new Map(),
  progressDigests: new Set(),
  totals: new Map(),
})
function totalFor(data, id) {
  if (!data.totals.has(id)) data.totals.set(id, { knownTokens: 0, attempts: 0, partial: 0, missing: 0 })
  return data.totals.get(id)
}
const running = new Set(['ready', 'reserved', 'waiting', 'verifying'])
function apply(data, event, recordedAt) {
  if (!event || typeof event !== 'object') fail('GOAL_RUN_CORRUPT', '無法核對目標執行紀錄。')
  const state = data.state
  if (event.type === 'start' || event.type === 'resume') {
    if (
      !event.operationId ||
      !hash(event.requestDigest) ||
      !event.state?.goalId ||
      !event.state.runId ||
      !phases.has(event.state.phase)
    )
      fail('GOAL_RUN_CORRUPT', '目標啟用紀錄不完整。')
    if (
      event.type === 'resume' &&
      (!state || state.runId !== event.state.runId || state.goalId !== event.state.goalId)
    )
      fail('GOAL_RUN_CORRUPT', '目標恢復身分不符。')
    if (state?.goalId !== event.state.goalId) {
      data.evidence.clear()
      data.progressDigests.clear()
    }
    data.state = { ...event.state }
    data.operations.set(event.operationId, {
      runId: event.state.runId,
      requestDigest: event.requestDigest,
      request: event.request,
    })
  } else {
    if (!state || event.runId !== state.runId || event.goalId !== state.goalId)
      fail('GOAL_RUN_CORRUPT', '目標更新不屬於這次執行。')
    if (event.type === 'reserve') {
      const r = event.round
      if (
        state.phase !== 'ready' ||
        !r ||
        r.number !== state.round + 1 ||
        typeof r.text !== 'string' ||
        r.inputId !==
          goalRoundInputId({
            birth: state.birth,
            goalId: state.goalId,
            runId: state.runId,
            round: r.number,
          }) ||
        data.rounds.has(r.inputId)
      )
        fail('GOAL_RUN_CORRUPT', '目標回合的受理位置不符。')
      data.rounds.set(r.inputId, {
        ...r,
        runId: state.runId,
        goalId: state.goalId,
        anchor: state.anchor,
        objective: state.objective,
        nextAction: state.nextAction,
      })
      if (!data.roundsByGoal.has(state.goalId)) data.roundsByGoal.set(state.goalId, new Set())
      data.roundsByGoal.get(state.goalId).add(r.inputId)
      data.state = {
        ...state,
        phase: 'reserved',
        round: r.number,
        current: r.inputId,
        reason: null,
        wait: [],
      }
    } else if (event.type === 'dispatch' || event.type === 'aux-dispatch') {
      const c = event.coordinate,
        k = coordinate(c)
      const primary = event.type === 'dispatch'
      if (
        (primary ? c.inputId : event.roundInput) !== state.current ||
        c.sessionId !== state.sessionId ||
        (c.contextRetry !== undefined && (!primary || c.contextRetry !== 1)) ||
        (primary ? c.purpose !== 'turn' : !['review', 'summary'].includes(c.purpose)) ||
        !Number.isSafeInteger(c.start) ||
        c.start < 1 ||
        !Number.isSafeInteger(c.step) ||
        c.step < c.start ||
        data.dispatches.has(k)
      )
        fail('GOAL_DISPATCH_CONFLICT', '這個目標模型步驟已有派送紀錄。')
      data.dispatches.set(k, {
        ...c,
        roundInput: primary ? c.inputId : event.roundInput,
        goalId: state.goalId,
      })
      totalFor(data, state.goalId).missing++
    } else if (event.type === 'cost') {
      const c = event.coordinate,
        k = coordinate(c),
        prior = data.costs.get(k),
        v = event.usage
      if (
        prior ||
        !v ||
        !Number.isSafeInteger(v.knownTokens) ||
        v.knownTokens < 0 ||
        data.rounds.get(event.roundInput)?.goalId !== state.goalId ||
        !hash(event.digest)
      )
        fail('GOAL_COST_CONFLICT', '這筆目標用量無法核對。')
      data.costs.set(k, {
        coordinate: c,
        roundInput: event.roundInput,
        goalId: state.goalId,
        usage: v,
        digest: event.digest,
      })
      const t = totalFor(data, state.goalId)
      t.knownTokens += v.knownTokens
      t.attempts += v.attempts
      t.partial += v.partialAttempts
      if (data.dispatches.has(k)) t.missing--
    } else if (event.type === 'phase') {
      if (!phases.has(event.phase) || event.round !== state.round)
        fail('GOAL_RUN_CORRUPT', '目標回合狀態已變更。')
      for (const v of event.evidence ?? []) if (v?.id && hash(v.digest)) data.evidence.set(v.id, v)
      for (const digest of event.newEvidence ?? []) if (hash(digest)) data.progressDigests.add(digest)
      data.state = {
        ...state,
        phase: event.phase,
        reason: event.reason ?? null,
        code: event.code ?? null,
        completion: event.completion ?? (event.phase === 'complete' ? state.completion : null),
        wait: event.wait ?? [],
        nextAction: event.nextAction ?? null,
        progress: event.progress ?? state.progress,
        last: event.last ?? state.last,
        current: event.clear ? null : state.current,
      }
    } else fail('GOAL_RUN_CORRUPT', '目標紀錄種類未知。')
  }
  // Derive the clock from committed transitions. A resume after a crash starts
  // a new interval, so time without a live owner never accrues on reopening.
  const at = Date.parse(recordedAt)
  if (state?.goalId !== data.state.goalId) data.elapsedMs = 0
  else if (event.type !== 'resume' && data.activeSince !== null && Number.isFinite(at))
    data.elapsedMs += Math.max(0, at - data.activeSince)
  data.activeSince = running.has(data.state.phase) && Number.isFinite(at) ? at : null
  data.events++
}
function readEvent(record) {
  const p = record.ops[0]?.patch
  if (
    record.entries.length ||
    record.ops.length !== 1 ||
    record.ops[0].kind !== 'meta' ||
    !p ||
    Object.keys(p).length !== 1 ||
    !p.goalRun
  )
    fail('GOAL_RUN_CORRUPT', '目標儲存格式無法核對。')
  return p.goalRun
}
function fold(log, header) {
  if (!isDeepStrictEqual(log.header(), header))
    fail('GOAL_RUN_SOURCE_CHANGED', '目標屬於不同的會話或工作區。')
  const data = blank()
  for (const record of log.records().slice(1)) {
    const event = readEvent(record)
    if (
      record.seq !== data.events + 2 ||
      (['start', 'resume'].includes(event.type) &&
        (event.state?.sessionId !== header.sessionId ||
          event.state?.birth !== header.birth ||
          event.state.anchor?.birth !== header.birth ||
          !hash(event.state.anchor?.fingerprint)))
    )
      fail('GOAL_RUN_CORRUPT', '目標紀錄與原始會話不符。')
    apply(data, event, record.at)
  }
  return data
}
function costTotals(data, goalId) {
  const { knownTokens, attempts, partial, missing } = totalFor(data, goalId)
  if (!Number.isSafeInteger(knownTokens) || !Number.isSafeInteger(attempts))
    fail('GOAL_USAGE_OVERFLOW', '目標用量無法安全加總。')
  return { knownTokens, attempts, partial, missing, complete: !partial && !missing }
}
export function goalRunStorage(storage, root, workspace, authorize, observeDetached) {
  const live = new Map(),
    opening = new Map()
  let closed = false
  const key = (sessionId, birth) => goalDigest([workspace, sessionId, birth])
  function specs(sessionId, birth) {
    if (!hash(birth)) fail('GOAL_RUN_SOURCE_CHANGED', '無法核對原會話。')
    const id = key(sessionId, birth),
      header = { kind: 'ih-neo/goal-run', schema: 1, workspace, sessionId, birth }
    return {
      id,
      header,
      options: {
        root,
        sessionId: id,
        lease: { deadlineMs: 0 },
        preflightWrite: (v) => {
          if (!isDeepStrictEqual(v.header, header)) fail('GOAL_RUN_SOURCE_CHANGED', '目標來源已變更。')
        },
      },
    }
  }
  function view(d, owned) {
    if (!d.state) return null
    const s = d.state
    return {
      ...s,
      owned,
      elapsedMs: d.elapsedMs,
      activeSince: owned ? d.activeSince : null,
      version: d.events,
      currentRound: s.current ? (d.rounds.get(s.current)?.number ?? null) : null,
      usage: costTotals(d, s.goalId),
    }
  }
  async function read(sessionId, birth, fn) {
    await authorize()
    const { id, header, options } = specs(sessionId, birth),
      owner = live.get(id)
    if (owner) return fn(owner.data, true)
    let reader
    try {
      reader = await storage.openCommitLog(options, 'read')
    } catch (e) {
      if (e instanceof storage.CommitLogNotFoundError) return fn(blank(), false)
      throw e
    }
    return withResource(reader, (r) => fn(fold(r, header), false))
  }
  async function open(sessionId, birth, { exclusive = false } = {}) {
    await authorize()
    if (closed) fail('GOAL_RUN_CLOSED', '工作區已關閉。')
    const { id, header, options } = specs(sessionId, birth)
    if (exclusive && (live.has(id) || opening.has(id)))
      fail('GOAL_RUN_OWNED_ELSEWHERE', '另一個執行主機仍持有此目標，沒有接手。')
    if (live.has(id)) return live.get(id)
    if (opening.has(id)) return opening.get(id)
    const take = (async () => {
      await mkdir(root, { recursive: true })
      let log
      try {
        log = await storage.openCommitLog(options, 'write')
      } catch (e) {
        if (!(e instanceof storage.CommitLogNotFoundError)) throw e
        log = await storage.createCommitLog(options, { header })
      }
      try {
        const data = fold(log, header)
        let tail = Promise.resolve(),
          closing = false,
          fenced = false,
          closingJob
        const owner = {
          data,
          epoch: randomUUID(),
          get closed() {
            return closing || fenced
          },
          view: () => view(data, true),
          write(build) {
            if (closing || fenced)
              return Promise.reject(localFailure('GOAL_RUN_CLOSED', '原目標持有人已離開。'))
            const job = tail.then(async () => {
              if (fenced) fail('GOAL_RUN_WRITE_UNKNOWN', '原目標寫入收據待核對。')
              await authorize()
              const next = build(data)
              if (!next) return
              const value = JSON.parse(JSON.stringify(next)),
                seq = 1 + data.events
              try {
                const ack = await log.append(({ lastRecord }) => {
                  if (lastRecord.seq !== seq) fail('GOAL_RUN_CHANGED', '目標紀錄已變更。')
                  return { ops: [{ kind: 'meta', patch: { goalRun: value } }] }
                })
                if (ack.seq !== seq + 1 || !isDeepStrictEqual(readEvent(ack), value))
                  fail('GOAL_RUN_WRITE_UNKNOWN', '目標紀錄沒有相符收據。')
                apply(data, value, ack.at)
              } catch (e) {
                fenced = true
                throw e
              }
            })
            tail = job.catch(() => {})
            return job
          },
          async close() {
            if (!closingJob) {
              closing = true
              closingJob = (async () => {
                await tail
                try {
                  await log.close()
                } finally {
                  if (live.get(id) === owner) live.delete(id)
                }
              })()
            }
            return closingJob
          },
          totals: () => costTotals(data, data.state?.goalId),
        }
        if (closed) {
          await owner.close()
          fail('GOAL_RUN_CLOSED', '工作區已關閉。')
        }
        live.set(id, owner)
        return owner
      } catch (e) {
        await log.close().catch(() => {})
        throw e
      }
    })()
    opening.set(id, take)
    try {
      return await take
    } finally {
      if (opening.get(id) === take) opening.delete(id)
    }
  }
  return {
    open,
    local: (id, birth) => live.get(key(id, birth)),
    inspect: (id, birth) =>
      read(id, birth, async (d, owned) => {
        const snapshot = view(d, owned)
        if (!snapshot || owned || !snapshot.usage.missing || !observeDetached) return snapshot
        const observed = await observeDetached(id, birth, d)
        return observed.added
          ? { ...snapshot, usage: observed.usage, usageFromLateReceipts: observed.added }
          : snapshot
      }),
    read,
    async close() {
      closed = true
      await Promise.allSettled([...opening.values()])
      await Promise.all([...live.values()].map((w) => w.close()))
    },
  }
}
export function chargeEvent(data, roundInput, receipt) {
  if (receipt.outcome === 'retry-pending') fail('GOAL_USAGE_UNCONFIRMED', '重試尚無終止收據。')
  const s = data.state,
    k = coordinate(receipt),
    old = data.costs.get(k),
    usage = goalUsageAttribution([receipt], [receipt]),
    digest = goalDigest(usage.observationId)
  if (old) {
    if (old.digest !== digest) fail('GOAL_COST_CONFLICT', '同一模型步驟出現不同的用量收據。')
    return
  }
  return {
    type: 'cost',
    runId: s.runId,
    goalId: s.goalId,
    roundInput,
    coordinate: {
      sessionId: receipt.sessionId,
      inputId: receipt.inputId,
      start: receipt.start,
      step: receipt.step,
      purpose: receipt.purpose,
      ...(receipt.contextRetry === 1 && { contextRetry: 1 }),
    },
    digest,
    usage: {
      knownTokens: usage.knownTokens,
      attempts: usage.attempts,
      partialAttempts: usage.partialAttempts,
      complete: usage.complete,
    },
  }
}

/** A finished paid job already owns its durable usage receipt. Match that receipt against the original
 * dispatch without taking a new execution lease, publishing a model request, or modifying the journal. */
export function hasOriginalJobDispatch(data, job, receipt) {
  const s = data.state,
    parent = jobParentInput(job)
  if (
    !s ||
    s.sessionId !== job.sessionId ||
    s.birth !== job.birth ||
    !job.modelDispatch ||
    !parent ||
    !receipt ||
    job.kind !== receipt.purpose ||
    job.id !== receipt.inputId ||
    job.sessionId !== receipt.sessionId
  )
    return false
  const selected = data.dispatches.get(coordinate(receipt))
  return (
    !!selected &&
    selected.goalId === s.goalId &&
    selected.roundInput === parent &&
    data.rounds.get(parent)?.goalId === s.goalId &&
    (selected.purpose === 'review' || selected.purpose === 'summary')
  )
}
export function hasOriginalTurnDispatch(data, receipt) {
  const s = data.state
  if (!s || receipt?.purpose !== 'turn' || receipt.sessionId !== s.sessionId) return false
  const dispatched = data.dispatches.get(coordinate(receipt))
  return (
    dispatched?.goalId === s.goalId &&
    dispatched.roundInput === receipt.inputId &&
    data.rounds.get(receipt.inputId)?.goalId === s.goalId
  )
}

export function observeCommittedJobCharges(data, rows, observedTurns = []) {
  const totals = costTotals(data, data.state.goalId),
    seen = new Map()
  // Only show a lower bound. This projection never appends a cost, settles a
  // missing dispatch, or authorizes new work.
  function observePending(receipt) {
    const key = coordinate(receipt)
    if (data.costs.has(key) || seen.has(key)) return
    const usage = goalUsageAttribution([receipt], [receipt])
    totals.knownTokens += usage.knownTokens
    totals.attempts += usage.attempts
    totals.partial += usage.partialAttempts
    seen.set(key, goalDigest(usage.observationId))
  }
  for (const receipt of observedTurns) if (hasOriginalTurnDispatch(data, receipt)) observePending(receipt)
  for (const job of rows) {
    const r = job.usageReceipt ?? job.retryUsage
    if (!job.modelDispatch || !hasOriginalJobDispatch(data, job, r)) continue
    if (r.outcome === 'retry-pending') {
      observePending(r)
      continue
    }
    const k = coordinate(r),
      e = chargeEvent(data, jobParentInput(job), r)
    if (!e) continue
    if (seen.has(k)) {
      if (seen.get(k) !== e.digest) fail('GOAL_COST_CONFLICT', '同一筆背景收據的用量不一致。')
      continue
    }
    seen.set(k, e.digest)
    totals.knownTokens += e.usage.knownTokens
    totals.attempts += e.usage.attempts
    totals.partial += e.usage.partialAttempts
    totals.missing--
  }
  if (
    totals.missing < 0 ||
    ![totals.knownTokens, totals.attempts, totals.partial].every(Number.isSafeInteger)
  )
    fail('GOAL_USAGE_OVERFLOW', '無法核對目標用量。')
  totals.complete = totals.missing === 0 && totals.partial === 0
  return { usage: totals, added: seen.size }
}
