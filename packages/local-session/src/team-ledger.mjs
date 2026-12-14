import { createHash } from 'node:crypto'
import { resolveTeamRoles, exampleTeamRoles } from '@ih-neo/agent-roles'
import { replayTeam, transitionTeam } from '@ih-neo/agent-team'
import { featureJournal } from './feature-journal.mjs'
import { sameRoute } from './auto-summary-plan.mjs'
import { unverified } from './team-model-settings.mjs'
import { localFailure } from './resource.mjs'
import { operatorJobId } from './jobs.mjs'

// All inputs here cross a JSON boundary. Canonical key order keeps route and
// source comparisons stable after a host has serialized a journal record.
export function teamDigest(value) {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest('hex')
}
export const reservedTeamOperation = (value) => /^team-v1-[0-9a-f]{64}$/.test(value)
export const teamOperation = (task) => 'team-v1-' + task.operationId
export const teamChanged = () => localFailure('TEAM_CHANGED', '團隊、模型或工作來源已變更，請重新核對。')
// A resumed run can depend on both an original tool job and an operator retry.
export const parentCallFor = (row, task) =>
  row.operatorClaims.has(task.operationId) ? undefined : row.spec.parentCall
const invalid = () => localFailure('INVALID_TEAM', '請核對團隊角色、任務範圍和相依順序。')
const only = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k))
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(id)

function teamPlan(spec) {
  return {
    type: 'start',
    scope: spec.scope,
    fingerprint: teamDigest(spec),
    roles: Object.fromEntries(
      Object.keys(spec.roles).map((id) => [
        id,
        spec.accessByRole[id] === 'diagnose' ? 'read' : spec.accessByRole[id],
      ]),
    ),
    policy: spec.policy,
    tasks: spec.tasks,
  }
}
function startCommand(spec) {
  const result = transitionTeam(replayTeam(spec.id), teamPlan(spec))
  if (result.kind !== 'applied') throw invalid()
  return result
}

export async function planTeam(input, context) {
  const { sessionId, birth, revision, scope, choices, signal, inspect, resolveRoute, limits } = context
  if (
    !only(input, ['id', 'leader', 'roles', 'accessByRole', 'overrides', 'policy', 'tasks']) ||
    !validId(input.id) ||
    !Array.isArray(input.tasks) ||
    !input.tasks.length
  )
    throw invalid()
  const used = new Set(input.tasks.map((t) => t?.role))
  const definitions = {}
  for (const role of used) {
    if (typeof role !== 'string' || !role.trim() || role === '__proto__') throw invalid()
    const custom = input.roles && Object.hasOwn(input.roles, role)
    const def = custom
      ? input.roles[role]
      : Object.hasOwn(exampleTeamRoles, role)
        ? exampleTeamRoles[role]
        : null
    if (!def) throw invalid()
    definitions[role] = def
  }
  if (input.roles !== undefined && !only(input.roles, [...used])) throw invalid()
  if (input.accessByRole !== undefined && !only(input.accessByRole, [...used])) throw invalid()
  const accessByRole = Object.fromEntries(
    [...used].map((id) => [
      id,
      Object.hasOwn(input.accessByRole ?? {}, id) ? input.accessByRole[id] : 'read',
    ]),
  )
  const roles = resolveTeamRoles({
    roles: definitions,
    ...(input.leader && { leader: input.leader }),
    accessByRole,
    overrides: input.overrides ?? {},
    defaults: context.preferences?.defaults ?? {},
    choices,
    signal,
  })
  for (const task of input.tasks) {
    if (!only(task, ['id', 'role', 'brief', 'files', 'dependsOn'])) throw invalid()
  }
  const policy = input.policy ?? { concurrency: Math.min(input.tasks.length, 3) }
  const spec = {
    id: input.id,
    sessionId,
    birth,
    revision: revision ?? null,
    scope,
    // Resolve against a null-prototype map. Persist plain JSON like the
    // other durable records so an append and a fresh read compare equally.
    roles: { ...roles },
    accessByRole,
    policy,
    tasks: input.tasks,
    routes: {},
    sources: {},
    limits,
  }
  if (input.leader) {
    const { main } = resolveTeamRoles({
      roles: { main: { description: 'Main conversation.' } },
      leader: input.leader,
      choices,
      signal,
    })
    const route = await resolveRoute(main.selection, signal)
    if (
      !route ||
      route.protocol !== main.protocol ||
      (context.leaderFingerprint !== undefined && route.fingerprint !== context.leaderFingerprint)
    )
      throw unverified()
    spec.leader = { selection: main.selection, route }
  }
  // Validate the whole graph before resolving a model or reading a source.
  startCommand(spec)
  const routes = []
  for (const [key, role] of Object.entries(roles)) {
    const route = await resolveRoute(role.selection, signal)
    if (!route || route.protocol !== role.protocol) throw teamChanged()
    if (role.selectionSource === 'leader' && !sameRoute(route, spec.leader?.route)) throw unverified()
    if (role.selectionSource === 'shared' || role.selectionSource === 'role') {
      const pinned = context.preferences.pins.get(role.selectionSource === 'shared' ? null : key)
      if (!pinned || !sameRoute(route, pinned.route)) throw unverified()
    }
    routes.push([key, route])
  }
  spec.routes = Object.fromEntries(routes)
  const sources = []
  for (const task of input.tasks) {
    if (accessByRole[task.role] === 'review' && !task.dependsOn.length) throw invalid()
    const request = teamRequest(spec, task)
    sources.push([task.id, await inspect(request, signal)])
  }
  spec.sources = Object.fromEntries(sources)
  signal.throwIfAborted()
  return spec
}

