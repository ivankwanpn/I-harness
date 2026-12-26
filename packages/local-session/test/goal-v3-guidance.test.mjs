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
const twoStages = '讀取 scope.md，第一輪只回報交接期限。下一輪再整理兩種交接安排，核對時程後交付建議。'
const firstReply = '七天內完成交接。'
const lastReply = '七天內平行交接或分成三天與四天兩階段。'
const stepNote = 'A run_code call is one step in the current turn.'
const createExample = 'await tools.create_goal({objective:'
const system = packet => packet.messages
  ? packet.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
  : [packet.instructions, ...packet.input.filter(m => m.role === 'developer')
    .flatMap(m => m.content.map(c => c.text))].filter(Boolean).join('\n')

function gateway(route, fetch) {
  const protocol = route === 'chat' ? 'openai-compatible' : 'openai-responses'
  // This first-party route places base instructions in a developer input.
  const split = route === 'developer'
  if (split) {
    vi.stubEnv('IH_NEO_PROMPT_CACHE', 'automatic')
    onTestFinished(() => vi.unstubAllEnvs())
  }
  return createLegacyModelClientBuilder(undefined, { fetch })({
    name: 'fixture', displayName: 'Fixture', protocol, apiKey: 'test-only',
    baseUrl: split ? undefined : 'https://mock.invalid',
  }, split ? 'gpt-6.2-astra' : 'fixture')
}

function responsesReply(index, text, name, args) {
  const item = name
    ? { id: 'fc_' + index, type: 'function_call', call_id: 'call-' + index, name,
        arguments: JSON.stringify(args), status: 'completed' }
    : { id: 'msg_' + index, type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }] }
  const events = [
    ...(!name ? [{ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text }] : []),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'resp_' + index, status: 'completed', output: [item] } },
  ]
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } })
}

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
      if (replace && ptc) expect(tools.includes(createExample)).toBe(false)
    })
  })
})

it.each([
  ['all', false], ...GOAL_V3_TOOL_NAMES.flatMap(name => [[name, false], [name, true]]),
])('omits Responses Goal guidance without the built-in %s (replacement %s)', async (hidden, replace) => {
  const { id, location } = await workspace(true)
  await withResource(await location.writer(false), async log => {
    const requests = []
    const removed = hidden === 'all' ? GOAL_V3_TOOL_NAMES : [hidden]
    const substitute = {
      definition: { name: hidden, description: 'Replacement', inputSchema: { type: 'object', properties: {} } },
      effect: hidden === 'get_goal' ? 'read' : 'write', execute: vi.fn(),
    }
    const model = gateway('responses', async (_, init) => {
      requests.push(JSON.parse(init.body))
      return responsesReply(requests.length, '收到。')
    })
    await withResource(await location.execute(log, model, {
      goalV3Coordinator: {
        sessionId: id, birth: log.records()[0].digest, canArm: () => true,
        activation: () => 'disarmed', arm: async () => true, wake: async () => {},
      },
      allowGoalSuggestion: () => true,
      ...(replace && { operatorTools: () => [substitute] }),
      toolFilter: t => t === substitute || !removed.includes(t.definition.name),
    }), async actor => {
      await actor.session.submit('filtered', twoStages, {
        origin: { kind: 'human' }, approval: 'ask-changes', allowLiveTools: true,
      })
      expect((await actor.session.settled('filtered')).status).toBe('completed')
      expect(requests).toHaveLength(1)
      const [packet] = requests
      expect(packet.tools.map(t => t.name)).toEqual(['run_code'])
      const { description } = packet.tools[0]
      for (const name of GOAL_V3_TOOL_NAMES)
        expect(description.includes('"' + name + '"(args:')).toBe(replace || !removed.includes(name))
      expect(description).not.toContain(createExample)
      expect(description).not.toContain(stepNote)
      expect(system(packet)).not.toContain('proactively call')
      expect(system(packet)).not.toContain('first program')
    })
  })
})

