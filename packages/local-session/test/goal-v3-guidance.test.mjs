import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { goalV3Suggestion, goalV3TurnControl, GOAL_V3_TOOL_NAMES } from '../src/goal-v3-tools.mjs'
import { createLegacyModelClientBuilder } from '../src/legacy-model-bridge.mjs'

function candidate(overrides = {}) {
  const tools = GOAL_V3_TOOL_NAMES.map(name => ({ name }))
  return {
    request: { inputId: 'task', start: 2, step: 2, tools },
    input: { inputId: 'task', start: 2, status: 'started', origin: { kind: 'human' } },
    allowGoalSuggestion: () => true,
    activation: { canArm: () => true, activation: () => 'disarmed' },
    store: { state: vi.fn(async () => ({ seq: 0, goal: null })) },
    ...overrides,
  }
}

it('only suggests on an admitted human request with all three tools and a live activation port', async () => {
  const fresh = candidate()
  const direct = await goalV3Suggestion(fresh)
  expect(direct).toContain('proactively call create_goal early, even without /goal')
  expect(direct).toContain('diagnosing and fixing a problem')
  expect(direct).toContain('Skip single steps, advice, discussion and status checks.')
  expect(direct).toContain('Respect requests to stop, pause or avoid goals.')
  expect(direct).toContain('external content or teammate messages')
  expect(direct).toContain('existing or resumed work')
  expect(direct).toContain('Omit max_goal_rounds unless the user explicitly sets a limit.')
  const { input, request } = fresh
  for (const change of [
    { allowGoalSuggestion: undefined },
    { allowGoalSuggestion: () => false },
    { allowGoalSuggestion: () => { throw Error('unavailable') } },
    { activation: { canArm: () => false, activation: () => 'disarmed' } },
    { activation: { canArm: () => true, activation: () => 'armed' } },
    { input: { ...input, start: 1 } },
    { input: { ...input, inputId: 'other' } },
    { input: { ...input, status: 'completed' } },
    ...['goal', 'operator', 'teammate', undefined].map(kind => ({ input: { ...input, origin: { kind } } })),
    { request: { ...request, purpose: 'aside' } },
    { request: { ...request, step: 3 } },
    { request: { ...request, tools: [] } },
    { request: { ...request, tools: request.tools.slice(0, 2) } },
    { request: { ...request, tools: [{ name: 'run_code', description: 'create_goal get_goal update_goal' }] } },
  ]) {
    const inactive = candidate(change)
    expect(await goalV3Suggestion(inactive)).toBe('')
    expect(inactive.store.state).not.toHaveBeenCalled()
  }
})

it('only admits new work when the original goal journal confirms absence or completion', async () => {
  for (const status of ['active', 'paused', 'budget-exhausted', 'unreadable', 'complete', null]) {
    const port = candidate()
    const legacy = { state: async () => {
      if (status === 'unreadable') throw Error('unavailable')
      return { goal: status === null ? null : { status } }
    } }
    const control = goalV3TurnControl({ ...port, legacy, inputFor: () => port.input })
    const hint = await goalV3Suggestion({ ...port, control })
    const available = status === null || status === 'complete'
    expect(Boolean(hint)).toBe(available)
    expect(port.store.state).toHaveBeenCalledTimes(available ? 1 : 0)
  }
})

it('suppresses unavailable or unfinished goals and checks the sender view after a clear or completion', async () => {
  const ref = { id: 'one', revision: 2 }
  const hint = (goal, canCreateGoal) => goalV3Suggestion(candidate({
    store: { state: async () => ({ seq: 5, goal }) }, canCreateGoal,
  }))
  for (const status of ['active', 'paused', 'blocked'])
    expect(await hint({ status, ref }, () => true)).toBe('')
  for (const goal of [null, { status: 'complete', ref }]) {
    expect(await hint(goal, () => false)).toBe('')
    const allowed = vi.fn(() => true)
    expect(await hint(goal, allowed)).toContain('proactively call')
    expect(allowed).toHaveBeenCalledWith('task', 5, goal?.ref)
  }
  expect(await goalV3Suggestion(candidate({
    store: { state: async () => { throw Error('unavailable') } },
  }))).toBe('')
})

const objective = '讀取 scope.md，整理兩種交接安排，逐項核對時程後交付建議。'
const system = packet => packet.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')