export function targetFor(row, task) {
  const alternate = row.targets?.get(task.fingerprint)
  if (alternate) return alternate
  const role = row.spec.roles[task.role]
  return {
    selection: role.selection,
    protocol: role.protocol,
    selectionSource: role.selectionSource ?? (role.inherited ? 'leader' : 'override'),
    route: row.spec.routes[task.role],
  }
}

export function teamRequest(spec, task, target) {
  const selection = target?.selection ?? spec.roles[task.role].selection
  const files = Object.hasOwn(spec.sources, task.id)
    ? spec.sources[task.id].map(({ path, version }) => ({ path, version }))
    : task.files
  return {
    kind: 'review',
    operationId: task.operationId ? teamOperation(task) : 'preview',
    selection,
    files,
    brief: task.brief,
    ...(spec.revision && { revision: spec.revision }),
    ...(spec.accessByRole[task.role] === 'propose' && { purpose: 'coding' }),
  }
}

export function previewTeam(spec) {
  return {
    id: spec.id,
    digest: teamDigest(spec),
    birth: spec.birth,
    leader: spec.leader?.selection ?? null,
    revision: spec.revision,
    roles: spec.roles,
    policy: spec.policy,
    accessByRole: spec.accessByRole,
    tasks: spec.tasks.map((t) => ({
      ...t,
      permission: spec.accessByRole[t.role],
      sources: spec.sources[t.id],
    })),
  }
}
export function describeTeam(row, running = false) {
  const { spec, state, issues } = row
  return {
    id: spec.id,
    birth: spec.birth,
    ...(spec.parentCall && { fromChat: true }),
    revision: state.revision,
    phase: state.phase,
    running,
    policy: state.policy,
    sourceRevision: spec.revision,
    leader: spec.leader?.selection ?? null,
    roles: spec.roles,
    tasks: state.tasks.map((task) => ({
      ...task,
      selection: targetFor(row, task).selection,
      protocol: targetFor(row, task).route.protocol,
      selectionSource: targetFor(row, task).selectionSource,
      ...(row.handoffs?.has(task.operationId) && {
        pendingModel: row.handoffs.get(task.operationId).selection,
      }),
      ...(task.workers.length && task.status !== 'pending'
        ? { jobId: operatorJobId(spec.sessionId, spec.birth, teamOperation(task)) }
        : {}),
      ...(issues.has(task.operationId) ? { code: issues.get(task.operationId) } : {}),
    })),
  }
}

