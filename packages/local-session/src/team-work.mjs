import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import { readyTasks } from '@ih-neo/agent-team'
import { localFailure, withResource } from './resource.mjs'
import {
  teamDigest,
  teamOperation,
  teamChanged,
  describeTeam,
  previewTeam,
  planTeam,
  teamLedger,
  teamRequest,
  targetFor,
  reservedTeamOperation,
} from './team-ledger.mjs'
import { handoffFor, outcomeFor, teamMayApply } from './team-handoff.mjs'
import { changeRequests, prepareChange, coordinatorMessage } from './team-reassignment.mjs'

const unavailable = () => localFailure('TEAM_NOT_ATTACHED', '團隊由其他視窗執行或上次執行尚待核對。')
const stopped = () => localFailure('TEAM_STOPPED', '團隊已停止。')
const issue = (err) =>
  typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{0,80}$/.test(err.code) ? err.code : 'TEAM_STEP_FAILED'
const signalOf = (signal) => signal ?? new AbortController().signal

// Only checks known to precede the team append may produce this refusal.
// A lost create receipt or a failure after attachment must stay unconfirmed.
export class TeamStartRefused extends Error {
  constructor(cause) {
    super('Team validation failed before creation.', { cause })
    const code = cause?.code
    this.code = code === 'TEAM_CHANGED' || code === 'ROLE_ROUTE_CHANGED' ? code : 'TEAM_PREFLIGHT_FAILED'
  }
}

// Every transition is serialized only inside this team. The actual model jobs
// run outside this queue, so a slow source/model never holds the session writer.
function supervise(run) {
  const { row, ledger, jobs, publish, authorize, dispatch, signature, retire } = run
  const { sessionId: id, birth } = row.spec
  const pending = new Map()
  const controller = new AbortController()
  const active = controller.signal
  let tail = Promise.resolve(),
    closed = false
  const done = Promise.withResolvers()
  done.promise.catch(() => {})
  function finish(error) {
    if (closed) return done.promise
    closed = true
    void Promise.resolve()
      .then(retire)
      .then(
        () => {
          const last = describeTeam(row, false)
          publish(last)
          if (error) done.reject(error)
          else done.resolve(last)
        },
        (err) => done.reject(error ? new AggregateError([error, err], 'Team cleanup failed') : err),
      )
    return done.promise
  }
  const stopJob = async (task) => {
    const job = await jobs.lookup(id, birth, teamOperation(task))
    if (job?.owned) {
      await jobs.cancel(id, job.id)
      await jobs.join(id, job.id)
    }
  }
  async function interrupt(error) {
    if (closed) return
    controller.abort()
    await Promise.allSettled([...pending.values()].map(stopJob))
    finish(error)
  }
  function serial(op) {
    const next = tail.then(() => (closed ? undefined : op()))
    tail = next.catch(interrupt)
    return next
  }
  // A rejected control request must not revoke unrelated work.
  function control(op) {
    const next = tail.then(() => {
      if (closed || active.aborted) throw unavailable()
      return op()
    })
    tail = next.catch(() => {})
    return next
  }
  const switches = changeRequests({
    row,
    jobs,
    serialize: control,
    publish: () => publish(describeTeam(row, true)),
    async apply(command, target) {
      await ledger.commit(row, command, authorize, undefined, target)
    },
    async stop(task, target, signal, valid) {
      await authorize()
      await run.checkTarget(row, task, target, signal)
      const job = await jobs.lookup(id, birth, teamOperation(task))
      if (!job?.owned || job.stopRequested || !valid()) throw teamChanged()
      await ledger.approveHandoff(row, task, target, async () => {
        await authorize()
        signal.throwIfAborted()
        if (!valid() || active.aborted) throw unavailable()
      })
      signal.throwIfAborted()
      if (!valid() || active.aborted) throw unavailable()
      await jobs.cancel(id, job.id)
    },
  })
  async function commit(command, code) {
    const value = await ledger.commit(row, command, authorize, code)
    publish(describeTeam(row, true))
    return value
  }
  async function work(task, request, context) {
    active.throwIfAborted()
    await authorize()
    const job = await dispatch(id, request, jobs, active, context)
    if (active.aborted && job.owned) await jobs.cancel(id, job.id)
    const terminal = await jobs.join(id, job.id)
    return outcomeFor(row, task, terminal)
  }
  async function failed(task, error) {
    // If dispatch crossed the durable job boundary, reconcile its receipt.
    // A missing/nonterminal original is never taken as permission to resend.
    const prior = await jobs.lookup(id, birth, teamOperation(task))
    if (prior) return outcomeFor(row, task, await jobs.join(id, prior.id))
    return {
      event: { type: 'receipt', operationId: task.operationId, status: 'failed' },
      issue: issue(error),
    }
  }
  async function receive(task, result) {
    pending.delete(task.operationId)
    if (!active.aborted) {
      await commit(result.event, result.issue)
      await switches.settled(task, result.event)
    }
    return pump()
  }
  async function pump() {
    if (active.aborted) {
      if (!pending.size && row.state.phase === 'cancelled') finish()
      return
    }
    for (const next of readyTasks(row.state)) {
      if (active.aborted) break
      const target = targetFor(row, next)
      const request = teamRequest(row.spec, next, target)
      const context = {
        ...(await handoffFor(row, next, jobs)),
        ...(row.approvedCall && { parentCall: row.approvedCall }),
        role: next.role,
        route: target.route,
        birth,
        limits: row.spec.limits,
        scope: row.spec.scope,
        permission: next.permission,
      }
      if (active.aborted) break
      // A claim pins the exact normalized request and handoff. Recovery never
      // trusts an operation id alone, even if the provider binding is unchanged.
      const task = await commit({
        type: 'claim',
        workerId: teamDigest([next.operationId, signature(request, context)]),
        operationId: next.operationId,
      })
      if (!task) throw teamChanged()
      pending.set(task.operationId, task)
      // The only path which invokes a model follows a new successful claim.
      void work(task, request, context)
        .catch((e) => failed(task, e))
        .then((result) => serial(() => receive(task, result)))
        .catch(interrupt)
    }
    if (!pending.size && !active.aborted) finish()
  }
  return {
    done: done.promise,
    begin: () => serial(pump),
    switches,
    async cancel() {
      if (closed) return done.promise
      controller.abort()
      await serial(async () => {
        if (!['completed', 'cancelled'].includes(row.state.phase)) await commit({ type: 'cancel' })
        await Promise.allSettled([...pending.values()].map(stopJob))
        if (!pending.size) finish()
      })
      return done.promise
    },
  }
}

