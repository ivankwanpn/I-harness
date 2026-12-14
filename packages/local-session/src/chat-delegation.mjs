import { createHash } from 'node:crypto'
import { localFailure, withResource } from './resource.mjs'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { parseTeamVerdict } from '@ih-neo/agent-team'
import { TeamStartRefused } from './team-work.mjs'

const denied = () => localFailure('TEAM_AUTHORIZATION_REQUIRED', '這次分工需要你核對角色、檔案及模型。')
const refused = (errorCode) => ({
  errorCode,
  content: JSON.stringify({
    status: 'rejected',
    errorCode,
    message: 'No team was started. Check the current models and files before requesting approval again.',
  }),
})
const roles = ['architect', 'test_engineer', 'diagnostician', 'reviewer', 'implementer']
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['tasks'],
  properties: {
    tasks: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'role', 'brief', 'files', 'dependsOn'],
        properties: {
          id: { type: 'string' },
          role: { type: 'string', enum: roles },
          brief: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          dependsOn: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
}
function definition(args, ctx, grant) {
  if (
    !grant ||
    !args ||
    Object.keys(args).some((k) => k !== 'tasks') ||
    !Array.isArray(args.tasks) ||
    !args.tasks.every((t) => roles.includes(t?.role))
  )
    throw denied()
  const id =
    'chat-' +
    createHash('sha256')
      .update(JSON.stringify([grant.birth, ctx.inputId, ctx.start, ctx.request, ctx.callId]))
      .digest('hex')
  const { profile, model, reasoningEffort } = grant.binding
  return {
    id,
    tasks: args.tasks,
    accessByRole: Object.fromEntries(
      args.tasks.map((t) => [
        t.role,
        t.role === 'reviewer' ? 'review' : t.role === 'diagnostician' ? 'diagnose' : 'read',
      ]),
    ),
    leader: { profile, model, ...(reasoningEffort !== undefined && { reasoningEffort }) },
  }
}

// No child can select a recipient, request writes or gain access by replaying
// a queued turn. One operator approval pins all jobs and their parent return.
export function chatDelegation({ id, birth, teams, jobs, location, limits, onReport }) {
  const owners = new Map(),
    approvals = new WeakMap()
  const eligible = (key) => owners.has(key)
  async function approval(call, ctx, signal) {
    approvals.delete(ctx)
    const owner = owners.get(ctx.inputId)
    if (!owner) throw denied()
    const input = definition(JSON.parse(call.argumentsJson), ctx, owner)
    const parentCall = { inputId: ctx.inputId, start: ctx.start, request: ctx.request, callId: ctx.callId }
    const options = { ...limits, parentCall, leaderFingerprint: owner.binding.fingerprint }
    let plan
    try {
      plan = await teams.preview(id, input, signal, options)
    } catch (cause) {
      signal.throwIfAborted()
      if (cause?.code === 'ROLE_ROUTE_CHANGED' || cause?.code === 'TEAM_CHANGED') return
      throw cause
    }
    signal.throwIfAborted()
    if (plan.birth !== birth || owner !== owners.get(ctx.inputId)) return
    approvals.set(ctx, { owner, input, options, digest: plan.digest })
    return {
      kind: 'team',
      profile: owner.binding.profile,
      model: owner.binding.model,
      tasks: plan.tasks.map((t) => ({
        id: t.id,
        role: t.role,
        brief: t.brief,
        files: t.sources.map(({ path, bytes, version }) => ({ path, bytes, version })),
        dependsOn: t.dependsOn,
        protocol: plan.roles[t.role].protocol,
        selection: plan.roles[t.role].selection,
      })),
    }
  }
  async function report(owner, input, context) {
    const state = await teams.join(id, input.id, jobs)
    if (!onReport || state.phase !== 'completed' || state.birth !== birth) return
    const results = []
    for (const t of state.tasks) {
      const job = await jobs.get(id, t.jobId, true, birth)
      if (
        !job ||
        job.status !== 'completed' ||
        job.stopRequested ||
        job.trigger !== 'approved-tool' ||
        job.parentCall?.inputId !== context.inputId ||
        !job.receipt?.sha256 ||
        !job.result?.text
      )
        throw denied()
      const evidence = createHash('sha256')
        .update(JSON.stringify([job.id, job.receipt.sha256]))
        .digest('hex')
      if (t.receipt?.evidence !== evidence) throw denied()
      const content =
        t.permission === 'review'
          ? parseTeamVerdict(
              job.result.text,
              t.dependsOn.map((name) => state.tasks.find((s) => s.id === name).receipt.evidence),
            ).summary
          : job.result.text
      results.push({ id: t.id, role: t.role, brief: t.brief, jobId: job.id, content })
    }
    const parent = await withResource(await location(id).read(), (log) => {
      if (log.records()[0].digest !== birth) throw denied()
      return openTextEventHistory(log).inputs.find((item) => item.inputId === context.inputId)
    })
    if (!parent || parent.start !== context.start || !['completed', 'started'].includes(parent.status))
      return owner.issue?.(input.id)
    await onReport({
      teamId: input.id,
      birth,
      sessionId: id,
      parentCall: context,
      binding: owner.binding,
      results,
    })
  }
  const tool = {
    effect: 'execute',
    deferred: true,
    confirmEachCall: true,
    requiresLiveAdmission: false,
    definition: {
      name: 'start_team',
      description:
        'Delegate independent work in the background when requested by the user or applicable instructions. Submit named read-only tasks, exact files, and prerequisites. A reviewer must depend on the work being checked. The operator approves recipients and cost. Report acceptance, keep helping, and do not poll. Completed findings return to this conversation.',
      inputSchema: schema,
    },
    async execute(args, ctx) {
      const plan = approvals.get(ctx)
      approvals.delete(ctx)
      if (!plan || plan.owner !== owners.get(ctx.inputId)) return refused('TEAM_AUTHORIZATION_REQUIRED')
      const { owner, input, digest, options } = plan
      let state
      try {
        state = await teams.start(id, input, digest, jobs, ctx.signal, options)
      } catch (cause) {
        if (!(cause instanceof TeamStartRefused)) throw cause
        if (ctx.signal.aborted) return refused('TOOL_CANCELLED_BEFORE_DISPATCH')
        return refused(cause.code)
      }
      void report(owner, input, options.parentCall).catch(() => owner.issue?.(input.id))
      return {
        content: JSON.stringify({
          teamId: state.id,
          status: 'accepted',
          tasks: state.tasks.map((t) => ({ id: t.id, role: t.role })),
        }),
      }
    },
  }
  return {
    tool,
    eligible,
    approval,
    admit(inputId, binding, issue) {
      if (!binding?.fingerprint || !onReport || !jobs || owners.has(inputId)) return
      owners.set(inputId, { birth, binding: Object.freeze({ ...binding }), issue })
    },
    retire: (inputId) => owners.delete(inputId),
    close: () => owners.clear(),
  }
}