export function teamLedger(storage, root, sessionId, birth) {
  const header = { kind: 'ih-neo/agent-team', schema: 1, sessionId, birth }
  const log = featureJournal(storage, root, teamDigest(header), header)
  function hydrate(rows, decode) {
    const byTeam = new Map()
    for (const row of rows) {
      const { spec, event, issue, destination, handoff, trigger } = decode(row)
      if (handoff) {
        const run = byTeam.get(handoff.teamId)
        if (
          !run ||
          event ||
          run.events.at(-1)?.revision !== handoff.revision ||
          handoff.digest !==
            teamDigest([header, handoff.teamId, handoff.operationId, handoff.revision, destination])
        )
          throw teamChanged()
        run.handoffs.set(handoff.operationId, destination)
        continue
      }
      const id = event.teamId
      if (!validId(id)) throw teamChanged()
      if (spec) {
        if (
          byTeam.has(id) ||
          spec.sessionId !== sessionId ||
          spec.birth !== birth ||
          spec.id !== id ||
          teamDigest(startCommand(spec).event) !== teamDigest(event)
        )
          throw teamChanged()
        byTeam.set(id, {
          spec,
          events: [],
          issues: new Map(),
          targets: new Map(),
          handoffs: new Map(),
          operatorClaims: new Set(),
        })
      }
      const run = byTeam.get(id)
      if (!run) throw teamChanged()
      if (trigger !== undefined) {
        if (trigger !== 'operator' || event.command.type !== 'claim' || !run.spec.parentCall) throw teamChanged()
        run.operatorClaims.add(event.command.operationId)
      }
      if (event.command.type === 'retarget') {
        const { fingerprint, role, operationIds } = event.command
        if (!destination || fingerprint !== teamDigest([header, id, role, operationIds, destination]))
          throw teamChanged()
        run.targets.set(fingerprint, destination)
        for (const operationId of operationIds) run.handoffs.delete(operationId)
      } else if (destination) throw teamChanged()
      if (event.command.type === 'cancel') run.handoffs.clear()
      if (event.command.type === 'receipt' && !['stopped', 'unknown'].includes(event.command.status))
        run.handoffs.delete(event.command.operationId)
      run.events.push(event)
      if (issue) run.issues.set(event.command.operationId, issue)
    }
    return byTeam
  }
  const open = (id, entry) => {
    if (!entry) throw localFailure('TEAM_NOT_FOUND', '找不到這個會話的團隊。')
    return {
      spec: entry.spec,
      state: replayTeam(id, entry.events),
      issues: entry.issues,
      targets: entry.targets,
      handoffs: entry.handoffs,
      operatorClaims: entry.operatorClaims,
    }
  }
  return {
    read: (id) => log.read((rows, decode) => open(id, hydrate(rows, decode).get(id))),
    list: () =>
      log.read((rows, decode) => [...hydrate(rows, decode)].reverse().map(([id, v]) => open(id, v))),
    async create(spec, validate) {
      const result = startCommand(spec)
      await log.change((rows, decode) => {
        if (hydrate(rows, decode).has(spec.id))
          throw localFailure('TEAM_EXISTS', '這支團隊已經建立。請查看現有工作。')
        return { spec, event: result.event }
      }, validate)
      // Only the supervisor created by this call owns the live tool grant.
      // Replaying the team restores the original provenance, never that grant.
      return {
        spec,
        state: result.state,
        issues: new Map(),
        targets: new Map(),
        handoffs: new Map(),
        operatorClaims: new Set(),
        approvedCall: spec.parentCall,
      }
    },
    async approveHandoff(row, task, destination, validate) {
      const teamId = row.spec.id,
        revision = row.state.revision,
        operationId = task.operationId
      if (!row.state.tasks.some((t) => t.operationId === operationId && t.status === 'claimed'))
        throw teamChanged()
      const digest = teamDigest([header, teamId, operationId, revision, destination])
      await log.change((rows, decode) => {
        const current = rows.findLast((r) => decode(r).event?.teamId === teamId)
        if (!current || decode(current).event.revision !== revision) throw teamChanged()
        return { handoff: { teamId, operationId, revision, digest }, destination }
      }, validate)
      row.handoffs.set(operationId, destination)
    },
    async commit(row, command, validate, issue, destination) {
      if (command.type === 'retarget') {
        if (!destination) throw teamChanged()
        const fingerprint = teamDigest([header, row.spec.id, command.role, command.operationIds, destination])
        command = { ...command, fingerprint }
      } else if (destination) throw teamChanged()
      const result = transitionTeam(row.state, command)
      if (result.kind === 'rejected') {
        if (result.reason === 'diagnosis-required')
          throw localFailure('TEAM_DIAGNOSIS_REQUIRED', '請先說明失敗原因與重試時已改變的條件。')
        throw invalid()
      }
      if (result.kind !== 'applied') return
      const operator = command.type === 'claim' && row.spec.parentCall && !row.approvedCall
      await log.change((rows, decode) => {
        // Claims are durable before dispatch, even if another host races us.
        const current = rows.findLast((r) => decode(r).event?.teamId === row.spec.id)
        if (!current || decode(current).event.revision !== row.state.revision) throw teamChanged()
        return {
          event: result.event,
          ...(operator && { trigger: 'operator' }),
          ...(issue && { issue }),
          ...(destination && { destination }),
        }
      }, validate)
      row.state = result.state
      if (operator) row.operatorClaims.add(command.operationId)
      if (destination) row.targets.set(command.fingerprint, destination)
      if (command.type === 'retarget') for (const op of command.operationIds) row.handoffs.delete(op)
      if (command.type === 'receipt' && !['stopped', 'unknown'].includes(command.status))
        row.handoffs.delete(command.operationId)
      if (command.type === 'cancel') row.handoffs.clear()
      if (issue) row.issues.set(command.operationId, issue)
      return result.claim
    },
  }
}
