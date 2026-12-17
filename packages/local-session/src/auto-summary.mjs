import { describeUsageReceipt } from '@ih-neo/model-usage'
import path from 'node:path'
import { lstat } from 'node:fs/promises'
import { historyByteBudget } from '@ih-neo/history-context'
import { operatorJobId } from './jobs.mjs'
import { autoSummaryControl, automaticSummaryOperationId } from './auto-summary-control.mjs'
import {
  automaticPlan,
  fitAutomaticPacket,
  resumeRequiresKnownCapacity,
  routeProof,
  sameRoute,
  summaryInput,
  summaryOutputLimit,
} from './auto-summary-plan.mjs'
import { localFailure, withResource } from './resource.mjs'

const activeStatus = new Set(['accepted', 'preparing', 'running', 'output', 'draining'])
const fail = (code, msg) => {
  throw localFailure(code, msg)
}
const noop = () => {}
const tighter = (a, b) => (a === undefined ? b : b === undefined ? a : Math.min(a, b))
const cleanChoice = (r) => ({
  profile: r.profile,
  model: r.model,
  ...(r.reasoningEffort && { reasoningEffort: r.reasoningEffort }),
})
const eq = (a, b) =>
  a?.sourceSessionId === b?.sourceSessionId &&
  a?.inputId === b?.inputId &&
  a?.end === b?.end &&
  (a?.messageIndex ?? null) === (b?.messageIndex ?? null)
function matchesTrigger(id, trigger, turn) {
  return (
    !!turn &&
    turn.inputId === trigger.inputId &&
    turn.end === trigger.end &&
    (turn.sourceSessionId ?? id) === id
  )
}
function foregroundBinding(log, turn, selection) {
  const binding = log.records()[turn.admitted]?.ops?.[0]?.patch?.neoTextFact?.binding
  if (binding && sameRoute({ ...binding, protocol: selection.protocol }, selection)) return binding
}
const zero = {
  policyVersion: 0,
  enabled: false,
  selection: null,
  pending: null,
  lastSettled: null,
  recovery: null,
}

/** Dispatch is driven by a committed foreground turn or an explicit retry of an unclaimed handoff.
 * Merely reading history or status never starts a model. The shared job journal owns billing and execution. */
