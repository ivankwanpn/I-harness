import { jobParentInput } from './job-origin.mjs'
import {
  chargeEvent,
  hasOriginalJobDispatch,
  hasOriginalTurnDispatch,
  isGoalInput,
} from './goal-run-store.mjs'
import { goalUsageAttribution } from '@ih-neo/model-usage'
import { localFailure } from './resource.mjs'
import { goalToolKey } from './goal-sources.mjs'
const fail = (code, msg) => {
  throw localFailure(code, msg)
}
function isReferencePage(content) {
  try {
    const p = JSON.parse(content)
    return p?.kind === 'symbol-references' && p.status === 'completed' && p.matches?.length > 0
  } catch {
    return false
  }
}
export function sameGoalRound(owner, inputId) {
  return (
    !!owner &&
    !owner.closed &&
    owner.permit?.inputId === inputId &&
    owner.data.state?.current === inputId &&
    owner.data.state.phase === 'reserved' &&
    !owner.permit.signal.aborted
  )
}
export async function checkGoalStep(store, id, birth, domain, ctx) {
  if (isGoalInput(ctx.inputId)) {
    const owner = store.local(id, birth)
    let source
    try {
      source = await domain.state()
    } catch {
      if (!ctx.signal.aborted)
        return {
          errorCode: 'GOAL_STATE_UNAVAILABLE',
          content: 'Unable to verify this goal. No tool was dispatched.',
        }
    }
    if (ctx.signal.aborted)
      return { errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH', content: 'The goal stopped before dispatch.' }
    if (
      !sameGoalRound(owner, ctx.inputId) ||
      source.controlRevision !== owner.data.state.controlRevision ||
      source.goal?.status !== 'active'
    )
      return {
        errorCode: 'GOAL_RUN_INACTIVE',
        content: 'This goal is no longer active. No tool was dispatched.',
      }
  }
}
export function protectGoalTools(tools, store, id, birth, domain) {
  return tools.map((t) => ({
    ...t,
    async execute(args, ctx) {
      if (isGoalInput(ctx.inputId)) {
        const refusal = await checkGoalStep(store, id, birth, domain, ctx)
        if (refusal) return refusal
      }
      const output = await t.execute(args, ctx)
      if (
        !output?.errorCode &&
        (['read_file', 'search_text'].includes(t.definition.name) ||
          (['find_references', 'read_references'].includes(t.definition.name) &&
            isReferencePage(output.content))) &&
        isGoalInput(ctx.inputId)
      ) {
        const owner = store.local(id, birth)
        if (sameGoalRound(owner, ctx.inputId)) {
          const round = owner.data.rounds.get(ctx.inputId)
          if (round) {
            const context = output.modelContext ? JSON.parse(output.modelContext) : {}
            return {
              ...output,
              modelContext: JSON.stringify({
                ...context,
                goalEvidence: { id: goalToolKey(round.number, ctx.request, ctx.callId) },
              }),
            }
          }
        }
      }
      return output
    },
  }))
}
export async function saveGoalCost(owner, roundInput, receipt) {
  // Retry observations are a lower bound. Only a final receipt can settle a dispatch.
  if (receipt.outcome === 'retry-pending') return
  if (!owner || owner.closed || owner.data.rounds.get(roundInput)?.goalId !== owner.data.state?.goalId) return
  await owner.write((d) => chargeEvent(d, roundInput, receipt))
}
// A transport retry is a new physical request within the same logical step.
// Recheck ownership and compare the observed prefix with the available balance.
export function allowGoalRetry(owner, domain, pending, job) {
  if (!owner || owner.closed || pending?.outcome !== 'retry-pending') return false
  const data = owner.data,
    s = data.state,
    goal = domain?.goal
  const round = job ? jobParentInput(job) : pending.inputId
  if (
    !s ||
    s.current !== round ||
    !goal ||
    goal.ref.id !== s.goalId ||
    goal.status !== 'active' ||
    domain.controlRevision !== s.controlRevision
  )
    return false
  if (job ? !hasOriginalJobDispatch(data, job, pending) : !hasOriginalTurnDispatch(data, pending))
    return false
  if (job?.trigger === 'goal-review') {
    if (s.phase !== 'verifying' || !owner.reviewSignal || owner.reviewSignal.aborted) return false
  } else if (!sameGoalRound(owner, round)) return false
  if (goal.budgetTokens == null) return true
  const totals = owner.totals()
  // Only this ongoing dispatch may lack a terminal charge.
  if (totals.missing !== 1 || totals.partial) return false
  const prefix = goalUsageAttribution([pending], [pending])
  const spent = Math.max(goal.usedTokens, totals.knownTokens)
  return !prefix.partialAttempts && prefix.knownTokens < goal.budgetTokens - spent
}
export async function reserveGoalJob(store, readDomain, job, signal) {
  const input = jobParentInput(job)
  if (!isGoalInput(input)) return
  const owner = store.local(job.sessionId, job.birth),
    isCheck = job.trigger === 'goal-review'
  function valid() {
    return (
      owner &&
      !owner.closed &&
      owner.data.state?.current === input &&
      (isCheck
        ? owner.data.state.phase === 'verifying' && owner.reviewSignal && !owner.reviewSignal.aborted
        : sameGoalRound(owner, input))
    )
  }
  if (!valid()) fail('GOAL_OWNER_NOT_ATTACHED', '原目標無法授權新的模型工作。')
  const goal = await readDomain(job.sessionId, job.birth, async (domain) => {
    await domain.account(owner.data.state.goalId, owner.totals().knownTokens)
    return domain.state()
  })
  const s = owner.data.state
  if (
    goal?.goal?.ref.id !== s.goalId ||
    goal.controlRevision !== s.controlRevision ||
    goal.goal.status !== 'active'
  )
    fail(
      goal?.goal?.status === 'budget-exhausted' ? 'GOAL_BUDGET_EXHAUSTED' : 'GOAL_CHANGED',
      '原目標已不允許新的模型工作。',
    )
  await owner.write((d) => {
    signal.throwIfAborted()
    if (!valid()) fail('GOAL_RUN_INACTIVE', '原目標不再執行。')
    const total = owner.totals()
    if (goal.goal.budgetTokens != null && (!total.complete || total.knownTokens >= goal.goal.budgetTokens))
      fail(
        total.complete ? 'GOAL_BUDGET_EXHAUSTED' : 'GOAL_USAGE_UNCONFIRMED',
        '剩餘預算無法授權另一筆請求。',
      )
    const c = { sessionId: job.sessionId, inputId: job.id, start: 1, step: 1, purpose: job.kind }
    if (d.dispatches.has(JSON.stringify([c.sessionId, c.inputId, 1, 1, c.purpose])))
      fail('GOAL_STEP_ALREADY_DISPATCHED', '這筆模型工作可能已派送，沒有重送。')
    return { type: 'aux-dispatch', runId: s.runId, goalId: s.goalId, roundInput: input, coordinate: c }
  })
  signal.throwIfAborted()
}
export async function syncGoalUsage({ owner, jobs, domain, ledger, refreshLedger = false }) {
  const d = owner.data,
    s = d.state,
    inputs = d.roundsByGoal.get(s.goalId) ?? new Set(),
    aux = []
  if (refreshLedger && inputs.size && owner.totals().missing) {
    const selected = []
    await ledger.read((r) => {
      if (r.purpose === 'turn' && inputs.has(r.inputId)) selected.push(r)
    })
    for (const r of selected) await saveGoalCost(owner, r.inputId, r)
  }
  const version = jobs?.revision?.()
  const cached = owner.jobSnapshot
  const rows =
    cached && version !== undefined && cached.version === version && cached.goalId === s.goalId
      ? cached.rows
      : jobs
        ? await jobs.forGoal(s.sessionId, s.birth, inputs)
        : []
  if (version !== undefined && version === jobs.revision())
    owner.jobSnapshot = { version, goalId: s.goalId, rows }
  for (const j of rows) {
    if (!j.modelDispatch) continue
    if (j.usageReceipt) await saveGoalCost(owner, jobParentInput(j), j.usageReceipt)
    else
      aux.push({
        id: j.id,
        active:
          j.owned &&
          !j.lastObservedStatus &&
          !['unconfirmed', 'stopped', 'failed', 'incomplete', 'completed'].includes(j.status),
      })
  }
  const totals = owner.totals()
  if (owner.accounted !== totals.knownTokens) {
    // Capture the observed watermark. A later caller might already have settled newer receipts.
    await (owner.accounting = (owner.accounting ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const current = owner.totals().knownTokens
        if (owner.accounted !== current) {
          await domain.account(s.goalId, current)
          owner.accounted = current
        }
      }))
  }
  return { rows, aux, totals }
}
export function guardGoalModel(model, { store, sessionId, birth, binding, domain, jobs, ledger }) {
  function ready(r) {
    if (!isGoalInput(r.inputId) || (r.purpose ?? 'turn') !== 'turn') return null
    const owner = store.local(sessionId, birth)
    if (!sameGoalRound(owner, r.inputId)) fail('GOAL_OWNER_NOT_ATTACHED', '本回合沒有仍有效的目標啟動授權。')
    const s = owner.data.state
    if (
      !binding?.fingerprint ||
      binding.fingerprint !== s.anchor.fingerprint ||
      binding.model !== s.anchor.selection.model ||
      binding.profile !== s.anchor.selection.profile
    )
      fail('GOAL_MODEL_CHANGED', '目標模型路由已變更，沒有重新派送。')
    return owner
  }
  async function issue(r, invoke) {
    const owner = ready(r)
    if (!owner) return invoke()
    const status = await domain.state(),
      before = status.goal
    if (
      before?.ref.id !== owner.data.state.goalId ||
      before.objective !== owner.data.state.objective ||
      before.status !== 'active' ||
      status.controlRevision !== owner.data.state.controlRevision
    )
      fail(
        before?.status === 'budget-exhausted' ? 'GOAL_BUDGET_EXHAUSTED' : 'GOAL_CHANGED',
        '原目標已暫停、變更或結束。',
      )
    if (before.budgetTokens != null) {
      const { totals, aux } = await syncGoalUsage({ owner, jobs, ledger, domain })
      if (!totals.complete || aux.length)
        fail('GOAL_USAGE_UNCONFIRMED', '無法核對剩餘預算，未發出下一次請求。')
      const current = await domain.read()
      if (current?.status === 'budget-exhausted' || current?.usedTokens >= current?.budgetTokens)
        fail('GOAL_BUDGET_EXHAUSTED', '目標用量已達預算。')
    }
    r.signal.throwIfAborted()
    ready(r)
    const coordinate = {
      sessionId,
      inputId: r.inputId,
      start: r.start,
      step: r.step ?? r.start,
      purpose: 'turn',
      ...(r.contextRetry === 1 && { contextRetry: 1 }),
    }
    await owner.write((d) => {
      r.signal.throwIfAborted()
      ready(r)
      const k = JSON.stringify([
        sessionId,
        r.inputId,
        coordinate.start,
        coordinate.step,
        'turn',
        ...(r.contextRetry === 1 ? [1] : []),
      ])
      if (d.dispatches.has(k)) fail('GOAL_STEP_ALREADY_DISPATCHED', '原模型步驟已有派送紀錄。')
      // A background reviewer can reserve or spend the remaining balance while
      // the foreground awaits the domain read. Serialize both admission checks
      // with their dispatch records under the same original goal writer.
      if (before.budgetTokens != null) {
        const latest = owner.totals()
        if (!latest.complete) fail('GOAL_USAGE_UNCONFIRMED', '無法核對剩餘預算，未發出下一次請求。')
        if (latest.knownTokens >= before.budgetTokens) fail('GOAL_BUDGET_EXHAUSTED', '目標用量已達預算。')
      }
      return { type: 'dispatch', runId: d.state.runId, goalId: d.state.goalId, coordinate }
    })
    r.signal.throwIfAborted()
    ready(r)
    return invoke()
  }
  return {
    ...(model.activeContextReset && { activeContextReset: model.activeContextReset }),
    ...(model.extensions?.length && { extensions: model.extensions }),
    ...(model.retainProviderContinuation && {
      retainProviderContinuation: (continuation) => model.retainProviderContinuation(continuation),
    }),
    ...(model.nativeToolSearch && { nativeToolSearch: model.nativeToolSearch }),
    ...(model.nativeProgrammatic && { nativeProgrammatic: model.nativeProgrammatic }),
    ...(model.isContextRejection && { isContextRejection: (e) => model.isContextRejection(e) }),
    generate: (r, emit) => issue(r, () => model.generate(r, emit)),
    ...(model.prepare && {
      async prepare(r) {
        ready(r)
        const p = await model.prepare(r)
        return { measurement: p.measurement, generate: (emit) => issue(r, () => p.generate(emit)) }
      },
    }),
  }
}
