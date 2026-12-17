import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import {
  localWorkspace,
  selectModel,
  withResource,
  localFailure,
  createGoalRunner,
} from '@ih-neo/local-session'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { terminalText } from './turn-output.mjs'
export const goalHelp = [
  'ih-neo goal status [--workspace DIR] [--session ID] [--lookup OPERATION_ID] [--json]',
  'ih-neo goal create|change --objective TEXT --operation-id ID [--budget-tokens N|none] [--propose]',
  'ih-neo goal run|resume --operation-id ID --model MODEL [--ih-profile PROFILE] [--effort LEVEL] [--propose] [--verify-node PATH] [--approval scoped|ask-all|ask-changes] [--events] [--json]',
  'ih-neo goal pause|enable --operation-id ID [--json]',
  'ih-neo goal complete --operation-id ID --evidence TEXT [--evidence TEXT ...] [--json]',
].join('\n')
const invalid = () => {
  throw localFailure('INVALID_GOAL_ARGUMENT', goalHelp)
}
const openStatus = new Set(['queued', 'started'])
function cliHost(ws, options, notify) {
  const actors = new Map()
  let driver,
    closing = false
  const jobs = ws.backgroundJobs((j) => {
    if (['completed', 'passed', 'failed', 'incomplete', 'stopped', 'unconfirmed'].includes(j.status))
      driver?.wake(j.sessionId)
  })
  async function open(id, r, anchor, ticket, cold = false) {
    if (closing) throw localFailure('GOAL_RUN_CLOSED', 'Goal owner has closed.')
    const prior = actors.get(id)
    if (prior) await prior.done
    ticket.check()
    const loc = ws.location(id, {
      propose: anchor.mode === 'proposal',
      verifyNode: anchor.mode === 'proposal' ? options.verifyNode : undefined,
    })
    const client = await selectModel(ws.load, {
      profile: anchor.selection.profile ?? undefined,
      model: anchor.selection.model,
      reasoningEffort: anchor.selection.reasoningEffort,
    })
    let adopted = false
    try {
      if (!anchor.fingerprint || anchor.fingerprint !== client.binding.fingerprint)
        throw localFailure('GOAL_MODEL_CHANGED', 'The selected route has changed.')
      const log = await loc.writer(true)
      let ex
      try {
      if (log.records()[0].digest !== anchor.birth)
        throw localFailure('GOAL_SOURCE_CHANGED', 'The original session was replaced.')
      const inputs = openTextEventHistory(log).inputs,
        known = inputs.find((i) => i.inputId === r.inputId)
      if (inputs.some((i) => i.inputId !== r.inputId && openStatus.has(i.status)))
        throw localFailure('GOAL_USER_INPUT_FIRST', 'An operator input already has priority.')
      if (
        known &&
        (!cold ||
          known.status !== 'queued' ||
          known.text !== r.text ||
          known.binding?.fingerprint !== anchor.fingerprint)
      )
        throw localFailure(
          'GOAL_INPUT_CHANGED',
          'This round already has a different or unconfirmed admission.',
        )
      ticket.check()
      const ask =
        process.stdin.isTTY && process.stderr.isTTY
          ? async (call, ctx, effect, _modelWork, _testRuntime, _command, _policy, signal) => {
              const rl = createInterface({ input: process.stdin, output: process.stderr })
              try {
                const answer = await rl.question(
                  terminalText(effect + ' ' + call.name + '\n' + call.argumentsJson + '\nAllow once? [y/N] '),
                  { signal: signal ?? ctx.signal },
                )
                return /^y(es)?$/i.test(answer.trim()) ? 'allow' : 'deny'
              } finally {
                rl.close()
              }
            }
          : undefined
      ex = await loc.execute(log, client, {
        backgroundJobs: jobs,
        requestApproval: ask,
        offerProposalTools: anchor.mode === 'proposal',
      })
      if (!cold)
        await ex.submit(
          r.inputId,
          r.text,
          client,
          anchor.mode === 'proposal',
          undefined,
          undefined,
          anchor.approval,
          ticket,
        )
      const actor = { ex, log, inputId: r.inputId, done: null }
      actors.set(id, actor)
      actor.done = ex.session
        .settled(r.inputId)
        .catch(() => {})
        .then(async () => {
          try {
            await ex.close()
          } finally {
            await log.close()
          }
        })
        .finally(async () => {
          try {
            await client.dispose?.().catch(() => {})
          } finally {
            if (actors.get(id) === actor) actors.delete(id)
            driver.wake(id)
          }
        })
      void actor.done.catch(() => {})
      adopted = true
      return { inputId: r.inputId }
      } catch (e) {
        if (ex) await ex.close().catch(() => {})
        await log.close().catch(() => {})
        throw e
      }
    } catch (error) {
      if (!adopted) await client.dispose?.().catch(() => {})
      throw error
    }
  }
  driver = createGoalRunner(ws, {
    jobs,
    async resolve(c, _id, mode, approval) {
      if (
        !['scoped', 'ask-changes', 'ask-all'].includes(approval ?? 'scoped') ||
        (mode === 'proposal' && !options.propose)
      )
        invalid()
      const client = await selectModel(ws.load, {
        profile: c.profile ?? undefined,
        model: c.model,
        reasoningEffort: c.reasoningEffort,
      })
      try {
        return client.binding
      } finally {
        await client.dispose?.()
      }
    },
    submit: open,
    recoverQueued: (id, r, a, t) => open(id, r, a, t, true),
    isLocal: (id, input) => {
      const actor = actors.get(id)
      return Boolean(actor && actor.inputId === input && actor.ex.session.unconfirmedTurn !== input)
    },
    async cancelOwned(id, input) {
      const a = actors.get(id)
      if (a?.inputId === input) await a.ex.session.cancel(input)
    },
    notice: notify,
  })
  return {
    driver,
    async close() {
      closing = true
      try {
        await driver.close()
      } finally {
        await Promise.allSettled([...actors.values()].map((a) => a.done))
        await jobs.close()
      }
    },
  }
}
export async function runGoal(args) {
  if (!args.length || ['--help', '-h', 'help'].includes(args[0])) {
    console.log(goalHelp)
    return
  }
  const [action, ...rest] = args
  if (!['status', 'create', 'change', 'run', 'resume', 'pause', 'enable', 'complete'].includes(action))
    invalid()
  const { values: v } = parseArgs({
    args: rest,
    options: {
      workspace: { type: 'string' },
      session: { type: 'string' },
      json: { type: 'boolean' },
      lookup: { type: 'string' },
      objective: { type: 'string' },
      'operation-id': { type: 'string' },
      'budget-tokens': { type: 'string' },
      propose: { type: 'boolean' },
      events: { type: 'boolean' },
      model: { type: 'string' },
      'ih-profile': { type: 'string' },
      effort: { type: 'string' },
      approval: { type: 'string' },
      'verify-node': { type: 'string' },
      evidence: { type: 'string', multiple: true },
    },
  })
  const id = v.session ?? 'main',
    op = v['operation-id']
  const permitted = new Set([
    'workspace',
    'session',
    'json',
    ...(action === 'status' ? ['lookup'] : ['operation-id']),
    ...(['create', 'change'].includes(action) ? ['objective', 'budget-tokens', 'propose'] : []),
    ...(['run', 'resume'].includes(action)
      ? ['model', 'ih-profile', 'effort', 'approval', 'propose', 'verify-node', 'events']
      : []),
    ...(action === 'complete' ? ['evidence'] : []),
  ])
  if (
    Object.keys(v).some((k) => !permitted.has(k)) ||
    (action !== 'status' && !/^[a-zA-Z0-9_-]{1,128}$/.test(op ?? ''))
  )
    invalid()
  return withResource(await localWorkspace(v.workspace ?? process.cwd()), async (ws) => {
    const output = (v0, h) => console.log(v.json ? JSON.stringify(v0) : terminalText(h))
    let goal = await ws.goal(id)
    const terminal = Promise.withResolvers()
    const client = cliHost(
      ws,
      { propose: v.propose === true, verifyNode: v['verify-node'] },
      (_id, state) => {
        if (v.events) console.error(JSON.stringify({ type: 'goal-run', state }))
        if (!state.owned && ['complete', 'paused', 'blocked', 'budget-exhausted'].includes(state.phase))
          terminal.resolve(state)
      },
    )
    return withResource(client, async () => {
      const driver = client.driver
      if (action === 'status') {
        const run = v.lookup ? await driver.lookup(id, v.lookup) : await driver.inspect(id)
        output(
          { goal, run },
          [goal?.objective ?? 'No goal', run?.phase ?? 'Not running', run?.reason].filter(Boolean).join('\n'),
        )
        return
      }
      if (action === 'run' || action === 'resume') {
        if (!v.model?.trim() || !goal) invalid()
        const stored = await driver.lookup(id, op),
          prior = await driver.inspect(id)
        const request = {
          operationId: op,
          expected: stored?.request?.expected ?? goal.ref,
          selection: {
            profile: v['ih-profile'] ?? null,
            model: v.model,
            ...(v.effort && { reasoningEffort: v.effort }),
          },
          mode: v.propose ? 'proposal' : 'read',
          approval: v.approval ?? 'scoped',
        }
        if (action === 'resume') {
          if (!prior) invalid()
          if (!stored && goal.status === 'paused') {
            goal = await ws.goal(id, {
              type: 'resume',
              actor: 'user',
              expected: goal.ref,
              commandId: 'unpause-' + op,
            })
            request.expected = goal.ref
          }
          request.resume = stored?.request?.resume ?? { runId: prior.runId, version: prior.version }
        }
        let interrupted = false
        const stop = () => {
          interrupted = true
          void driver.stop(id).catch(() => {})
        }
        process.on('SIGINT', stop)
        process.on('SIGTERM', stop)
        try {
          const state = await driver.start(id, request)
          if (interrupted) await driver.stop(id)
          const current =
            !stored &&
            state.owned &&
            !['complete', 'paused', 'blocked', 'budget-exhausted'].includes(state.phase)
              ? await terminal.promise
              : state
          output(
            current,
            [
              current.phase + ' · ' + current.runId,
              current.reason,
              current.usage ? 'Usage: ' + current.usage.knownTokens + ' known tokens' : null,
            ]
              .filter(Boolean)
              .join('\n'),
          )
          if (interrupted) process.exitCode = 130
          else if (current.phase !== 'complete') process.exitCode = 2
        } finally {
          process.off('SIGINT', stop)
          process.off('SIGTERM', stop)
        }
        return
      }
      const loc = ws.location(id),
        reader = await loc.read(true),
        prior = reader && (await withResource(reader, (l) => loc.goalPort(l).lookup(op)))
      const type = action === 'enable' ? 'resume' : action,
        cmd = { type, actor: 'user', commandId: op, expected: prior ? prior.expected : (goal?.ref ?? null) }
      if (type === 'create' || type === 'change') {
        if (v.objective !== undefined) cmd.objective = v.objective
        if (v['budget-tokens'] !== undefined) {
          const value = v['budget-tokens']
          if (value === 'none' && type === 'change') cmd.budgetTokens = null
          else if (value === 'none' && type === 'create') {
          } else if (/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)))
            cmd.budgetTokens = Number(value)
          else invalid()
        }
      }
      if (type === 'complete') cmd.evidence = v.evidence ?? []
      const result = await ws.goal(id, cmd, type === 'create' ? { propose: v.propose === true } : undefined)
      output(result, result.status + ' · ' + result.objective)
    })
  })
}