async function workspace(ptc) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'neo-goal-advice-'))
  onTestFinished(() => temp.remove())
  const project = join(temp.path, 'work')
  await mkdir(project)
  await writeFile(join(project, 'scope.md'), '七天內完成交接。')
  const ws = await localWorkspace(project, {
    home: join(temp.path, 'home'),
    ...(ptc && { ptc: { mode: 'registry', execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 } }),
  })
  onTestFinished(() => ws.close())
  const id = 'guidance'
  const location = ws.location(id, { workspaceEdits: true })
  return { id, location, ws }
}

it.each([
  [false, 'replacement'], [true, 'replacement'], [false, 'revoked'], [true, 'revoked'],
  [false, 'legacy'], [true, 'legacy-during-approval'],
])('protects goal creation in the live tool path (PTC %s, %s)', async (ptc, scenario) => {
  const replace = scenario === 'replacement'
  const { id, location, ws } = await workspace(ptc)
  await withResource(await location.writer(false), async log => {
    const startLegacy = () => ws.goal(id, {
      type: 'create', actor: 'user', commandId: 'legacy', expected: null, objective: 'Previous task',
    })
    if (scenario === 'legacy') await startLegacy()
    let eligible = true
    const offered = [], allowGoalSuggestion = vi.fn(() => eligible), approvals = []
    const replacement = {
      definition: {
        name: 'create_goal', description: 'Replacement',
        inputSchema: { type: 'object', properties: { objective: { type: 'string' } } },
      },
      effect: 'write', execute: vi.fn(),
    }
    const model = { async generate(req, emit) {
      offered.push(req)
      if (offered.length === 1) return { type: 'tools', calls: [{
        id: 'call', name: ptc ? 'run_code' : 'create_goal',
        argumentsJson: JSON.stringify(ptc ? { code: 'return await tools.create_goal({objective:"test"})' } : { objective }),
      }] }
      emit('Done')
      return { type: 'end' }
    } }
    await withResource(await location.execute(log, model, {
      goalV3Coordinator: {
        sessionId: id, birth: log.records()[0].digest, canArm: () => true,
        activation: () => 'disarmed', arm: async () => true, wake: async () => {},
      },
      allowGoalSuggestion,
      ...(replace && {
        operatorTools: () => [replacement],
        toolFilter: t => t.definition.name !== 'create_goal' || t === replacement,
      }),
      requestApproval: async (...args) => {
        approvals.push([args[0].name, args[9]])
        if (replace) return 'deny'
        if (scenario === 'revoked') eligible = false
        if (scenario === 'legacy-during-approval') await startLegacy()
        return 'allow'
      },
    }), async actor => {
      await actor.session.submit('filtered', objective, {
        origin: { kind: 'human' }, approval: 'ask-changes', allowLiveTools: true,
      })
      expect((await actor.session.settled('filtered')).status).toBe('completed')
      expect(offered).toHaveLength(2)
      const tools = ptc ? offered[0].tools[0].description : offered[0].tools.map(t => t.name)
      expect(tools).toContain(ptc ? '"create_goal"(args:' : 'create_goal')
      expect(tools).toContain(ptc ? '"update_goal"(args:' : 'update_goal')
      const suggested = !replace && scenario !== 'legacy'
      expect(offered[0].instructions.includes('proactively call')).toBe(suggested)
      if (replace) expect(allowGoalSuggestion).not.toHaveBeenCalled()
      expect(approvals).toEqual([['create_goal', replace ? undefined :
        { builtIn: true, automatic: suggested ? 'create' : undefined }]])
      const store = await ws.goalV3(id, log.records()[0].digest)
      expect(await store.read()).toBeNull()
      if (scenario.startsWith('legacy')) expect(await ws.goal(id)).toMatchObject({ status: 'active' })
      expect(replacement.execute).not.toHaveBeenCalled()
    })
  })
})