// Exercise the production chat and Responses serializers with in-memory SSE.
// Replies are scripted. The test checks what the model sees and can execute.
it.each([
  [false, false, 'chat'], [true, false, 'chat'], [false, true, 'chat'], [true, true, 'chat'],
  [false, false, 'responses'], [true, false, 'responses'], [true, false, 'developer'],
])('offers usable Goal guidance and closes an unlimited goal (PTC %s, same turn %s, %s)', async (ptc, sameTurn, route) => {
  const responses = route !== 'chat'
  const task = responses ? twoStages : objective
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
    const plan = [['create_goal', { objective: task }], ['read_file', { path: 'scope.md' }]]
    if (sameTurn) plan.push(['get_goal', {}], ['update_goal', { action: 'complete' }])
    const model = gateway(route, async (_, init) => {
      const body = JSON.parse(init.body)
      requests.push(body)
      const [tool, args] = plan.shift() ?? []
      if (tool === 'update_goal') {
        const result = JSON.parse(responses
          ? body.input.findLast(m => m.type === 'function_call_output').output
          : body.messages.findLast(m => m.role === 'tool').content)
        const { goal } = ptc ? result.value : result
        Object.assign(args, { goal_id: goal.id, revision: goal.revision })
      }
      const name = tool && ptc ? 'run_code' : tool
      const input = ptc ? { code: 'return await tools.' + tool + '(' + JSON.stringify(args) + ')' } : args
      if (responses) return responsesReply(requests.length, dispatched.length ? lastReply : firstReply, name, input)
      const delta = tool ? { tool_calls: [{
        index: 0, type: 'function', id: 'call-' + requests.length,
        function: { name, arguments: JSON.stringify(input) },
      }] } : { content: lastReply }
      const choices = [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }]
      return new Response('data: ' + JSON.stringify({ choices }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } })
    })
    actor = await location.execute(log, model, {
      goalV3Coordinator: coordinator,
      requestApproval: async (...args) => {
        approvals.push([args[0].name, args[9], args[6].policy])
        return 'allow'
      },
      allowGoalSuggestion: () => true,
    })
    try {
      await actor.session.submit('task', task, {
        origin: { kind: 'human' }, approval: 'ask-changes', allowLiveTools: true,
      })
      expect((await actor.session.settled('task')).status).toBe('completed')
      const first = requests[0]
      const tools = first.tools.map(t => t.function ?? t)
      const methods = tools.map(t => t.name)
      const hint = system(first)
      for (const name of GOAL_V3_TOOL_NAMES) {
        expect(hint).toContain((ptc ? 'tools.' : '') + name)
        if (ptc) expect(tools[0].description).toContain('"' + name + '"(args:')
        else expect(methods).toContain(name)
      }
      if (ptc) expect(methods).toEqual(['run_code'])
      expect(hint).toContain('proactively call')
      expect(hint).toContain('action "complete"')
      expect(hint).not.toContain('256')
      if (responses) {
        const instructions = route === 'developer' ? first.input.find(m => m.role === 'developer').content[0].text
          : first.instructions
        expect(instructions).toContain(ptc ? 'proactively call tools.create_goal' : 'proactively call create_goal')
        if (ptc) {
          expect(instructions).toContain('create the goal in your first program')
          expect(instructions).toContain('End the turn after the first deliverable')
        } else expect(instructions).not.toContain('first program')
        expect(requests[2].input.filter(m => m.type === 'function_call').map(m => m.name))
          .toEqual(ptc ? ['run_code', 'run_code'] : ['create_goal', 'read_file'])
        expect(actor.session.input('task').answer).toBe(firstReply)
        expect(dispatched).toHaveLength(0)
      }
      if (!sameTurn) {
        const created = await store.read()
        expect(created).toMatchObject({ status: 'active', objective: task, maxGoalRounds: null, roundsStarted: 0 })
        plan.push(['get_goal', {}], ['update_goal', { action: 'complete' }])
        hold = false
        await coordinator.wake()
        expect(dispatched).toHaveLength(1)
        expect((await actor.session.settled(dispatched[0])).status).toBe('completed')
        if (responses) {
          expect(actor.session.input(dispatched[0])).toMatchObject({
            answer: lastReply,
            origin: { kind: 'goal', goalId: created.ref.id, revision: created.ref.revision, round: 1 },
          })
          const round = requests[3].input.findLast(m => m.role === 'user').content
          expect(JSON.stringify(round)).toContain('Goal round 1')
          expect(JSON.stringify(round)).toContain(task)
        }
        hold = true
      }
      await coordinator.wake()
      const rounds = sameTurn ? 0 : 1
      expect(await store.read()).toMatchObject({
        status: 'complete', roundsStarted: rounds, roundsClosed: rounds, objective: task, maxGoalRounds: null,
      })
      expect(approvals).toContainEqual(['create_goal', { builtIn: true, automatic: 'create' }, 'ask-changes'])
      expect(approvals).toContainEqual(['update_goal', { builtIn: true, automatic: sameTurn ? 'complete' : undefined },
        sameTurn ? 'ask-changes' : 'ask-all'])
      if (!sameTurn) expect(approvals).toContainEqual(['get_goal', { builtIn: true, automatic: undefined }, 'ask-all'])
      expect(requests).toHaveLength(5 + rounds)
      for (const later of requests.slice(1)) expect(system(later)).not.toContain('proactively call')
      if (responses && ptc) for (const packet of requests) {
        expect(packet.tools.map(t => t.name)).toEqual(['run_code'])
        expect(packet.tools[0].description).toContain(stepNote)
        expect(packet.tools[0].description).toContain(createExample)
        expect(packet.tools[0].description).toContain('When the user asks for separate replies')
        expect(packet.tools[0].description).toContain('Leave the goal active')
      }
    } finally {
      await coordinator.close()
      await actor.close()
    }
  })
}, 20000)
