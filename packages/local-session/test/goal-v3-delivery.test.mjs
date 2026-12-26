import { mkdir, mkdtempDisposable, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'

const sessionId = 'delivery'
const goalId = 'review'
const blocker = 'The supplier has not delivered the sample.'
const tool = (name, args, id) => ({ name, id, argumentsJson: JSON.stringify(args) })
const batch = (...calls) => ({ type: 'tools', calls })
const program = (code, id) => batch(tool('run_code', { code }, id))
const nested = call => 'await tools.' + call.name + '(' + call.argumentsJson + ')'

// Exercise the ordinary local registry, real round ticket, journal and QuickJS.
// Only the model, the UI admission port and the approval responses are scripted.
async function run(route, scenario, policy) {
  const ptc = route === 'PTC', blocked = scenario === 'blocked'
  const round = blocked ? 3 : 1
  const temp = await mkdtempDisposable(join(tmpdir(), 'neo-goal-delivery-'))
  onTestFinished(() => temp.remove())
  const workspace = join(temp.path, 'workspace')
  await mkdir(workspace)
  const open = () => localWorkspace(workspace, { home: join(temp.path, 'home'),
    ...(ptc && { ptc: { mode: 'registry', execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 } }),
  })
  const args = { goal_id: goalId, revision: 1, action: blocked ? 'blocked' : 'complete',
    ...(blocked && { blocked_reason: blocker }) }
  const update = tool('update_goal', args, 'terminal')
  const next = scenario === 'write'
    ? tool('create_workspace_file', { path: 'forbidden.txt', content: 'too late' }, 'write')
    : scenario === 'repeat' ? tool('update_goal', args, 'again') : tool('get_goal', {}, 'readback')
  const same = scenario === 'same' || blocked || (ptc && ['write', 'repeat', 'revoked'].includes(scenario))
  // The first call deliberately isn't inspected. Its receipt must survive a
  // failing second call, and the model must still be able to give its answer.
  const plan = [ptc
    ? program(nested(update) + (same ? '; return ' + nested(next) : ''), 'first')
    : same ? batch(update, next) : batch(update)]
  if (!same && ['later', 'write', 'repeat'].includes(scenario))
    plan.push(ptc ? program('return ' + nested(next), 'next') : batch(next))
  const expectedSteps = plan.length + (scenario === 'revoked' ? 0 : 1)
  const requests = [], dispatches = [], approvals = []
  const delivering = Promise.withResolvers()
  const answer = blocked ? 'Blocked. ' + blocker : 'Review delivered.'
  const model = {
    async generate(request, emit) {
      requests.push(request)
      if (plan.length) return plan.shift()
      if (scenario === 'failure') throw Error('Synthetic failure before final output')
      if (scenario === 'stop') {
        delivering.resolve()
        return new Promise((_, reject) => request.signal.addEventListener('abort',
          () => reject(request.signal.reason), { once: true }))
      }
      emit(answer)
      return { type: 'end' }
    },
  }
  const execute = async reopen => withResource(await open(), async ws => {
    const loc = ws.location(sessionId, { workspaceEdits: true })
    return withResource(await loc.writer(reopen), async log => {
      const birth = log.records()[0].digest
      const store = await ws.goalV3(sessionId, birth)
      if (!reopen) {
        const { goal } = await store.apply({
          type: 'create', commandId: goalId, expected: null, actor: 'user', objective: 'Review the sample.',
        })
        // Keep the real blocked threshold. Seed only the two earlier closed rounds.
        for (let i = 1; i < round; i++) for (const type of ['admit-round', 'close-round'])
          await store.apply({ type, commandId: type + i, actor: 'host', expected: goal.ref })
      }
      let actor, ticket
      const host = {
        captureAnchor: () => null, captureControlAnchor: () => ({ anchor: {} }),
        pendingHuman: () => false, idle: () => true,
        turn: id => actor.session.input(id) ?? { status: 'absent' },
        cancel: id => actor.session.cancel(id),
        async submit(dispatch) {
          dispatches.push(dispatch.inputId)
          if (dispatches.length > 1) throw Error('Unexpected extra round')
          ticket = dispatch
          await actor.submit(dispatch.inputId, dispatch.text, undefined, true, undefined, undefined, policy)
        },
      }
      const coordinator = await ws.goalV3Coordinator(sessionId, birth, { host })
      actor = await loc.execute(log, model, {
        goalV3Coordinator: coordinator,
        async authorizeEffect(id, kind) {
          // An actual loss of host authority must still stop both a nested
          // readback and a final model request after the terminal commit.
          if (scenario === 'revoked' && (await store.read())?.status === 'complete') return false
          return id === ticket?.inputId && ticket.authorize(kind)
        },
        operatorTools: () => ws.workspaceChatTools(),
        requestApproval: async call => { approvals.push(call.name); return 'allow' },
      })
      try {
        if (!reopen) expect(await coordinator.armFromControl({
          sessionId, goalId, revision: 1, commandId: goalId, action: 'create',
        })).toBe(true)
        await coordinator.wake()
        const [id] = dispatches
        const settled = actor.session.settled(id)
        if (!reopen && scenario === 'stop') {
          await Promise.race([delivering.promise, settled])
          expect(actor.session.input(id).status).toBe('started')
          await coordinator.stop(id)
          await actor.session.cancel(id)
        }
        const turn = await settled
        await coordinator.wake()
        const facts = actor.session.eventsAfter(turn.start).map(row => row.fact)
        return { turn, facts, goal: await store.read(), inspection: await coordinator.inspect() }
      } finally {
        await coordinator.close()
        await actor.close()
      }
    })
  })
  const result = await execute(false)
  if (scenario === 'failure') {
    const replay = await execute(true)
    expect(replay.turn).toEqual(result.turn)
    expect(replay.goal).toEqual(result.goal)
    expect(replay.inspection.activation).toBe('disarmed')
  }
  expect(await readdir(workspace)).toEqual([])
  return { ...result, requests, dispatches, approvals, round, answer, expectedSteps }
}

it.each([
  ['A', 'native', 'answer'], ['A', 'PTC', 'answer'],
  ['B', 'native', 'same'], ['B', 'PTC', 'same'],
  ['C', 'native', 'later'], ['C', 'PTC', 'later'],
  ['D', 'native', 'write'], ['D', 'PTC', 'write'],
  ['E', 'native', 'repeat'], ['E', 'PTC', 'repeat'],
  ['F', 'PTC', 'stop'], ['G', 'PTC', 'failure'], ['H', 'PTC', 'blocked'],
  ['B ask-all', 'native', 'same'], ['B ask-all', 'PTC', 'same'], ['C ask-all', 'PTC', 'later'],
  ['F', 'native', 'revoked'], ['F', 'PTC', 'revoked'],
])('R13-%s %s terminal reporting (%s)', async (label, route, scenario) => {
  const policy = label.endsWith('ask-all') ? 'ask-all' : 'ask-changes'
  const { goal, turn, facts, inspection, requests, dispatches, approvals, answer, round, expectedSteps } =
    await run(route, scenario, policy)
  const phase = scenario === 'blocked' ? 'blocked' : 'complete'
  const outcome = ['stop', 'revoked'].includes(scenario) ? 'stopped' : scenario === 'failure' ? 'failed' : 'completed'
  expect(goal).toMatchObject({
    status: phase, ref: { id: goalId, revision: 2 }, roundsStarted: round, roundsClosed: round, openRound: null,
  })
  expect(dispatches).toEqual([turn.inputId])
  expect(inspection.activation).toBe('disarmed')
  expect(turn.status).toBe(outcome)
  expect(inspection.rounds.at(-1)).toMatchObject({ inputId: turn.inputId, status: outcome })
  expect(requests).toHaveLength(expectedSteps)
  const readTool = requests[0].tools.find(tool => tool.name === (route === 'PTC' ? 'run_code' : 'get_goal'))
  expect(readTool.description).toContain('goal.phase')
  expect(readTool.description).toContain('goal_id: goal.id and revision: goal.revision')
  expect(facts.filter(f => f.type === 'turn/end').map(f => f.answer)).toEqual(outcome === 'completed' ? [answer] : [])
  expect(turn.answer).toBe(outcome === 'completed' ? answer : undefined)
  const results = facts.filter(f => f.type === 'tool/result')
  const first = JSON.parse(results[0].content)
  const receipt = route === 'PTC' ? first.calls[0].outcome.value : first
  expect(receipt).toMatchObject({ goal: { id: goalId, revision: 2, phase }, activation: 'disarmed' })
  if (scenario !== 'revoked') {
    // Check the actual next request, not just the raw receipt in the journal.
    for (const request of requests.slice(1))
      expect(request.instructions).toContain('The current goal is already ' + phase)
    const seen = JSON.parse(requests[1].messages.find(m => m.role === 'tool' && m.callId === results[0].callId).content)
    if (route === 'PTC') {
      expect(seen.calls[0]).toMatchObject({ tool: 'update_goal', status: 'success' })
      expect(seen.calls[0].goal).toEqual({
        id: goalId, revision: 2, phase, roundsStarted: round,
        ...(phase === 'blocked' && { blockedReason: { code: 'model-reported', message: blocker } }),
      })
    } else expect(seen).toMatchObject(receipt)
  }
  if (scenario === 'same' || scenario === 'blocked') {
    const returned = route === 'PTC' ? first.value : JSON.parse(results[1].content)
    expect(returned).toEqual(receipt)
    const visible = JSON.parse(requests.at(-1).messages.at(-1).content)
    expect(route === 'PTC' ? visible.value : visible).toMatchObject(receipt)
    if (route === 'native' && policy === 'ask-all') {
      expect(results[1].errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
      expect(facts.filter(f => f.type === 'tool/approval').map(f => f.callId)).toEqual(['terminal'])
    }
    if (phase === 'blocked') expect(returned.goal.blockedReason.message).toBe(blocker)
  }
  if (scenario === 'write') {
    const initial = requests[0].tools
    if (route === 'PTC') {
      expect(initial.find(t => t.name === 'run_code').description).toContain('"create_workspace_file"(args:')
      expect(first.calls[1]).toMatchObject({ tool: 'create_workspace_file', notStarted: true })
    } else {
      expect(initial.map(t => t.name)).toContain('create_workspace_file')
      expect(results[1].errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
    }
  }
  if (scenario === 'later') {
    expect(requests.at(-1).tools).toEqual([])
    const follow = requests.at(-1).messages.at(-1)
    expect(follow).toMatchObject({ role: 'tool', callId: route === 'PTC' ? 'next' : 'readback' })
    if (!follow.isError) {
      const view = JSON.parse(follow.content)
      expect(route === 'PTC' ? view.value : view).toMatchObject(receipt)
    }
  }
  expect(approvals).toEqual(route === 'PTC' && policy === 'ask-all' ? ['run_code', 'update_goal'] : ['update_goal'])
}, 30000)