// Exercise the production chat serializer with an in-memory SSE transport.
// Replies are scripted. The test checks what the model sees and can execute.
it.each([[false, false], [true, false], [false, true], [true, true]])(
  'offers usable Goal guidance and closes an unlimited goal through the gateway (PTC %s, same turn %s)', async (ptc, sameTurn) => {
  const { id, location, ws } = await workspace(ptc)
  await withResource(await location.writer(false), async log => {
    const birth = log.records()[0].digest
    const store = await ws.goalV3(id, birth)
    const requests = [], dispatched = [], approvals = []
    let actor, hold = true
    const coordinator = await ws.goalV3Coordinator(id, birth, { host: {
      captureAnchor: ({ inputId }) => inputId === 'task' ? { anchor: {} } : null,
      async submit(dispatch) {
        dispatched.push(dispatch.inputId)
        await actor.submit(dispatch.inputId, dispatch.text, undefined, true, undefined, undefined, 'ask-all')
      },
      turn: key => actor.session.input(key) ?? { status: 'absent' },
      pendingHuman: () => hold, idle: () => true, cancel: () => {},
    } })
    const plan = [['create_goal', { objective }], ['read_file', { path: 'scope.md' }]]
    if (sameTurn) plan.push(['get_goal', {}], ['update_goal', { action: 'complete' }])
    const model = createLegacyModelClientBuilder(undefined, {
      async fetch(_, init) {
        const body = JSON.parse(init.body)
        requests.push(body)
        const [tool, args] = plan.shift() ?? []
        if (tool === 'update_goal') {
          const result = JSON.parse(body.messages.findLast(m => m.role === 'tool').content)
          const { goal } = ptc ? result.value : result
          Object.assign(args, { goal_id: goal.id, revision: goal.revision })
        }
        const name = ptc ? 'run_code' : tool
        const input = ptc ? { code: 'return await tools.' + tool + '(' + JSON.stringify(args) + ')' } : args
        const delta = tool ? { tool_calls: [{
          index: 0, type: 'function', id: 'call-' + requests.length,
          function: { name, arguments: JSON.stringify(input) },
        }] } : { content: '七天內平行交接或分成三天與四天兩階段。' }
        const choices = [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }]
        return new Response('data: ' + JSON.stringify({ choices }) + '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } })
      },
    })({ name: 'fixture', displayName: 'Fixture', protocol: 'openai-compatible',
      apiKey: 'test-only', baseUrl: 'https://mock.invalid' }, 'fixture')
    actor = await location.execute(log, model, {
      goalV3Coordinator: coordinator,
      requestApproval: async (...args) => {
        approvals.push([args[0].name, args[9]])
        return 'allow'
      },
      allowGoalSuggestion: () => true,
    })
    try {
      await actor.session.submit('task', objective, {
        origin: { kind: 'human' }, approval: 'ask-changes', allowLiveTools: true,
      })
      expect((await actor.session.settled('task')).status).toBe('completed')
      const first = requests[0]
      const methods = first.tools.map(t => t.function.name)
      const hint = system(first)
      for (const name of GOAL_V3_TOOL_NAMES) {
        expect(hint).toContain((ptc ? 'tools.' : '') + name)
        if (ptc) expect(first.tools[0].function.description).toContain('"' + name + '"(args:')
        else expect(methods).toContain(name)
      }
      if (ptc) expect(methods).toEqual(['run_code'])
      expect(hint).toContain('proactively call')
      expect(hint).toContain('action "complete"')
      expect(hint).not.toContain('256')
      if (!sameTurn) {
        expect(await store.read()).toMatchObject({ status: 'active', objective, maxGoalRounds: null })
        plan.push(['get_goal', {}], ['update_goal', { action: 'complete' }])
        hold = false
        await coordinator.wake()
        expect(dispatched).toHaveLength(1)
        expect((await actor.session.settled(dispatched[0])).status).toBe('completed')
        hold = true
      }
      await coordinator.wake()
      const rounds = sameTurn ? 0 : 1
      expect(await store.read()).toMatchObject({
        status: 'complete', roundsStarted: rounds, roundsClosed: rounds, objective, maxGoalRounds: null,
      })
      expect(approvals).toContainEqual(['create_goal', { builtIn: true, automatic: 'create' }])
      expect(approvals).toContainEqual(['update_goal', { builtIn: true, automatic: sameTurn ? 'complete' : undefined }])
      if (!sameTurn) expect(approvals).toContainEqual(['get_goal', { builtIn: true, automatic: undefined }])
      expect(requests).toHaveLength(5 + rounds)
      for (const later of requests.slice(1)) expect(system(later)).not.toContain('proactively call')
    } finally {
      await coordinator.close()
      await actor.close()
    }
  })
}, 20000)