export function teamWork({
  storage,
  root,
  scope,
  location,
  authorize,
  checkHost,
  prepare,
  dispatch,
  signature,
  locks,
  roleModels,
  selectTarget,
}) {
  const live = new Map(),
    listeners = new Set()
  let closed = false
  const keyFor = (id, teamId) => JSON.stringify([id, teamId])
  async function destination(selection, signal) {
    const {
      selection: { protocol, ...model },
      route,
    } = await selectTarget(selection, signal)
    return { selection: model, protocol, selectionSource: 'change', route }
  }
  async function checkTarget(row, task, target, signal) {
    const confirmed = await destination(target.selection, signal)
    if (teamDigest(confirmed) !== teamDigest(target)) throw teamChanged()
    const current = await prepare(row.spec.sessionId, signal, row.spec.limits)
    if (current.birth !== row.spec.birth || (current.revision ?? null) !== row.spec.revision)
      throw teamChanged()
    const sources = await current.inspect(teamRequest(row.spec, task, target), signal)
    if (teamDigest(sources) !== teamDigest(row.spec.sources[task.id])) throw teamChanged()
    signal.throwIfAborted()
  }
  function show(id, row) {
    const owner = live.get(keyFor(id, row.spec.id))
    const state = describeTeam(row, !!owner)
    if (owner) state.changes = owner.switches.marker()
    return state
  }
  function publish(id, data) {
    for (const listener of listeners) {
      try {
        listener(id, structuredClone(data))
      } catch {
        /* Observation cannot grant or undo dispatch. */
      }
    }
  }
  async function bound(id) {
    if (closed) throw stopped()
    await authorize()
    const birth = await withResource(await location(id).read(), (log) => log.records()[0].digest)
    return { birth, ledger: teamLedger(storage, root, id, birth) }
  }
  async function plan(id, input, signal, limits) {
    const selected = structuredClone(input)
    const { parentCall, leaderFingerprint } = limits
    if (parentCall && (!selected?.leader || !leaderFingerprint)) throw teamChanged()
    const safe = {}
    for (const key of ['maxRequestBytes', 'maxOutputTokens']) {
      if (limits[key] === undefined) continue
      if (!Number.isSafeInteger(limits[key]) || limits[key] < 1) throw teamChanged()
      safe[key] = limits[key]
    }
    const context = await prepare(id, signal, safe)
    const preferences = await roleModels.pins()
    const spec = await planTeam(selected, {
      sessionId: id,
      scope,
      limits: safe,
      signal,
      ...context,
      preferences,
      leaderFingerprint,
    })
    if (parentCall) {
      if (Object.values(spec.accessByRole).includes('propose')) throw teamChanged()
      spec.parentCall = structuredClone(parentCall)
    }
    return spec
  }
  function guard(id, birth) {
    return async () => {
      await authorize()
      await withResource(await location(id).read(), (log) => {
        if (log.records()[0].digest !== birth) throw teamChanged()
      })
    }
  }
  // The run lease is distinct from the feature journal's short append lease.
  // A passive window may read while work is active, but cannot settle part of it.
  async function exclusive(id, birth, teamId, action, start = false) {
    const { acquireSessionLock, SessionLockConflictError } = await locks()
    const lockPath = path.join(root, teamDigest([id, birth, teamId]) + '.team.lock')
    await mkdir(root, { recursive: true })
    const owner = await acquireSessionLock({ lockPath, deadlineMs: 0 }).catch((e) => {
      if (e instanceof SessionLockConflictError) {
        if (start) throw localFailure('TEAM_EXISTS', '這支團隊已經建立。請查看現有工作。')
        throw unavailable()
      }
      throw e
    })
    let retained = false
    try {
      if (closed) throw stopped()
      return await action((row, ledger, jobs) => {
        const attached = attach(id, row, ledger, jobs, owner)
        retained = true
        return attached
      })
    } finally {
      if (!retained) await owner.release()
    }
  }
  function attach(id, row, ledger, jobs, lease) {
    if (closed) throw stopped()
    const key = keyFor(id, row.spec.id)
    if (live.has(key)) throw unavailable()
    const owner = supervise({
      row,
      ledger,
      jobs,
      dispatch,
      signature,
      checkTarget,
      authorize: guard(id, row.spec.birth),
      retire: async () => {
        try {
          await lease.release()
        } finally {
          live.delete(key)
        }
      },
      publish: (data) => publish(id, data),
    })
    live.set(key, owner)
    void owner.begin().catch(() => {})
    const accepted = describeTeam(row, true)
    publish(id, accepted)
    return structuredClone(accepted)
  }
  async function status(id, teamId, jobs) {
    checkHost(jobs)
    const { ledger } = await bound(id)
    const row = await ledger.read(teamId)
    return show(id, row)
  }
  return {
    models: { read: roleModels.read, save: roleModels.save, openMember: roleModels.openMember },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async preview(id, input, signal, limits = {}) {
      if (closed) throw stopped()
      return previewTeam(await plan(id, input, signalOf(signal), limits))
    },
    async start(id, input, digest, jobs, signal, limits = {}) {
      const active = signalOf(signal)
      async function preflight(check) {
        try {
          return await check()
        } catch (cause) {
          if (!limits.parentCall) throw cause
          throw new TeamStartRefused(cause)
        }
      }
      const { spec, birth, ledger } = await preflight(async () => {
        checkHost(jobs)
        const spec = await plan(id, input, active, limits)
        if (digest !== teamDigest(spec)) throw teamChanged()
        const { birth, ledger } = await bound(id)
        if (birth !== spec.birth) throw teamChanged()
        return { spec, birth, ledger }
      })
      return exclusive(
        id,
        birth,
        spec.id,
        async (attachRun) => {
          const verify = guard(id, birth)
          const row = await ledger.create(spec, () =>
            preflight(async () => {
              await verify()
              active.throwIfAborted()
              if (closed) throw stopped()
            }),
          )
          return attachRun(row, ledger, jobs)
        },
        true,
      )
    },
    status,
    async list(id, jobs) {
      checkHost(jobs)
      const { ledger } = await bound(id)
      return (await ledger.list()).map((row) => show(id, row))
    },
    async previewModel(id, teamId, { role, selection }, jobs, signal) {
      checkHost(jobs)
      if (!live.has(keyFor(id, teamId))) throw unavailable()
      const target = await destination(structuredClone(selection), signalOf(signal))
      const { ledger } = await bound(id)
      return prepareChange(await ledger.read(teamId), role, target)
    },
    async changeModel(id, teamId, request, jobs, signal) {
      checkHost(jobs)
      const active = signalOf(signal)
      const { role, selection, digest } = structuredClone(request)
      const owner = live.get(keyFor(id, teamId))
      if (!owner) throw unavailable()
      const target = await destination(selection, active)
      active.throwIfAborted()
      return owner.switches.commit({ role, digest }, target)
    },
    async leaderForReview(id, teamId, signal) {
      const { ledger } = await bound(id)
      const { spec } = await ledger.read(teamId)
      if (!spec.leader) throw unavailable()
      const confirmed = await destination(spec.leader.selection, signal)
      if (teamDigest(confirmed.route) !== teamDigest(spec.leader.route)) throw teamChanged()
      return { selection: spec.leader.selection, fingerprint: confirmed.route.fingerprint }
    },
    async bindModelReview(id, teamId, decisions, inputId) {
      const owner = live.get(keyFor(id, teamId))
      if (!owner || !inputId || !Array.isArray(decisions) || !decisions.length) throw unavailable()
      return coordinatorMessage(await owner.switches.bind(decisions, inputId))
    },
    endModelReview(id, inputId) {
      for (const [key, owner] of live) if (JSON.parse(key)[0] === id) owner.switches.drop(inputId)
    },
    abandonModelReview(id, teamId, tickets) {
      live.get(keyFor(id, teamId))?.switches.drop(undefined, tickets)
    },
    async modelDecision(teamId, request, ctx) {
      const owner = live.get(keyFor(ctx.sessionId, teamId))
      if (!owner) throw unavailable()
      return owner.switches.resolve(request, ctx)
    },
    async join(id, teamId, jobs) {
      checkHost(jobs)
      return live.get(keyFor(id, teamId))?.done ?? status(id, teamId, jobs)
    },
    async cancel(id, teamId, jobs) {
      checkHost(jobs)
      const existing = live.get(keyFor(id, teamId))
      if (existing) return existing.cancel()
      const { birth, ledger } = await bound(id)
      return exclusive(id, birth, teamId, async () => {
        const row = await ledger.read(teamId)
        if (!['cancelled', 'completed'].includes(row.state.phase))
          await ledger.commit(row, { type: 'cancel' }, guard(id, birth))
        const result = describeTeam(row, false)
        publish(id, result)
        return result
      })
    },
    async resume(id, teamId, command, jobs, signal) {
      checkHost(jobs)
      const active = signalOf(signal)
      if (live.has(keyFor(id, teamId))) throw unavailable()
      const { birth, ledger } = await bound(id)
      const request = structuredClone(command)
      return exclusive(id, birth, teamId, async (attachRun) => {
        const row = await ledger.read(teamId)
        if (!Number.isSafeInteger(request?.revision) || request.revision !== row.state.revision)
          throw teamChanged()
        if (['completed', 'cancelled'].includes(row.state.phase)) return describeTeam(row)
        const verify = guard(id, birth)
        // Reconcile a loss of power by original Job id. Never claim that id again.
        for (const t of row.state.tasks.filter((t) => t.status === 'claimed' || t.status === 'unknown')) {
          active.throwIfAborted()
          const job = await jobs.lookup(id, birth, teamOperation(t))
          const result = outcomeFor(row, t, job)
          if (result.event.status === 'unknown' && t.status === 'unknown') continue
          await ledger.commit(row, result.event, verify, result.issue)
        }
        const retry = request.operationId
        let replaced = false
        // A confirmed replacement survives loss of the host between a stop
        // receipt and the new assignment. Only an explicit resume reaches here.
        for (const task of row.state.tasks) {
          const target = row.handoffs.get(task.operationId)
          if (!target || task.status !== 'stopped' || (retry && retry !== task.operationId)) continue
          const old = await jobs.lookup(id, birth, teamOperation(task))
          if (
            !old?.receipt?.sha256 ||
            old.status !== 'stopped' ||
            !old.stopRequested ||
            old.lastObservedStatus ||
            old.result?.suggestion ||
            old.result?.codingRequest ||
            old.result?.producedRevision
          )
            throw unavailable()
          if (outcomeFor(row, task, old).event.status !== 'stopped') throw unavailable()
          await checkTarget(row, task, target, active)
          await ledger.commit(
            row,
            { type: 'retarget', role: task.role, operationIds: [task.operationId] },
            verify,
            undefined,
            target,
          )
          if (retry === task.operationId) replaced = true
        }
        if (retry && !replaced) {
          active.throwIfAborted()
          await ledger.commit(
            row,
            {
              type: 'retry',
              operationId: request.operationId,
              ...(request.diagnosis && { diagnosis: request.diagnosis }),
            },
            verify,
          )
        }
        if (row.state.phase !== 'active') return describeTeam(row)
        active.throwIfAborted()
        return attachRun(row, ledger, jobs)
      })
    },
    async mayApply(id, job) {
      if (!reservedTeamOperation(job.operationId)) return true
      const ledger = teamLedger(storage, root, id, job.birth)
      return teamMayApply(await ledger.list(), job)
    },
    async close() {
      closed = true
      const results = await Promise.allSettled([...live.values()].map((controller) => controller.cancel()))
      listeners.clear()
      const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason)
      if (errors.length) throw new AggregateError(errors, 'Failed to close teams')
    },
  }
}