export function automaticSummaries({
  storage,
  root,
  location,
  turnsOf,
  vault,
  resolveModel,
  inspectPacket,
  inspectJob,
  startJob,
  select,
  authorize,
}) {
  const listeners = new Set(),
    loops = new Map(),
    controllers = new Map(),
    notes = new Map()
  let closing = false
  const broadcast = (id, detail) => {
    for (const callback of listeners)
      try {
        callback(id, detail)
      } catch {}
  }
  const note = (id, reason) => {
    const value = { reason }
    notes.set(id, value)
    broadcast(id, value)
  }
  const ctl = (id, birth) => autoSummaryControl(storage, path.join(root, birth), id, birth, authorize)
  async function known(birth) {
    try {
      return (await lstat(path.join(root, birth))).isDirectory()
    } catch (e) {
      if (e.code === 'ENOENT') return false
      throw e
    }
  }
  async function short(id) {
    const reader = await location(id).read(true)
    return reader && withResource(reader, (r) => r.records()[0].digest)
  }
  async function status(id, jobs) {
    const birth = await short(id)
    if (!birth) return { exists: false, ...zero }
    const state = (await known(birth)) ? await ctl(id, birth).read() : zero
    const selected = state.recovery && (await vault(id, birth).selected())
    const canRestore =
      !!selected &&
      selected.version === state.recovery.selectionVersion &&
      selected.summary?.key === state.recovery.summaryKey
    const intent = state.pending ?? state.lastSettled?.intent
    const original =
      intent &&
      (jobs ? await jobs.get(id, intent.jobId, true, birth) : await inspectJob?.(id, intent.jobId, birth))
    const jobEvidence = matches(original, intent ?? {}, id)
      ? {
          id: original.id,
          status: original.status,
          owned: !!original.owned,
          dispatchRecorded: !!original.modelDispatch,
          usageRecorded: !!original.usageReceipt,
          attempts: original.usageReceipt?.attempts.length ?? null,
          summaryKey: original.result?.summary?.key ?? null,
          ...(original.usageReceipt && { reported: describeUsageReceipt(original.usageReceipt).totals }),
        }
      : null
    let selectionConflict
    const receipt = state.lastSettled?.receipt
    if (
      receipt?.kind === 'selection-conflict' &&
      state.lastSettled.status === 'superseded' &&
      jobEvidence?.id === receipt.jobId &&
      jobEvidence.status === 'completed' &&
      jobEvidence.summaryKey === receipt.summaryKey
    ) {
      const domain = vault(id, birth),
        successor = await domain.selectionSuccessor(
          receipt.expectedVersion,
          state.lastSettled.intent.priorSummaryKey,
        )
      const generated = await domain.read(receipt.summaryKey)
      if (
        successor?.successorDigest === receipt.successorDigest &&
        successor.successorKey === receipt.successorKey &&
        successor.observedVersion >= receipt.observedVersion &&
        generated?.phase === 'published' &&
        generated.record?.recordSha256 === original.result?.summary?.recordSha256
      )
        selectionConflict = {
          ...receipt,
          wasSelectedAtSuccessor: receipt.successorKey === receipt.summaryKey,
        }
    }
    return {
      exists: true,
      ...state,
      canRestore,
      jobEvidence,
      ...(selectionConflict && { selectionConflict }),
      ...(notes.has(id) && { observation: notes.get(id) }),
    }
  }
  async function configure(id, expected, choice, signal, jobs) {
    const birth = await short(id)
    if (!birth) fail('AUTO_SESSION_REQUIRED', '先完成一次會話輸入，才可設定此會話的自動摘要。')
    let selected = null
    if (choice !== null) {
      if (
        !choice ||
        typeof choice.model !== 'string' ||
        !(choice.profile === null || typeof choice.profile === 'string') ||
        Object.keys(choice).some((k) => !['profile', 'model', 'reasoningEffort'].includes(k))
      )
        fail('AUTO_BINDING_REQUIRED', '請選擇會話要使用的摘要模型。')
      const selectedClient = await resolveModel(choice, undefined, signal)
      try {
        selected = routeProof(selectedClient)
        if (!selected) fail('AUTO_BINDING_REQUIRED', '這條模型路由沒有可在重開後核對的身分。')
      } finally {
        await selectedClient.dispose?.()
      }
    }
    signal.throwIfAborted()
    const control = autoSummaryControl(storage, path.join(root, birth), id, birth, async () => {
        signal.throwIfAborted()
        await authorize()
        signal.throwIfAborted()
      }),
      before = await control.read()
    if (!(await control.configure(expected, selected)))
      fail('AUTO_POLICY_CHANGED', '自動摘要設定已由其他視窗變更。')
    const next = await control.read()
    if (before.policyVersion !== next.policyVersion && before.pending) {
      controllers.get(before.pending.operationId)?.abort()
      if (jobs) {
        const job = await jobs.get(id, before.pending.jobId)
        if (job?.owned && activeStatus.has(job.status)) await jobs.cancel(id, job.id).catch(noop)
      }
    }
    notes.delete(id)
    broadcast(id)
    return status(id, jobs)
  }
  function matches(job, intent, id) {
    return (
      !!job &&
      job.id === intent.jobId &&
      job.sessionId === id &&
      job.birth === intent.sessionBirth &&
      job.trigger === 'automatic-summary' &&
      job.kind === 'summary' &&
      job.operationId === intent.operationId &&
      job.revision === intent.evidence.source.sha256 &&
      eq(job.through, intent.through) &&
      sameRoute(routeProof({ binding: job.binding, protocol: job.protocol }), intent.selection)
    )
  }
  async function settle(id, birth, jobs, intent) {
    const control = ctl(id, birth)
    let job = await jobs.get(id, intent.jobId, true, birth)
    if (!job) {
      note(id, intent.dispatchClaimed ? 'dispatch-unconfirmed' : 'awaiting-handoff')
      return false
    }
    if (!matches(job, intent, id)) {
      note(id, 'job-binding-unconfirmed')
      return false
    }
    if (activeStatus.has(job.status) || job.lastObservedStatus) {
      note(id, 'awaiting-original-job')
      return false
    }
    const result = await control.settle(intent.operationId, async (current) => {
      job = await jobs.get(id, current.jobId, true, birth)
      if (!matches(job, current, id) || !job || job.lastObservedStatus) return { status: 'unconfirmed' }
      if (job.status !== 'completed')
        return { status: job.status === 'unconfirmed' ? 'unconfirmed' : 'failed' }
      const r = job.result?.summary
      if (
        !r ||
        r.key !== job.summaryKey ||
        r.source?.sha256 !== current.evidence.source.sha256 ||
        !eq(r.source?.through, current.through)
      )
        return { status: 'unconfirmed' }
      const store = vault(id, birth),
        value = await store.selected(),
        version = current.manualSelectionVersion
      const superseded = async () => {
        const next = await store.selectionSuccessor(version, current.priorSummaryKey)
        return next
          ? {
              status: 'superseded',
              receipt: { kind: 'selection-conflict', jobId: job.id, summaryKey: r.key, ...next },
            }
          : { status: 'superseded' }
      }
      if (value.version === version && (value.summary?.key ?? null) === current.priorSummaryKey) {
        try {
          await select(id, version, r.key)
        } catch (e) {
          if (e.code === 'SUMMARY_SELECTION_CHANGED') return superseded()
          throw e
        }
      } else if (value.version !== version + 1 || value.summary?.key !== r.key) return superseded()
      const readback = await vault(id, birth).selected()
      if (readback.version !== version + 1 || readback.summary?.key !== r.key) return superseded()
      return {
        status: 'applied',
        receipt: { jobId: job.id, selectionVersion: version + 1, summaryKey: r.key },
      }
    })
    if (result) {
      notes.delete(id)
      broadcast(id)
    }
    return result
  }
  async function reconcile(id, jobsOrFactory) {
    const birth = await short(id)
    if (!birth || !(await known(birth))) return
    const state = await ctl(id, birth).read()
    if (state.pending) {
      const jobs = typeof jobsOrFactory === 'function' ? jobsOrFactory() : jobsOrFactory
      await settle(id, birth, jobs, state.pending)
    }
  }
  async function drive(id, trigger, jobsOrFactory, defaults) {
    if (closing || !(await known(trigger.birth))) return
    const control = ctl(id, trigger.birth),
      state = await control.read()
    if (!state.enabled || closing) return
    const jobs = typeof jobsOrFactory === 'function' ? jobsOrFactory() : jobsOrFactory
    if (state.pending) {
      if (!state.pending.dispatchClaimed) {
        await resumeUnclaimed(id, control, state.pending, jobs, defaults, trigger)
        return
      }
      if (!(await settle(id, trigger.birth, jobs, state.pending))) return
    }
    const policy = await control.read()
    if (!policy.enabled || policy.pending || closing) return
    const loc = location(id),
      log = await loc.read(true)
    if (!log) return
    const plan = await withResource(log, async (reader) => {
      if (reader.records()[0].digest !== trigger.birth) return
      const turns = await turnsOf(reader),
        last = turns.at(-1)
      if (!matchesTrigger(id, trigger, last)) return
      const binding = foregroundBinding(reader, last, policy.selection)
      if (!binding) return { kind: 'skip', reason: 'foreground-route-changed' }
      const readings = await loc.display(reader, [last.inputId])
      const reading = readings.findLast((r) => r.start === last.start)
      const selected = await vault(id, trigger.birth).selected()
      const p = automaticPlan({
        id,
        birth: trigger.birth,
        turns,
        reading,
        prior: selected.summary,
        selection: policy.selection,
        ...defaults,
      })
      return {
        ...p,
        outputLimit: tighter(defaults.maxOutputTokens, binding.maxOutputTokens),
        triggerDigest: reader.records()[last.end].digest,
        prior: selected.summary,
        manualVersion: selected.version,
      }
    })
    if (!plan || plan.kind !== 'plan') {
      if (plan) note(id, plan.reason)
      return
    }
    defaults = { ...defaults, maxOutputTokens: plan.outputLimit }
    const preflight = new AbortController()
    const route = cleanChoice(policy.selection)
    const resolved = await resolveModel(route, defaults.maxOutputTokens, preflight.signal)
    try {
      if (!sameRoute(routeProof(resolved), policy.selection)) {
        note(id, 'foreground-route-changed')
        return
      }
      const operation = automaticSummaryOperationId(id, trigger.birth, plan.evidence.turn.end),
        jobId = operatorJobId(id, trigger.birth, operation)
      const fit = await fitAutomaticPacket(
        plan,
        (c) =>
          inspectPacket(
            id,
            trigger.birth,
            resolved,
            jobId,
            c.prepared,
            c.outputBytes,
            defaults.maxRequestBytes,
            preflight.signal,
            c.requireKnownCapacity,
          ),
        preflight.signal,
      )
      if (fit.kind !== 'plan' || closing) {
        if (!closing) note(id, fit.reason)
        return
      }
      const intent = {
        sessionBirth: trigger.birth,
        selection: policy.selection,
        manualSelectionVersion: plan.manualVersion,
        priorSummaryKey: plan.prior?.key ?? null,
        through: fit.through,
        evidence: { ...fit.evidence, turn: { ...fit.evidence.turn, digest: plan.triggerDigest } },
        pressure: fit.pressure,
        budget: {
          historyBytes: plan.historyBytes,
          outputBytes: fit.outputBytes,
          ...(defaults.maxRequestBytes && { maxRequestBytes: defaults.maxRequestBytes }),
          ...(defaults.maxOutputTokens && { maxOutputTokens: defaults.maxOutputTokens }),
        },
      }
      if (!(await control.reserve(policy.policyVersion, intent))) return
      const current = (await control.read()).pending
      if (!current || current.operationId !== operation || closing) return
      await handoff(id, control, current, jobs, defaults, resolved, fit.prepared)
    } finally {
      await resolved.dispose?.().catch(noop)
    }
  }
  async function resumeUnclaimed(id, control, current, jobs, liveLimits, trigger) {
    if (closing || !current.budget) {
      note(id, 'handoff-unconfirmed')
      return
    }
    const { budget } = current
    const limits = {
      ...budget,
      historyBytes: Math.min(budget.historyBytes, historyByteBudget(liveLimits.historyBytes)),
      maxRequestBytes: tighter(budget.maxRequestBytes, liveLimits.maxRequestBytes),
      maxOutputTokens: tighter(budget.maxOutputTokens, liveLimits.maxOutputTokens),
    }
    const supersede = async (reason) => {
      if (!(await control.supersedeUnclaimed(current.operationId))) return
      if (reason) note(id, reason)
      else broadcast(id)
    }
    // The reserved output size is part of the recipe. Do not resize or replace it on reopen.
    if (!budget.outputBytes || budget.outputBytes > summaryOutputLimit(limits.historyBytes))
      return supersede('current-budget')
    const signal = new AbortController().signal
    const packet = await withResource(await location(id).read(), async (log) => {
      if (log.records()[0].digest !== current.sessionBirth) return
      const v = await vault(id, current.sessionBirth).selected()
      if (
        v.version !== current.manualSelectionVersion ||
        (v.summary?.key ?? null) !== current.priorSummaryKey
      )
        return
      const turns = await turnsOf(log)
      const foreground = turns.at(-1)
      if (!matchesTrigger(id, trigger, foreground)) return { stale: true }
      // The reserved model can still resolve after the operator switches the foreground to another model.
      const binding = foregroundBinding(log, foreground, current.selection)
      if (!binding) return { reason: 'foreground-route-changed' }
      limits.maxOutputTokens = tighter(limits.maxOutputTokens, binding.maxOutputTokens)
      const last = turns.find((turn) => matchesTrigger(id, current.evidence.turn, turn))
      if (
        !last ||
        last.start !== current.evidence.turn.start ||
        last.admitted !== current.evidence.turn.admitted ||
        log.records()[last.end]?.digest !== current.evidence.turn.digest
      )
        return
      const prepared = summaryInput({
        id,
        birth: current.sessionBirth,
        turns,
        through: current.through,
        selection: current.selection,
        prior: v.summary,
        outputBytes: budget.outputBytes,
      })
      const { source } = current.evidence
      if (
        prepared.source.sha256 !== source.sha256 ||
        prepared.source.turnCount !== source.turnCount ||
        prepared.source.messageCount !== source.messageCount
      )
        return
      return {
        prepared,
        requireKnownCapacity: resumeRequiresKnownCapacity(id, turns, v.summary, budget, liveLimits),
      }
    })
    if (packet?.stale) return
    if (packet?.reason) return supersede(packet.reason)
    if (!packet) return supersede()
    let client
    try {
      client = await resolveModel(cleanChoice(current.selection), limits.maxOutputTokens, signal)
    } catch {
      note(id, 'route-unavailable')
      return
    }
    try {
      if (!sameRoute(routeProof(client), current.selection))
        return await supersede('foreground-route-changed')
      const allowed = await inspectPacket(
        id,
        current.sessionBirth,
        client,
        current.jobId,
        packet.prepared,
        budget.outputBytes,
        limits.maxRequestBytes,
        signal,
        packet.requireKnownCapacity,
      )
      if (allowed !== 'fits') return await supersede('current-budget')
      await handoff(id, control, current, jobs, limits, client, packet.prepared)
    } finally {
      await client.dispose?.().catch(noop)
    }
  }
  async function handoff(id, control, current, jobs, defaults, resolved, prepared) {
    const active = new AbortController()
    controllers.set(current.operationId, active)
    let job
    const stop = () => {
      if (job?.owned) void jobs.cancel(id, job.id).catch(noop)
    }
    active.signal.addEventListener('abort', stop, { once: true })
    try {
      const check = async () => {
        active.signal.throwIfAborted()
        const v = await vault(id, current.sessionBirth).selected(),
          s = await control.read()
        if (
          !s.enabled ||
          s.pending?.operationId !== current.operationId ||
          s.policyVersion !== current.policyVersion ||
          v.version !== current.manualSelectionVersion ||
          (v.summary?.key ?? null) !== current.priorSummaryKey
        )
          fail('AUTO_SELECTION_CHANGED', '這份背景摘要的原始授權或來源選擇已變更。')
        return s.pending
      }
      const issued = await control.withPolicyIfCurrent(
        current.operationId,
        routeProof(resolved) ?? null,
        async (i) => {
          if (closing) throw new Error('workspace closed')
          await check()
          job = await startJob(
            id,
            {
              kind: 'summary',
              operationId: i.operationId,
              selection: cleanChoice(i.selection),
              through: i.through,
              maxSummaryBytes: i.budget.outputBytes,
            },
            jobs,
            active.signal,
            defaults,
            {
              client: resolved,
              prepared,
              selection: i.selection,
              turn: i.evidence.turn,
              // Backoff relinquishes the provider. Re-read the current intent without
              // spending or renewing its single dispatch authorization.
              beforeRetry: async () => {
                try {
                  const pending = await check()
                  if (
                    closing ||
                    active.signal.aborted ||
                    !pending.dispatchClaimed ||
                    !pending.modelDispatchAuthorizationUsed
                  )
                    return false
                } catch (error) {
                  if (error.code === 'AUTO_SELECTION_CHANGED') return false
                  throw error
                }
              },
              check: async (record) => {
                if (
                  !(await control.authorizeModelDispatch(i.operationId, routeProof(resolved), async () => {
                    await check()
                    return await record()
                  }))
                )
                  fail('AUTO_DISPATCH_REVOKED', '派送前自動摘要授權已失效。')
              },
            },
          )
        },
      )
      if (!issued) {
        broadcast(id)
        return
      }
      broadcast(id)
      if (active.signal.aborted) stop()
      if (job?.owned) await jobs.join(id, job.id)
      await settle(id, current.sessionBirth, jobs, current)
    } catch (e) {
      // A lost handoff is looked up by the original job id. Never send a replacement from this catch.
      await settle(id, current.sessionBirth, jobs, current).catch(noop)
      note(id, e?.code ?? 'handoff-unconfirmed')
    } finally {
      active.signal.removeEventListener('abort', stop)
      controllers.delete(current.operationId)
      await resolved.dispose?.().catch(noop)
    }
  }
  function afterTurn(id, trigger, jobs, defaults = {}) {
    if (closing) return Promise.resolve()
    const found = loops.get(id),
      item = { trigger, jobs, defaults }
    if (found) {
      found.next = item
      return found.done
    }
    const slot = { next: item }
    loops.set(id, slot)
    slot.done = (async () => {
      try {
        while (slot.next && !closing) {
          const n = slot.next
          slot.next = null
          await drive(id, n.trigger, n.jobs, n.defaults)
        }
      } catch (e) {
        note(id, e.code ?? 'observation-unconfirmed')
      } finally {
        if (loops.get(id) === slot) loops.delete(id)
      }
    })()
    return slot.done
  }
  async function restore(id, operationId) {
    const birth = await short(id)
    if (!birth) return
    const control = ctl(id, birth),
      state = await control.read(),
      rec = state.recovery
    if (!rec || rec.operationId !== operationId) fail('AUTO_RESTORE_STALE', '找不到原摘要的還原收據。')
    const selected = await vault(id, birth).selected()
    if (selected.version !== rec.selectionVersion || selected.summary?.key !== rec.summaryKey)
      fail('AUTO_RESTORE_STALE', '摘要已經另有選擇，沒有覆蓋你的選擇。')
    await select(id, rec.selectionVersion, rec.priorSummaryKey)
    broadcast(id)
    return status(id)
  }
  return {
    status,
    configure,
    reconcile,
    afterTurn,
    restore,
    onChange(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    async drain(id) {
      await loops.get(id)?.done
    },
    async close() {
      closing = true
      for (const c of controllers.values()) c.abort()
      await Promise.allSettled([...loops.values()].map((l) => l.done))
      listeners.clear()
      notes.clear()
    },
  }
}
