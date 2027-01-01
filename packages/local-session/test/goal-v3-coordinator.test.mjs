import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { toolContextJournalHeader } from '@ih-neo/commit-log-journal'
import { goalRoundInputId } from '@ih-neo/session-goal'
import {
  GOAL_V3_RUN_JOURNAL_KIND as PUBLIC_RUN_JOURNAL_KIND,
  createGoalV3Coordinator as publicCreateGoalV3Coordinator,
  goalV3RoundInputId as publicGoalV3RoundInputId,
  goalV3RunJournal as publicGoalV3RunJournal,
  localWorkspace,
  withResource,
} from '@ih-neo/local-session'
import { goalV3Tools, goalV3TurnControl } from '../src/goal-v3-tools.mjs'
import { goalV3Meter } from '../src/goal-v3-usage.mjs'
import { sessionGoalV3 } from '../src/session-goal-v3.mjs'
import { isGoalInput } from '../src/goal-run-store.mjs'
import {
  GOAL_V3_COORDINATOR_CODES,
  GOAL_V3_ROUND_INPUT_PREFIX,
  GOAL_V3_RUN_JOURNAL_KIND,
  createGoalV3Coordinator,
  goalV3RoundInputId,
  goalV3RoundPrompt,
  goalV3RunJournal,
  isGoalV3RoundInput,
} from '../src/goal-v3-coordinator.mjs'

const SESSION = 'goal-v3-coordinator-session'
const BIRTH = 'c'.repeat(64)
const DEFAULT_ANCHOR = Object.freeze({
  selection: { profile: null, model: 'fixture-model' },
  mode: 'workspace',
  approval: 'scoped',
  fingerprint: 'a'.repeat(64),
})

function createWorld() {
  return {
    origins: new Map(),
    anchors: new Map(),
    turns: new Map(),
    dispatches: [],
    cancels: [],
    notices: [],
    anchorCalls: [],
    pendingHuman: false,
    idle: true,
    currentHuman: null,
    submitHook: null,
    cancelUsage: 0,
    cancelError: null,
    idleSequence: null,
    coordinator: null,
  }
}

function createHost(world) {
  return {
    async captureAnchor(request) {
      world.anchorCalls.push(request)
      const origin = world.origins.get(request.inputId)
      if (!origin || origin.kind !== 'human') return null
      const anchor = world.anchors.get(request.inputId)
      if (!anchor) return null
      return { anchor: structuredClone(anchor) }
    },
    async pendingRetry() { return world.retry },
    async submit(dispatch) {
      world.lastDispatchTime = Date.now()
      world.dispatches.push({
        inputId: dispatch.inputId,
        sessionId: dispatch.sessionId,
        goalId: dispatch.goalId,
        revision: dispatch.revision,
        round: dispatch.round,
        text: dispatch.text,
        origin: { ...dispatch.origin },
        anchor: structuredClone(dispatch.anchor),
      })
      world.turns.set(dispatch.inputId, {
        status: 'started',
        origin: { ...dispatch.origin },
        text: dispatch.text,
        usage: null,
      })
      world.origins.set(dispatch.inputId, { ...dispatch.origin })
      if (world.submitHook) await world.submitHook(dispatch, world)
      return { inputId: dispatch.inputId }
    },
    async cancel(inputId) {
      world.cancels.push(inputId)
      await world.cancelHook?.(inputId)
      if (world.cancelError) throw world.cancelError
      const turn = world.turns.get(inputId)
      if (turn && (turn.status === 'started' || turn.status === 'queued'))
        world.turns.set(inputId, {
          ...turn,
          status: 'cancelled',
          usage: turn.usage ?? { knownTokens: world.cancelUsage },
        })
    },
    steerObjective: (...args) => world.steerObjective?.(...args),
    async turn(inputId, originRequest) {
      world.onTurn?.(inputId, originRequest)
      const turn = world.turns.get(inputId)
      if (!turn) return { status: 'absent' }
      return { ...turn, ...(turn.usage ? { usage: { ...turn.usage } } : {}) }
    },
    async pendingHuman() {
      return world.pendingHuman
    },
    async idle() {
      if (Array.isArray(world.idleSequence) && world.idleSequence.length)
        return world.idleSequence.shift()
      return world.idle
    },
    notice(event) {
      world.notices.push(event)
    },
  }
}

async function setup(readUsage) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-goal-v3-coordinator-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const goalsRoot = path.join(directory, 'goals-v3')
  const runsRoot = path.join(directory, 'goal-v3-runs')
  const assertWorkspace = async () => {}
  const store = sessionGoalV3(neoCommitLog, goalsRoot, SESSION, BIRTH, assertWorkspace, { readUsage })
  const ledger = goalV3RunJournal(neoCommitLog, runsRoot, SESSION, BIRTH, assertWorkspace)
  const world = createWorld()
  let tick = 1000
  const now = () => {
    tick += 5
    return tick
  }
  const port = {
    activation: () => world.coordinator.activation(),
    canArm: () => world.coordinator.canArm(),
    arm: (request) => world.coordinator.arm(request),
    change: (request, commit) => world.coordinator.change(request, commit),
  }
  const tools = goalV3Tools({
    sessionId: SESSION,
    store,
    originFor: (inputId) => world.coordinator.effectiveOrigin(inputId, world.origins.get(inputId)),
    activation: port,
  })
  const byName = Object.fromEntries(tools.map((tool) => [tool.definition.name, tool]))
  const ctx = (inputId, callId = 'call-1') => ({
    sessionId: SESSION,
    inputId,
    start: 1,
    request: 2,
    callId,
    signal: new AbortController().signal,
  })
  async function run(name, args, inputId, callId = 'call-1') {
    const result = await byName[name].execute(args, ctx(inputId, callId))
    let value
    try {
      value = JSON.parse(result.content)
    } catch {
      value = undefined
    }
    return { result, value }
  }
  function spawn(ledgerImpl = ledger) {
    const coordinator = createGoalV3Coordinator({
      sessionId: SESSION,
      birth: BIRTH,
      store,
      ledger: ledgerImpl,
      host: createHost(world),
      now,
    })
    world.coordinator = coordinator
    onTestFinished(() => coordinator.close())
    return coordinator
  }
  spawn()
  async function restart() {
    await world.coordinator.close()
    // A fresh journal wrapper and coordinator simulate a new host process.
    return spawn(goalV3RunJournal(neoCommitLog, runsRoot, SESSION, BIRTH, assertWorkspace))
  }
  async function wake() {
    await world.coordinator.wake()
    await world.coordinator.wake()
  }
  function beginHuman(inputId, { anchor = DEFAULT_ANCHOR, verified = true } = {}) {
    world.origins.set(inputId, { kind: 'human' })
    if (verified && anchor) world.anchors.set(inputId, structuredClone(anchor))
    world.turns.set(inputId, { status: 'started', origin: { kind: 'human' }, usage: null })
    world.currentHuman = inputId
    world.pendingHuman = true
    world.idle = false
    return inputId
  }
  function finishHuman(inputId, { status = 'completed' } = {}) {
    const turn = world.turns.get(inputId) ?? {}
    world.turns.set(inputId, { ...turn, status, usage: { knownTokens: 3 } })
    if (world.currentHuman === inputId) {
      world.currentHuman = null
      world.pendingHuman = false
      world.idle = true
    }
  }
  async function createViaTools(inputId, args = {}, callId = 'create-1') {
    beginHuman(inputId)
    const created = await run(
      'create_goal',
      { objective: 'Ship the verified feature', max_goal_rounds: 4, ...args },
      inputId,
      callId,
    )
    expect(created.result.errorCode).toBeUndefined()
    return created
  }
  async function finishGoalTurn(inputId, { status = 'completed', usage = { knownTokens: 10 } } = {}) {
    const turn = world.turns.get(inputId)
    expect(turn).toBeTruthy()
    world.turns.set(inputId, { ...turn, status, usage: usage === null ? null : { ...usage } })
    await wake()
  }
  return {
    directory,
    goalsRoot,
    runsRoot,
    store,
    ledger,
    world,
    now,
    port,
    tools,
    byName,
    run,
    spawn,
    restart,
    wake,
    beginHuman,
    finishHuman,
    createViaTools,
    finishGoalTurn,
  }
}

async function running(readUsage, limits) {
  const f = await setup(readUsage)
  let ticket
  f.world.submitHook = value => { ticket = value }
  if (limits) {
    f.beginHuman('lead')
    await f.store.apply({ type: 'create', actor: 'user', commandId: 'A', expected: null, objective: 'Initial work', ...limits })
    expect(await f.world.coordinator.arm({
      action: 'create', sessionId: SESSION, goalId: 'A', revision: 1, commandId: 'A',
      inputId: 'lead', origin: { kind: 'human' }, start: 1, request: 2, callId: 'create',
    })).toBe(true)
  } else await f.createViaTools('lead')
  f.finishHuman('lead')
  await f.wake()
  f.world.submitHook = null
  return { ...f, ticket, coordinator: f.world.coordinator }
}

// Real mounted control and update tool, with only the admitted automatic
// input in the host snapshot. No human steering or new foreground grant.
function automaticUpdates({ store, coordinator: activation, ticket, world }) {
  const { inputId, origin, goalId } = ticket
  const control = goalV3TurnControl({ store, activation,
    inputFor: id => id === inputId && { inputId, start: 1, origin, status: world.turns.get(id).status },
  })
  const update = goalV3Tools({ sessionId: SESSION, store, activation, control,
    originFor: id => activation.effectiveOrigin(id, origin),
  }).find(t => t.definition.name === 'update_goal')
  return async (action, revision = 1) => {
    const args = { action, goal_id: goalId, revision,
      ...(['edit', 'replace'].includes(action) && { objective: 'New work' }) }
    const ctx = { sessionId: SESSION, inputId, liveAdmission: true, start: 1, request: revision + 1,
      callId: action, signal: new AbortController().signal }
    if (action !== 'complete')
      expect(await control.automatic({ name: 'update_goal', argumentsJson: JSON.stringify(args) }, ctx)).toBe(action)
    return update.execute(args, ctx)
  }
}

function change(f, type, expected, inputId, commandId = type, request = 11) {
  const command = {
    type, expected, commandId, actor: inputId ? 'model' : 'user',
    ...(type !== 'clear' && { objective: `New objective for ${commandId}` }),
  }
  return f.world.coordinator.change({
    action: type, commandId, expected,
    ...(inputId && { inputId, start: 1, request, callId: commandId, origin: f.world.origins.get(inputId) }),
  }, () => f.store.command(commandId, () => command))
}

describe('changes to a live Goal', () => {
  it('notifies only committed human-turn tool edits and clears after a block has already disarmed the run', async () => {
    const f = await setup()
    const { world, store } = f
    const created = await f.createViaTools('lead')
    const goal_id = created.value.goal.id
    const blocked = await f.run('update_goal', {
      action: 'blocked', goal_id, revision: 1, blocked_reason: 'Waiting for the invoice',
    }, 'lead', 'block')
    expect(blocked.result.errorCode).toBeUndefined()
    f.finishHuman('lead')
    await f.wake()
    expect(await world.coordinator.inspect()).toMatchObject({ state: 'blocked', activation: 'disarmed' })
    const { seq } = await store.state()
    const start = world.notices.length
    const inputId = f.beginHuman('foreground')
    const update = (args, id) => f.run('update_goal', { goal_id, ...args }, inputId, id)
    expect((await f.run('get_goal', {}, inputId)).value.goal.phase).toBe('blocked')
    expect((await update({ action: 'edit', revision: 2 }, 'empty')).result.errorCode).toBe('GOAL_TOOL_INVALID_UPDATE')
    expect((await update({ action: 'clear', revision: 1 }, 'stale')).result.errorCode).toBe('GOAL_TOOL_STALE_REVISION')
    await world.coordinator.change({ inputId, action: 'clear' }, () => store.command('skip', () => undefined))
    expect(world.notices.slice(start)).toEqual([])

    // A limit edit has actor:user in the journal, but is still a model tool.
    const edit = { action: 'edit', revision: 2, objective: 'Check the revised invoice', max_goal_rounds: 5 }
    for (let i = 0; i < 2; i++) {
      const edited = await update(edit, 'edit')
      expect(edited.result.errorCode).toBeUndefined()
      expect(edited.value.goal).toMatchObject({ revision: 3, phase: 'blocked', objective: edit.objective })
    }
    expect((await update({ ...edit, objective: 'Conflict' }, 'edit')).result.errorCode).toBe('GOAL_TOOL_COMMAND_CONFLICT')
    await f.wake()
    const notice = { type: 'goal-v3/tool-applied', sessionId: SESSION }
    expect(world.notices.slice(start)).toEqual([{ ...notice, action: 'edit', seq: seq + 1 }])
    for (let i = 0; i < 2; i++) {
      const cleared = await update({ action: 'clear', revision: 3 }, 'clear')
      expect(cleared.result.errorCode).toBeUndefined()
      expect(cleared.value).toEqual({ goal: null })
    }
    f.finishHuman(inputId)
    await f.wake()
    expect(await store.state()).toMatchObject({ goal: null, seq: seq + 2 })
    expect(world.notices.slice(start)).toEqual([
      { ...notice, action: 'edit', seq: seq + 1 }, { ...notice, action: 'clear', seq: seq + 2 },
    ])
    expect(world.coordinator.activation()).toBe('disarmed')
    expect(world.dispatches).toEqual([])
  })

  it.each([
    ['pause', false], ['blocked', false], ['complete', false], ['resume', false], ['replace', false],
    ['resume', true], ['replace', true],
  ])('refreshes on create and %s even without an activation ledger (verified=%s)', async (action, verified) => {
    const f = await setup()
    const { world, store } = f
    const inputId = f.beginHuman('operator', { verified })
    const [, create, update] = goalV3Tools({ sessionId: SESSION, store, activation: world.coordinator,
      originFor: id => world.origins.get(id) })
    const ctx = { inputId, sessionId: SESSION, start: 1, request: 2, callId: 'create', signal: new AbortController().signal }
    const notice = verified ? 'goal-v3/armed' : 'goal-v3/tool-applied'
    const createArgs = { objective: 'Review the invoice' }
    const saved = await create.execute(createArgs, ctx)
    expect(saved.errorCode).toBe(verified ? undefined : 'GOAL_TOOL_ACTIVATION_FAILED')
    const goal_id = JSON.parse(saved.content).goal.id
    expect(world.notices).toMatchObject([{ type: notice, action: 'create' }])
    const replay = await create.execute(createArgs, ctx)
    expect(JSON.parse(replay.content).goal).toMatchObject({ id: goal_id, revision: 1 })
    // Drain create's queued wake at revision 1: resume commits outside the coordinator lock before rearming.
    await f.wake()
    expect(world.notices).toMatchObject([{ type: notice, action: 'create' }])

    const args = { goal_id, revision: 1, action,
      ...(action === 'blocked' && { blocked_reason: 'Missing invoice' }),
      ...(action === 'replace' && { objective: 'Review the summary instead' }) }
    for (let i = 0; i < 2; i++) {
      const response = await update.execute(args, { ...ctx, request: 3, callId: action })
      expect(response.errorCode).toBe(!verified && action === 'resume' ? 'GOAL_TOOL_ACTIVATION_FAILED' : undefined)
      await f.wake()
      expect(world.notices).toMatchObject([{ type: notice, action: 'create' }, { type: notice, action }])
    }
    expect((await store.state()).seq).toBe(2)
    expect(world.dispatches).toEqual([])
  })

  it.each(['edit', 'clear', 'replace'])('reports the automatic %s before the old round closes', async action => {
    const f = await running()
    const { world } = f
    expect((await automaticUpdates(f)(action)).errorCode).toBeUndefined()
    expect(world.notices.filter(e => e.type === 'goal-v3/tool-applied')).toEqual([
      { type: 'goal-v3/tool-applied', sessionId: SESSION, action, seq: (await f.store.state()).seq },
    ])
    expect(world.dispatches).toHaveLength(1)
    expect(world.cancels).toEqual([])
  })

  it.each(['panel', 'model'])('continues a %s edit on the admitted ticket and accounts it once', async source => {
    const f = await running()
    const { coordinator, ticket, world } = f
    const { inputId, origin } = ticket
    const ref = (await f.store.state()).goal.ref
    world.steerObjective = vi.fn(() => 'panel-direction')
    world.onTurn = vi.fn()
    const apply = () => change(f, 'edit', ref, source === 'panel' ? undefined : inputId)
    const first = await apply()
    expect(first.status).toBe('applied')
    expect((await apply()).status).toBe('duplicate')
    await f.wake()
    if (source === 'panel') {
      expect(world.steerObjective).toHaveBeenCalledExactlyOnceWith(inputId, first.goal, 'edit')
    } else expect(world.steerObjective).not.toHaveBeenCalled()
    expect(world.onTurn).toHaveBeenCalledWith(inputId, source === 'panel' ? 'panel-direction' : 11)
    expect(coordinator.effectiveOrigin(inputId, origin)).toEqual({ ...origin, revision: 2 })
    expect(coordinator.effectiveOrigin('another', origin)).toBe(origin)
    expect(coordinator.effectiveOrigin(inputId, { ...origin, round: 2 }).revision).toBe(1)
    expect(await ticket.authorize('tool')).toBe(true)
    expect(await ticket.authorize('model')).toBe(true)
    expect(world.cancels).toEqual([])
    expect(world.dispatches).toHaveLength(1)
    expect(await f.ledger.read()).toMatchObject({
      revision: 2, current: { inputId, revision: 1, round: 1, runId: ticket.runId },
    })
    await f.finishGoalTurn(inputId)
    expect((await f.store.state()).goal).toMatchObject({
      roundsStarted: 2, roundsClosed: 1, usedTokens: 10, ref: { id: ref.id, revision: 2 },
    })
    expect(world.dispatches[1]).toMatchObject({
      revision: 2, round: 2, anchor: ticket.anchor, text: expect.stringContaining(first.goal.objective),
    })
    expect(await ticket.authorize('model')).toBe(false)
    expect(coordinator.effectiveOrigin(inputId, origin)).toBe(origin)
  })

  it('uses the latest revision for stop and never re-injects a duplicate after restart', async () => {
    const f = await running()
    const ref = (await f.store.state()).goal.ref
    f.world.steerObjective = vi.fn(() => 'panel-direction')
    const edit = () => change(f, 'edit', ref)
    await edit()
    expect(await f.coordinator.stop(f.ticket.inputId)).toBe(true)
    await f.wake()
    await f.restart()
    expect((await edit()).status).toBe('duplicate')
    await f.wake()
    expect(f.world.steerObjective).toHaveBeenCalledTimes(1)
    expect(f.world.dispatches).toHaveLength(1)
    expect((await f.store.state()).goal).toMatchObject({ status: 'paused', ref: { revision: 3 } })
  })

  it('waits for panel steering before authorizing, then respects a later redirect', async () => {
    const f = await running()
    const admitted = Promise.withResolvers()
    const release = Promise.withResolvers()
    f.world.steerObjective = () => {
      admitted.resolve()
      return release.promise
    }
    const edit = change(f, 'edit', (await f.store.state()).goal.ref)
    await admitted.promise
    const authorized = f.ticket.authorize('model')
    release.resolve('ui-change')
    await edit
    expect(await authorized).toBe(true)
    f.world.turns.get(f.ticket.inputId).redirected = true
    await f.finishGoalTurn(f.ticket.inputId)
    expect(f.world.dispatches).toHaveLength(1)
    expect(f.coordinator.activation()).toBe('disarmed')
  })

  it('settles a repeated missing-receipt refusal without completing or admitting another round', async () => {
    const f = await running()
    const { inputId } = f.ticket, { ref } = (await f.store.state()).goal
    const report = (req, key) => f.coordinator.missingEvidence(inputId, ref, req, key)
    expect(f.coordinator.missingEvidence('foreign', ref, 1, 'a')).toBe(false)
    expect(report(1, 'a')).toBe(false)
    expect(report(1, 'a')).toBe(false)
    expect(report(2, 'b')).toBe(false)
    expect(report(3, 'b')).toBe(true)
    expect(report(3, 'b')).toBe(true)
    expect(report(4, 'c')).toBe(true)
    expect(await f.ticket.authorize('model')).toBe(true)
    await f.finishGoalTurn(inputId)
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    expect(f.coordinator.activation()).toBe('disarmed')
    expect((await f.store.state()).goal).toMatchObject({ status: 'active', roundsClosed: 1, usedTokens: 10 })
  })

  it.each([2, 3, null])('settles the same missing receipt twice, respecting a cap of %s across restart', async maxGoalRounds => {
    const f = await running(undefined, { maxGoalRounds })
    const { coordinator, world, store } = f
    const { ref } = (await store.state()).goal
    const report = inputId => coordinator.missingEvidence(inputId, ref, 2, 'same-receipt')
    expect(report(f.ticket.inputId)).toBe(false)
    await f.finishGoalTurn(f.ticket.inputId)
    const second = world.dispatches[1]
    // On the final allowed round the host limit, not a soft park, will stop us.
    expect(report(second.inputId)).toBe(maxGoalRounds !== 2)
    expect((await store.state()).goal).toMatchObject({ status: 'active', ref, openRound: 2, roundsClosed: 1 })
    expect(coordinator.activation()).toBe('armed')
    await f.finishGoalTurn(second.inputId)
    const settled = await store.state()
    expect(settled.goal).toMatchObject({ maxGoalRounds, roundsStarted: 2, roundsClosed: 2, openRound: null, usedTokens: 20 })
    const stalls = world.notices.filter(e => e.type === 'goal-v3/disarmed' && e.reason === 'verification-stalled')
    if (maxGoalRounds === 2) {
      expect(stalls).toEqual([])
      expect(settled.goal).toMatchObject({ status: 'blocked', ref: { revision: 2 }, blockedReason: { code: 'round-limit' } })
      expect(world.notices.filter(e => e.type === 'goal-v3/round-limit')).toHaveLength(1)
    } else {
      expect(stalls).toHaveLength(1)
      expect(settled.goal).toMatchObject({ status: 'active', ref })
      expect(settled.goal.blockedReason).toBeUndefined()
      expect(world.notices.filter(e => e.type === 'goal-v3/round-limit')).toEqual([])
    }
    const expected = {
      activation: 'disarmed', phase: null, state: maxGoalRounds === 2 ? 'blocked' : 'active-disarmed',
      halted: maxGoalRounds === 2 ? { code: 'GOAL_ROUND_LIMIT' } : {
        code: 'GOAL_VERIFICATION_STALLED', round: 2, reason: expect.stringContaining('same evidence'),
      },
    }
    expect(await coordinator.inspect()).toMatchObject(expected)
    const cold = await f.restart()
    expect(await cold.inspect()).toMatchObject(expected)
    await f.wake()
    expect(await store.state()).toMatchObject({ goal: settled.goal, seq: settled.seq })
    expect(world.dispatches.map(d => d.round)).toEqual([1, 2])
    expect(world.cancels).toEqual([])
  })

  it('allows only a fresh human resume after a stall; the previous owner cannot settle the final ticket', async () => {
    const f = await running(undefined, { maxGoalRounds: 3 })
    const { coordinator: original, world, store } = f
    const { ref } = (await store.state()).goal
    expect(original.missingEvidence(f.ticket.inputId, ref, 1, 'a')).toBe(false)
    await f.finishGoalTurn(f.ticket.inputId)
    const second = world.dispatches[1]
    expect(original.missingEvidence(second.inputId, ref, 2, 'a')).toBe(true)
    await f.finishGoalTurn(second.inputId)
    expect((await original.inspect()).state).toBe('active-disarmed')
    const next = f.spawn()
    await f.wake()
    expect(world.dispatches).toHaveLength(2)
    f.beginHuman('continue')
    const resumed = await f.run('update_goal', { action: 'resume', goal_id: ref.id, revision: 1 }, 'continue')
    expect(resumed.value).toMatchObject({ activation: 'armed', goal: { revision: 2 } })
    f.finishHuman('continue')
    await f.wake()
    const third = world.dispatches[2]
    expect(await next.inspect()).toMatchObject({ state: 'armed', halted: null, openRound: 3 })
    world.turns.set(third.inputId, { status: 'completed', usage: { knownTokens: 4 } })
    expect(await original.stop(second.inputId)).toBe(false)
    await original.wake()
    expect((await store.state()).goal).toMatchObject({ status: 'active', openRound: 3, roundsClosed: 2 })
    await f.wake()
    expect((await store.state()).goal).toMatchObject({ status: 'blocked', ref: { revision: 3 },
      blockedReason: { code: 'round-limit' }, openRound: null, roundsClosed: 3, usedTokens: 24 })
    expect(world.dispatches.map(d => d.round)).toEqual([1, 2, 3])
  })

  it.each(['stop', 'complete', 'blocked'])('does not replace an explicit %s at the round limit', async action => {
    const f = await running(undefined, { maxGoalRounds: 1 })
    const { ref } = (await f.store.state()).goal
    const reason = { code: 'user-reported', message: 'Waiting for clarification.' }
    if (action === 'stop') expect(await f.coordinator.stop(f.ticket.inputId)).toBe(true)
    else if (action === 'complete') expect((await automaticUpdates(f)('complete')).errorCode).toBeUndefined()
    else await f.store.apply({ type: 'blocked', commandId: 'manual-block', actor: 'user', expected: ref, reason })
    await f.finishGoalTurn(f.ticket.inputId, { status: action === 'stop' ? 'stopped' : 'completed' })
    const { goal } = await f.store.state()
    expect(goal).toMatchObject({ status: action === 'stop' ? 'paused' : action, ref: { revision: 2 },
      openRound: null, roundsStarted: 1, roundsClosed: 1, usedTokens: 10 })
    if (action === 'blocked') expect(goal.blockedReason).toEqual(reason)
    expect(f.world.notices.filter(e => e.type === 'goal-v3/round-limit')).toEqual([])
    expect(f.world.dispatches).toHaveLength(1)
  })

  it('settles the last receipt on a cold wake without arming or waiting for a missing meter', async () => {
    const f = await running(undefined, { maxGoalRounds: 1, budgetTokens: 100 })
    f.world.turns.set(f.ticket.inputId, { status: 'completed', usage: null })
    const cold = await f.restart()
    expect(await cold.inspect()).toMatchObject({ state: 'active-disarmed', openRound: 1, roundsClosed: 0 })
    await f.wake()
    expect(await f.store.state()).toMatchObject({ usagePending: true, goal: { status: 'blocked',
      blockedReason: { code: 'round-limit' }, openRound: null, roundsClosed: 1, ref: { revision: 2 } } })
    expect(await cold.inspect()).toMatchObject({ activation: 'disarmed', halted: { code: 'GOAL_ROUND_LIMIT' } })
    expect(f.world.dispatches).toHaveLength(1)
  })

  it('finishes a revised goal on the original ticket without authorizing further tools', async () => {
    const f = await running()
    const { ticket } = f
    const update = automaticUpdates(f)
    expect((await update('edit')).errorCode).toBeUndefined()
    expect(await ticket.authorize('tool')).toBe(true)
    expect((await update('complete', 2)).errorCode).toBeUndefined()
    await f.wake()
    expect(await ticket.authorize('tool')).toBe(false)
    expect(await ticket.authorize('model')).toBe(true)
    await f.finishGoalTurn(ticket.inputId)
    expect((await f.store.state()).goal).toMatchObject({ status: 'complete', roundsClosed: 1, usedTokens: 10 })
    expect(f.world.dispatches).toHaveLength(1)
  })

  it.each(['automatic edit', 'same panel text', 'new panel text'])('preserves an acceptance wait on %s', async mode => {
    const f = await running()
    const goal = (await f.store.state()).goal
    f.coordinator.waitForAcceptance(f.ticket.inputId, goal.ref)
    if (mode === 'automatic edit') {
      const update = automaticUpdates(f)
      expect((await update('edit')).errorCode).toBeUndefined()
      expect((await update('replace', 2)).errorCode).toBe('GOAL_TOOL_VERIFICATION_REQUIRED')
      expect((await f.store.state()).goal.ref.id).toBe(goal.ref.id)
    } else {
      const objective = mode === 'new panel text' ? 'A different task' : goal.objective
      f.world.steerObjective = vi.fn(() => 'panel-change')
      const request = { action: 'edit', expected: goal.ref, commandId: 'panel' }
      await f.coordinator.change(request, () => f.store.apply({
        type: 'edit', actor: 'user', expected: goal.ref, commandId: 'panel', objective,
      }))
      expect(f.world.steerObjective).toHaveBeenCalledTimes(mode === 'new panel text' ? 1 : 0)
    }
    expect(f.coordinator.awaitingAcceptance(f.ticket.inputId)).toBe(mode !== 'new panel text')
    expect(await f.ticket.authorize('model')).toBe(true)
    await f.finishGoalTurn(f.ticket.inputId)
    expect(f.world.dispatches).toHaveLength(mode === 'new panel text' ? 2 : 1)
  })

  it.each(['edit', 'replace'])('honors a hold on the new ref while transferring a live %s', async action => {
    const f = await running()
    const { ref } = (await f.store.state()).goal
    const read = f.store.state
    vi.spyOn(f.store, 'state').mockImplementationOnce(async () => {
      const current = await read()
      f.coordinator.hold(current.goal.ref)
      return current
    })
    await change(f, action, ref, f.ticket.inputId)
    await f.wake()
    expect(await f.ticket.authorize('model')).toBe(false)
    expect(await f.ticket.authorize('tool')).toBe(false)
    expect(f.world.dispatches).toHaveLength(1)
    expect(f.coordinator.activation()).toBe('disarmed')
  })

  it('does not bypass the last human-authorized round by replacing the goal', async () => {
    const f = await running(undefined, { maxGoalRounds: 1 })
    const result = await automaticUpdates(f)('replace')
    expect(result.errorCode).toBe('GOAL_TOOL_ROUND_LIMIT')
    await f.finishGoalTurn(f.ticket.inputId)
    expect((await f.store.state()).goal).toMatchObject({ ref: { id: 'A' }, status: 'blocked', roundsClosed: 1 })
    expect(f.world.dispatches).toHaveLength(1)
  })

  it.each([
    [100, 91, true],
    [100, 105, false],
    [100, null, false],
    [null, null, true],
  ])('checks budget %s after the original closing answer totals %s tokens', async (limit, total, canStart) => {
    let usage = { knownTokens: 60, receipts: 1, complete: true }
    const f = await running(async () => usage, { maxGoalRounds: 2, ...(limit && { budgetTokens: limit }) })
    const { world, ticket, store } = f
    const meter = goalV3Meter(neoCommitLog, f.goalsRoot, SESSION, BIRTH, async () => {})
    const reserve = step => meter.reserve(ticket, {
      sessionId: SESSION, inputId: ticket.inputId, purpose: 'turn', start: 1, step, attempt: 1,
    })
    await reserve(1)
    const result = await automaticUpdates(f)('replace')
    expect(result.errorCode).toBeUndefined()
    const replacement = JSON.parse(result.content).goal
    expect(replacement.maxGoalRounds).toBe(1)
    await f.wake()
    expect(world.dispatches).toHaveLength(1)
    expect(await ticket.authorize('model')).toBe(true)
    await reserve(3)
    usage = total == null ? null : { knownTokens: total, receipts: 2, complete: true }
    await f.finishGoalTurn(ticket.inputId, { usage })
    expect(world.dispatches).toHaveLength(canStart ? 2 : 1)
    const view = await store.state()
    expect(view.goal).toMatchObject({ ref: { id: replacement.id }, usedTokens: 0, roundsStarted: canStart ? 1 : 0 })
    if (total != null) {
      expect((await store.usage('A')).knownTokens).toBe(total)
      expect(view.budget.remainingTokens).toBe(Math.max(0, limit - total))
    } else if (limit) {
      expect(view.usagePending).toBe(true)
      usage = { knownTokens: 92, receipts: 2, complete: true }
      await f.wake()
      expect(world.dispatches).toHaveLength(2)
    }
  })

  it.each(['settled', 'running', 'late'])('settles a %s prior receipt on explicit resume after restart', async mode => {
    let usage = { knownTokens: 20, receipts: 1, complete: true }
    const f = await running(async () => usage, { maxGoalRounds: 3, budgetTokens: 100 })
    const { world, ticket, store } = f
    const meter = goalV3Meter(neoCommitLog, f.goalsRoot, SESSION, BIRTH, async () => {})
    const reserve = step => meter.reserve(ticket, {
      sessionId: SESSION, inputId: ticket.inputId, purpose: 'turn', start: 1, step, attempt: 1,
    })
    await reserve(1)
    const replaced = await automaticUpdates(f)('replace')
    const id = JSON.parse(replaced.content).goal.id
    await f.wake()
    await reserve(3)
    const final = { knownTokens: 36, receipts: 2, complete: true }
    const finish = () => world.turns.set(ticket.inputId, { status: 'completed', usage })
    usage = mode === 'late' ? null : final
    if (mode !== 'running') finish()
    const reconcile = vi.spyOn(store, 'reconcileUsage')
    const anchor = { ...DEFAULT_ANCHOR, fingerprint: 'e'.repeat(64) }
    const resume = async input => {
      f.beginHuman(input, { anchor })
      const { goal } = await store.state()
      const updated = await f.run('update_goal', { action: 'resume', goal_id: id, revision: goal.ref.revision }, input)
      expect(updated.result.errorCode).toBeUndefined()
      f.finishHuman(input)
      await f.wake()
    }
    await f.restart()
    await f.wake()
    expect(world.dispatches).toHaveLength(1)
    expect(reconcile).not.toHaveBeenCalled()
    if (mode === 'settled') {
      expect(await store.usage('A')).toMatchObject({ knownTokens: 36, complete: true })
      expect(await store.state()).toMatchObject({ usagePending: true, budget: { remainingTokens: 64 } })
    }
    await resume('resume-after-crash')
    if (mode !== 'settled') {
      expect(world.dispatches).toHaveLength(1)
      expect((await world.coordinator.inspect()).hint).toBe('waiting-for-prior-round')
      if (mode === 'running') {
        expect(reconcile).not.toHaveBeenCalled()
        finish()
        await f.wake()
      } else {
        await f.restart()
        usage = final
        finish()
        await f.wake()
        expect(world.dispatches).toHaveLength(1)
        await resume('resume-after-receipt')
      }
    }
    expect(world.dispatches).toHaveLength(2)
    expect(world.dispatches[1]).toMatchObject({ goalId: id, round: 1, anchor })
    expect(await store.state()).toMatchObject({ goal: { usedTokens: 0 }, budget: { remainingTokens: 64 } })
    expect((await meter.read()).get(ticket.inputId).usage).toMatchObject({ knownTokens: 36, complete: true })
  })

  it('parks a metered successor if a prior receipt conflicts during its admission', async () => {
    const f = await running(async () => ({ knownTokens: 91, receipts: 2, complete: true }), { budgetTokens: 100 })
    const meter = goalV3Meter(neoCommitLog, f.goalsRoot, SESSION, BIRTH, async () => {})
    await f.store.accountUsage(f.ticket, { knownTokens: 60, complete: false })
    expect((await automaticUpdates(f)('replace')).errorCode).toBeUndefined()
    const write = f.store.command
    vi.spyOn(f.store, 'command').mockImplementation((id, build) => write(id, async (...args) => {
      const command = await build(...args)
      if (command?.type === 'admit-round')
        await meter.observe(f.ticket, { knownTokens: 92, complete: true })
      return command
    }))
    await f.finishGoalTurn(f.ticket.inputId, { usage: { knownTokens: 91 } })
    expect((await f.store.state()).usage?.conflicts).toBe(1)
    expect(await f.coordinator.inspect()).toMatchObject({ hint: 'usage-pending', roundsStarted: 0, phase: null })
    expect(f.world.dispatches).toHaveLength(1)
  })

  it('fences an unsteerable edit and releases the mutation lock before cancelling its flight', async () => {
    const f = await running()
    const ref = (await f.store.state()).goal.ref
    f.world.cancelHook = async () => {
      expect((await change(f, 'edit', ref)).status).toBe('duplicate')
    }
    await change(f, 'edit', ref)
    await f.wake()
    expect(f.world.cancels).toEqual([f.ticket.inputId])
    expect(await f.ticket.authorize('tool')).toBe(false)
    expect(f.world.dispatches).toHaveLength(1)
    expect(f.coordinator.activation()).toBe('disarmed')
  })

  it.each(['clear', 'replace'])('reserves only a closing answer for the old admission on %s', async action => {
    const readUsage = vi.fn(async () => ({ knownTokens: 17, receipts: 2, complete: true }))
    const f = await running(readUsage)
    const { ticket, world } = f
    const ref = (await f.store.state()).goal.ref
    await f.store.accountUsage(ticket, { knownTokens: 6, complete: false })
    const reconcile = vi.spyOn(f.store, 'reconcileUsage')
    const apply = () => change(f, action, ref, ticket.inputId)
    expect((await apply()).status).toBe('applied')
    expect((await apply()).status).toBe('duplicate')
    await f.wake()
    expect(reconcile).not.toHaveBeenCalled()
    expect(world.cancels).toEqual([])
    expect(world.dispatches).toHaveLength(1)
    expect(await ticket.authorize('tool')).toBe(false)
    expect(await ticket.authorize('model')).toBe(true)
    await f.finishGoalTurn(ticket.inputId, { usage: { knownTokens: 17 } })
    expect(reconcile).toHaveBeenCalledExactlyOnceWith(ref.id)
    expect(await f.store.usage(ref.id)).toMatchObject({ knownTokens: 17, complete: true })
    expect(await ticket.authorize('model')).toBe(false)
    if (action === 'replace') {
      expect(world.dispatches[1]).toMatchObject({ goalId: action, round: 1, revision: 1, anchor: ticket.anchor })
      expect((await f.store.state()).goal).toMatchObject({ roundsStarted: 1, usedTokens: 0 })
      expect((await f.ledger.read()).rounds).toEqual([])
      expect(await f.coordinator.stop(ticket.inputId)).toBe(false)
    } else expect((await f.store.state()).goal).toBeNull()
    await f.restart()
    expect((await apply()).status).toBe('duplicate')
    await f.wake()
    expect(world.dispatches).toHaveLength(action === 'replace' ? 2 : 1)
    expect(world.cancels).toEqual([])
  })

  it.each(['stop', 'redirect', 'failed', 'restart'])('does not dispatch the replacement after %s', async mode => {
    const f = await running()
    const { ticket, world } = f
    const ref = (await f.store.state()).goal.ref
    await change(f, 'replace', ref, ticket.inputId)
    if (mode === 'stop') expect(await f.coordinator.stop(ticket.inputId)).toBe(true)
    if (mode === 'restart') await f.restart()
    if (mode === 'redirect') world.turns.get(ticket.inputId).redirected = true
    await f.finishGoalTurn(ticket.inputId, { status: mode === 'failed' ? 'failed' : 'completed' })
    expect(await ticket.authorize('model')).toBe(false)
    expect(world.dispatches).toHaveLength(1)
    expect(world.coordinator.activation()).toBe('disarmed')
    expect((await f.store.state()).goal).toMatchObject({ status: mode === 'stop' ? 'paused' : 'active', roundsStarted: 0 })
  })

  it('revokes the closing answer after a clear without pausing a successor', async () => {
    const f = await running()
    expect((await automaticUpdates(f)('clear')).errorCode).toBeUndefined()
    expect(await f.ticket.authorize('model')).toBe(true)
    expect(await f.coordinator.stop(f.ticket.inputId)).toBe(true)
    expect(await f.ticket.authorize('model')).toBe(false)
    await f.store.apply({ type: 'create', actor: 'user', commandId: 'other', expected: null, objective: 'Separate work' })
    await f.wake()
    expect((await f.store.state()).goal).toMatchObject({ status: 'active', ref: { id: 'other' }, roundsStarted: 0 })
  })

  it.each(['armed', 'cold', 'paused', 'fresh', 'unverified'])('checks a foreground change against its %s grant', async mode => {
    const f = await setup()
    await f.createViaTools('lead')
    const original = (await f.store.state()).goal.ref
    if (mode === 'paused')
      await f.store.apply({ type: 'pause', actor: 'user', commandId: 'pause', expected: original })
    if (mode !== 'armed') await f.restart()
    f.finishHuman('lead')
    const anchor = { ...DEFAULT_ANCHOR, fingerprint: 'b'.repeat(64) }
    f.beginHuman('fresh', { anchor, verified: mode !== 'unverified' })
    const action = ['armed', 'cold'].includes(mode) ? 'edit' : 'replace'
    if (mode === 'armed') {
      const { result } = await f.run('update_goal', {
        action, goal_id: original.id, revision: original.revision, objective: 'New instructions', max_goal_rounds: 2,
      }, 'fresh')
      expect(result.errorCode).toBeUndefined()
      expect((await f.store.state()).goal.maxGoalRounds).toBe(2)
    } else await change(f, action, (await f.store.state()).goal.ref, 'fresh')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(0)
    f.finishHuman('fresh')
    await f.wake()
    if (mode === 'armed' || mode === 'fresh') {
      expect(f.world.dispatches).toMatchObject([{
        goalId: mode === 'fresh' ? 'replace' : original.id, anchor: mode === 'fresh' ? anchor : DEFAULT_ANCHOR,
      }])
    } else {
      expect(f.world.dispatches).toHaveLength(0)
      expect(f.world.coordinator.activation()).toBe('disarmed')
      if (mode === 'paused') expect((await f.store.state()).goal.status).toBe('paused')
    }
  })
})

describe('goal v3 host activation and auto-continuation coordinator', () => {
  it('continues without an implicit limit and persists a stop before the next round', async () => {
    const f = await setup()
    f.beginHuman('lead')
    const created = await f.run('create_goal', { objective: 'Check every result.' }, 'lead')
    expect(created.value).toMatchObject({ activation: 'armed', goal: { maxGoalRounds: null } })
    f.finishHuman('lead')
    await f.wake()
    const first = f.world.dispatches[0]
    expect(first.text.split('\n')[0]).toBe('Goal round 1')
    await f.finishGoalTurn(first.inputId, { usage: null })
    const second = f.world.dispatches[1]
    expect(second.text.split('\n')[0]).toBe('Goal round 2')
    expect(await f.world.coordinator.stop(second.inputId)).toBe(true)
    await f.finishGoalTurn(second.inputId, { status: 'stopped' })
    await f.restart()
    await f.wake()
    expect(f.world.dispatches).toHaveLength(2)
    expect(await f.store.state()).toMatchObject({
      goal: { status: 'paused', maxGoalRounds: null, budgetTokens: null, roundsClosed: 2 },
      rounds: { remaining: null, limitReached: false, canAdmit: false },
    })
  })

  it('arms from a direct human create, dispatches exactly one goal-origin round after the human turn, and completes with revision-neutral usage and close', async () => {
    const f = await setup()
    const created = await f.createViaTools('human-1', {
      objective: 'Ship the verified feature',
      max_goal_rounds: 3,
    })
    const goal = created.value.goal
    expect(goal).toMatchObject({ phase: 'active', revision: 1, roundsStarted: 0, maxGoalRounds: 3 })
    expect(created.value.activation).toBe('armed')
    expect(f.world.dispatches).toHaveLength(0)
    expect(f.world.anchorCalls).toHaveLength(1)
    expect(f.world.anchorCalls[0]).toMatchObject({
      sessionId: SESSION,
      goalId: goal.id,
      revision: 1,
      action: 'create',
      origin: { kind: 'human' },
      inputId: 'human-1',
      callId: 'create-1',
      start: 1,
      request: 2,
    })

    // While the originating human turn is still running, nothing is admitted or dispatched.
    await f.wake()
    expect(f.world.dispatches).toHaveLength(0)
    let state = await f.store.state()
    expect(state.goal).toMatchObject({ status: 'active', roundsStarted: 0, openRound: null })
    expect(state.seq).toBe(1)

    // The human turn reaches a safe idle and releases the writer.
    f.finishHuman('human-1')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    const dispatch = f.world.dispatches[0]
    expect(dispatch.origin).toEqual({ kind: 'goal', goalId: goal.id, revision: 1, round: 1 })
    expect(dispatch).toMatchObject({ sessionId: SESSION, goalId: goal.id, revision: 1, round: 1 })
    expect(dispatch.anchor).toEqual(DEFAULT_ANCHOR)
    expect(dispatch.text).toContain('Goal round 1 of 3')
    expect(dispatch.text).toContain('Objective: Ship the verified feature')
    expect(dispatch.text).toContain('Arguments for update_goal at admission: ' + JSON.stringify({ goal_id: goal.id, revision: 1 }))
    expect(dispatch.text).toContain('Use get_goal only if')
    expect(dispatch.text).not.toContain('Call get_goal')
    expect(dispatch.text).toContain('update_goal')
    expect(dispatch.text).toContain('leave the goal active')
    expect(dispatch.text).not.toMatch(/report_goal_round|independently check|goalEvidence/i)
    expect(dispatch.inputId).toBe(
      goalV3RoundInputId({ sessionId: SESSION, birth: BIRTH, goalId: goal.id, revision: 1, round: 1 }),
    )
    expect(isGoalV3RoundInput(dispatch.inputId)).toBe(true)
    expect(isGoalInput(dispatch.inputId)).toBe(false)

    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 1 },
      roundsStarted: 1,
      roundsClosed: 0,
      openRound: 1,
      usedTokens: 0,
    })
    const ledgerAdmitted = await f.ledger.read()
    expect(ledgerAdmitted.current).toMatchObject({
      round: 1,
      inputId: dispatch.inputId,
      phase: 'dispatched',
      revision: 1,
      goalId: goal.id,
    })
    expect(ledgerAdmitted.rounds).toEqual([])
    expect(await f.store.lookup(ledgerAdmitted.current.admitCommandId)).toMatchObject({
      type: 'admit-round',
      actor: 'host',
    })
    expect(await f.port.activation()).toBe('armed')

    // The fake model reads the current goal and reports completion from the exact goal round origin.
    const read = await f.run('get_goal', {}, dispatch.inputId, 'goal-read-1')
    expect(read.result.errorCode).toBeUndefined()
    expect(read.value.goal).toMatchObject({ id: goal.id, revision: 1, phase: 'active', roundsStarted: 1 })
    expect(read.value.activation).toBe('armed')
    const completed = await f.run(
      'update_goal',
      { goal_id: goal.id, revision: 1, action: 'complete' },
      dispatch.inputId,
      'goal-complete-1',
    )
    expect(completed.result.errorCode).toBeUndefined()
    expect(completed.value.goal).toMatchObject({
      id: goal.id,
      revision: 2,
      phase: 'complete',
      roundsStarted: 1,
      maxGoalRounds: 3,
    })
    expect(completed.value.activation).toBe('disarmed')

    // Completion by the model fences activation but does not cancel the turn that reported it.
    await f.wake()
    expect(f.port.activation()).toBe('disarmed')
    expect(f.world.dispatches).toHaveLength(1)
    expect(f.world.cancels).toEqual([])
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'complete',
      ref: { id: goal.id, revision: 2 },
      roundsClosed: 0,
      openRound: 1,
      usedTokens: 0,
    })

    // The verified turn end accounts usage and closes the round without bumping the lifecycle revision.
    await f.finishGoalTurn(dispatch.inputId, { usage: { knownTokens: 120 } })
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'complete',
      ref: { id: goal.id, revision: 2 },
      roundsStarted: 1,
      roundsClosed: 1,
      openRound: null,
      usedTokens: 120,
      budgetTokens: null,
      maxGoalRounds: 3,
      completion: { actor: 'model', evidence: [], revision: 2 },
    })
    expect(state.seq).toBe(5) // create, admit-round, complete, record-usage, close-round
    const ledgerDone = await f.ledger.read()
    expect(ledgerDone.current).toBeNull()
    expect(ledgerDone.rounds).toEqual([
      expect.objectContaining({
        round: 1,
        inputId: dispatch.inputId,
        status: 'completed',
        revision: 1,
        tokens: 120,
      }),
    ])
    expect(ledgerDone.halted?.code).toBe(GOAL_V3_COORDINATOR_CODES.complete)
    expect(f.world.dispatches).toHaveLength(1)
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    const inspected = await f.world.coordinator.inspect()
    expect(inspected).toMatchObject({
      state: 'complete',
      activation: 'disarmed',
      armed: false,
      phase: null,
      halted: { code: GOAL_V3_COORDINATOR_CODES.complete },
    })
    // A terminal goal refuses arming even with a well-formed request.
    expect(
      await f.world.coordinator.arm({
        sessionId: SESSION,
        goalId: goal.id,
        revision: 2,
        action: 'resume',
        commandId: 'resume-terminal',
        origin: { kind: 'human' },
        inputId: 'human-1',
        start: 1,
        request: 2,
        callId: 'resume-terminal',
      }),
    ).toBe(false)
  })

  it('continues rounds within maxGoalRounds, finalizes the host round-limit block after the final round, and keeps lifecycle revision unchanged for bookkeeping', async () => {
    const f = await setup()
    const created = await f.createViaTools('human-1', { max_goal_rounds: 2 })
    const goal = created.value.goal
    f.finishHuman('human-1')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    let state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 1 },
      roundsStarted: 1,
      roundsClosed: 0,
      openRound: 1,
      usedTokens: 0,
    })

    await f.finishGoalTurn(f.world.dispatches[0].inputId, { usage: { knownTokens: 10 } })
    expect(f.world.dispatches).toHaveLength(2)
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 1 },
      roundsStarted: 2,
      roundsClosed: 1,
      openRound: 2,
      usedTokens: 10,
    })
    expect(f.world.dispatches[1].origin).toEqual({
      kind: 'goal',
      goalId: goal.id,
      revision: 1,
      round: 2,
    })
    expect(f.world.dispatches[1].inputId).not.toBe(f.world.dispatches[0].inputId)
    expect(f.world.dispatches[1].text).toContain('Goal round 2 of 2')

    await f.finishGoalTurn(f.world.dispatches[1].inputId, { usage: { knownTokens: 15 } })
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'blocked',
      ref: { id: goal.id, revision: 2 },
      roundsStarted: 2,
      roundsClosed: 2,
      openRound: null,
      usedTokens: 25,
      maxGoalRounds: 2,
      blockedReason: { code: 'round-limit' },
    })
    expect(state.goal.completion).toBeUndefined()
    expect(f.world.dispatches).toHaveLength(2)
    expect(f.world.cancels).toEqual([])
    expect(f.port.activation()).toBe('disarmed')
    const inspected = await f.world.coordinator.inspect()
    expect(inspected).toMatchObject({
      state: 'blocked',
      activation: 'disarmed',
      halted: { code: GOAL_V3_COORDINATOR_CODES.roundLimit },
    })
    await f.wake()
    expect(f.world.dispatches).toHaveLength(2)
    const ledgerDone = await f.ledger.read()
    expect(ledgerDone.rounds.map((row) => [row.round, row.status, row.tokens])).toEqual([
      [1, 'completed', 10],
      [2, 'completed', 15],
    ])
  })

  it('enforces the model blocked threshold across admitted rounds and stops after a model-reported block', async () => {
    const f = await setup()
    const created = await f.createViaTools('human-1', { max_goal_rounds: 6 })
    const goal = created.value.goal
    f.finishHuman('human-1')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    await f.finishGoalTurn(f.world.dispatches[0].inputId, { usage: { knownTokens: 5 } })
    expect(f.world.dispatches).toHaveLength(2)
    const second = f.world.dispatches[1]

    const early = await f.run(
      'update_goal',
      { goal_id: goal.id, revision: 1, action: 'blocked', blocked_reason: 'Waiting on upstream' },
      second.inputId,
      'blocked-early',
    )
    expect(early.result.errorCode).toBe('GOAL_TOOL_BLOCK_THRESHOLD')
    await f.wake()
    expect(f.world.cancels).toEqual([])
    expect((await f.store.state()).goal).toMatchObject({
      status: 'active',
      ref: { revision: 1 },
      roundsStarted: 2,
      openRound: 2,
    })
    expect(f.port.activation()).toBe('armed')

    await f.finishGoalTurn(second.inputId, { usage: { knownTokens: 5 } })
    expect(f.world.dispatches).toHaveLength(3)
    const third = f.world.dispatches[2]
    const blocked = await f.run(
      'update_goal',
      {
        goal_id: goal.id,
        revision: 1,
        action: 'blocked',
        blocked_reason: 'Waiting on upstream for three rounds',
      },
      third.inputId,
      'blocked-ok',
    )
    expect(blocked.result.errorCode).toBeUndefined()
    expect(blocked.value.goal).toMatchObject({
      phase: 'blocked',
      revision: 2,
      blockedReason: { code: 'model-reported', message: 'Waiting on upstream for three rounds' },
    })
    await f.wake()
    expect(f.world.cancels).toEqual([])
    expect(f.world.dispatches).toHaveLength(3)
    expect(f.port.activation()).toBe('disarmed')
    let state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'blocked',
      ref: { id: goal.id, revision: 2 },
      roundsStarted: 3,
      roundsClosed: 2,
      openRound: 3,
      usedTokens: 10,
    })
    await f.finishGoalTurn(third.inputId, { usage: { knownTokens: 7 } })
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'blocked',
      ref: { id: goal.id, revision: 2 },
      roundsStarted: 3,
      roundsClosed: 3,
      openRound: null,
      usedTokens: 17,
    })
    expect(f.world.dispatches).toHaveLength(3)
    const inspected = await f.world.coordinator.inspect()
    expect(inspected.halted?.code).toBe(GOAL_V3_COORDINATOR_CODES.blocked)
    await f.wake()
    expect(f.world.dispatches).toHaveLength(3)
  })

  it('rejects model pause, cancels and settles an externally paused active round, and rearms only from a new verified human resume', async () => {
    const f = await setup()
    const created = await f.createViaTools('human-1', { max_goal_rounds: 5 })
    const goal = created.value.goal
    f.finishHuman('human-1')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    const first = f.world.dispatches[0]

    // A model cannot pause its own goal round; nothing is written and the turn is not cancelled.
    const modelPause = await f.run(
      'update_goal',
      { goal_id: goal.id, revision: 1, action: 'pause' },
      first.inputId,
      'model-pause',
    )
    expect(modelPause.result.errorCode).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    expect((await f.store.state()).goal).toMatchObject({
      status: 'active',
      ref: { revision: 1 },
      openRound: 1,
    })
    await f.wake()
    expect(f.world.cancels).toEqual([])
    expect(f.port.activation()).toBe('armed')
    expect(f.world.turns.get(first.inputId).status).toBe('started')

    // External pause (another human control entry) while the owned goal turn is active.
    await f.store.apply({
      type: 'pause',
      commandId: 'human-pause-1',
      actor: 'user',
      expected: { sessionId: SESSION, id: goal.id, revision: 1 },
    })
    f.world.cancelUsage = 30
    await f.wake()
    f.world.cancelUsage = 0
    expect(f.world.cancels).toEqual([first.inputId])
    let state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'paused',
      ref: { id: goal.id, revision: 2 },
      roundsStarted: 1,
      roundsClosed: 1,
      openRound: null,
      usedTokens: 30,
    })
    expect(f.port.activation()).toBe('disarmed')
    expect(f.world.dispatches).toHaveLength(1)
    let inspected = await f.world.coordinator.inspect()
    expect(inspected).toMatchObject({
      state: 'paused',
      activation: 'disarmed',
      phase: null,
      halted: { code: GOAL_V3_COORDINATOR_CODES.paused },
    })

    // Explicit human resume from a new verified foreground turn re-arms and schedules after that turn.
    // Paused goals are resumed through the human goal control path, which commits resume and invokes the port.
    f.beginHuman('human-2')
    const resumedGoal = await f.store.apply({
      type: 'resume',
      commandId: 'human-resume-1',
      actor: 'user',
      expected: { sessionId: SESSION, id: goal.id, revision: 2 },
    })
    expect(resumedGoal.goal).toMatchObject({ status: 'active', ref: { revision: 3 } })
    expect(
      await f.world.coordinator.arm({
        sessionId: SESSION,
        goalId: goal.id,
        revision: 3,
        action: 'resume',
        commandId: 'human-resume-1',
        origin: { kind: 'human' },
        inputId: 'human-2',
        start: 1,
        request: 2,
        callId: 'resume-control-1',
      }),
    ).toBe(true)
    expect(f.port.activation()).toBe('armed')
    expect(f.world.dispatches).toHaveLength(1)
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    f.finishHuman('human-2')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(2)
    expect(f.world.dispatches[1].origin).toEqual({
      kind: 'goal',
      goalId: goal.id,
      revision: 3,
      round: 2,
    })
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 3 },
      roundsStarted: 2,
      roundsClosed: 1,
      openRound: 2,
      usedTokens: 30,
    })
    expect(f.world.cancels).toEqual([first.inputId])
  })

  it('lets queued human input win over the next automatic round', async () => {
    const f = await setup()
    const created = await f.createViaTools('human-1', { max_goal_rounds: 5 })
    const goal = created.value.goal
    f.finishHuman('human-1')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    const first = f.world.dispatches[0]

    // A human message arrives while the goal round is running and is queued by the host.
    f.beginHuman('human-queued')
    await f.finishGoalTurn(first.inputId, { usage: { knownTokens: 10 } })
    expect(f.world.dispatches).toHaveLength(1)
    let state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { revision: 1 },
      roundsStarted: 1,
      roundsClosed: 1,
      openRound: null,
      usedTokens: 10,
    })
    expect(f.port.activation()).toBe('armed')
    expect((await f.world.coordinator.inspect()).hint).toBe('user-input')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)

    // Only after the queued human turn finishes is the next goal round admitted.
    f.finishHuman('human-queued')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(2)
    expect(f.world.dispatches[1].origin).toEqual({
      kind: 'goal',
      goalId: goal.id,
      revision: 1,
      round: 2,
    })
    state = await f.store.state()
    expect(state.goal).toMatchObject({ roundsStarted: 2, roundsClosed: 1, openRound: 2 })
  })

  it('disarms on restart without sending a paid turn, reconciles a terminal turn, and rearms only after an explicit human resume', async () => {
    const f = await setup()
    const created = await f.createViaTools('human-1', { max_goal_rounds: 5 })
    const goal = created.value.goal
    f.finishHuman('human-1')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    const first = f.world.dispatches[0]

    // The original turn reached a verified terminal end, but the old host died before accounting.
    f.world.turns.set(first.inputId, {
      ...f.world.turns.get(first.inputId),
      status: 'completed',
      usage: { knownTokens: 40 },
    })
    const restarted = await f.restart()
    expect(f.port.activation()).toBe('disarmed')
    expect(restarted.activation()).toBe('disarmed')
    expect(restarted.canArm()).toBe(true)
    let inspected = await restarted.inspect()
    expect(inspected).toMatchObject({
      state: 'active-disarmed',
      activation: 'disarmed',
      armed: false,
      goalStatus: 'active',
      roundsStarted: 1,
      roundsClosed: 0,
      openRound: 1,
      revision: 1,
      phase: 'dispatched',
      round: 1,
      inputId: first.inputId,
    })

    // A disarmed coordinator may settle bookkeeping for an already terminal turn, never admit a new round.
    await restarted.wake()
    expect(f.world.dispatches).toHaveLength(1)
    let state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 1 },
      roundsStarted: 1,
      roundsClosed: 1,
      openRound: null,
      usedTokens: 40,
    })
    expect(f.port.activation()).toBe('disarmed')
    inspected = await restarted.inspect()
    expect(inspected).toMatchObject({ state: 'active-disarmed', activation: 'disarmed', phase: null })
    expect(inspected.halted).toBeNull()
    await restarted.wake()
    expect(f.world.dispatches).toHaveLength(1)

    // Explicit human resume from a new verified foreground turn rearms; the round waits for that turn.
    f.beginHuman('human-2')
    const resumed = await f.run(
      'update_goal',
      { goal_id: goal.id, revision: 1, action: 'resume' },
      'human-2',
      'resume-restart',
    )
    expect(resumed.result.errorCode).toBeUndefined()
    expect(resumed.value).toMatchObject({
      activation: 'armed',
      goal: { revision: 2, phase: 'active', roundsStarted: 1 },
    })
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    f.finishHuman('human-2')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(2)
    expect(f.world.dispatches[1].origin).toEqual({
      kind: 'goal',
      goalId: goal.id,
      revision: 2,
      round: 2,
    })
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 2 },
      roundsStarted: 2,
      roundsClosed: 1,
      openRound: 2,
      usedTokens: 40,
    })
  })

  it('does not resend an ambiguous dispatch after submit throws, even across explicit resume, and recovers only after the original turn is verified terminal', async () => {
    const f = await setup()
    const created = await f.createViaTools('human-1', { max_goal_rounds: 5 })
    const goal = created.value.goal
    f.world.submitHook = async () => {
      throw Object.assign(new Error('connection lost after admission'), {
        code: 'GOAL_DISPATCH_UNCONFIRMED',
      })
    }
    f.finishHuman('human-1')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    const first = f.world.dispatches[0]
    let state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 1 },
      roundsStarted: 1,
      roundsClosed: 0,
      openRound: 1,
      usedTokens: 0,
    })
    expect(f.port.activation()).toBe('disarmed')
    let inspected = await f.world.coordinator.inspect()
    expect(inspected).toMatchObject({
      state: 'active-disarmed',
      activation: 'disarmed',
      phase: 'ambiguous',
      round: 1,
      halted: { code: GOAL_V3_COORDINATOR_CODES.dispatchUnconfirmed },
    })
    expect(f.world.cancels).toEqual([])
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)

    // From now on any resend would have succeeded, so its absence is observable.
    f.world.submitHook = null
    f.beginHuman('human-2')
    const resumed = await f.run(
      'update_goal',
      { goal_id: goal.id, revision: 1, action: 'resume' },
      'human-2',
      'resume-1',
    )
    expect(resumed.result.errorCode).toBeUndefined()
    expect(resumed.value.goal).toMatchObject({ revision: 2, phase: 'active' })
    f.finishHuman('human-2')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    expect(f.world.cancels).toEqual([])
    expect(f.port.activation()).toBe('disarmed')
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 2 },
      roundsStarted: 1,
      roundsClosed: 0,
      openRound: 1,
      usedTokens: 0,
    })
    inspected = await f.world.coordinator.inspect()
    expect(inspected).toMatchObject({
      state: 'active-disarmed',
      activation: 'disarmed',
      phase: 'ambiguous',
      halted: { code: GOAL_V3_COORDINATOR_CODES.dispatchUnconfirmed },
    })

    // The earlier explicit resume is still valid. It may start one NEW
    // round once the old result is verified, never resubmit the old ticket.
    f.world.turns.set(first.inputId, {
      ...f.world.turns.get(first.inputId),
      status: 'completed',
      usage: { knownTokens: 25 },
    })
    await f.wake()
    await f.wake()
    expect(f.world.dispatches).toHaveLength(2)
    expect(f.world.dispatches[1].inputId).not.toBe(first.inputId)
    expect(f.world.dispatches[1].origin).toEqual({
      kind: 'goal', goalId: goal.id, revision: 2, round: 2,
    })
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 2 },
      roundsStarted: 2,
      roundsClosed: 1,
      openRound: 2,
      usedTokens: 25,
    })
  })

  it('keeps one pending execution generation if a resume response is lost and retried in another host', async () => {
    const f = await setup()
    const created = await f.createViaTools('lead')
    f.finishHuman('lead')
    await f.wake()
    const old = f.world.dispatches[0]
    f.beginHuman('next')
    const resume = () => f.run('update_goal',
      { goal_id: created.value.goal.id, revision: 1, action: 'resume' }, 'next', 'resume-once')
    expect((await resume()).result.errorCode).toBeUndefined()
    const first = f.world.coordinator
    const intent = (await f.ledger.read()).pendingActivation
    expect(intent.runId).toBeTruthy()
    const second = f.spawn()
    try {
      expect((await resume()).result.errorCode).toBeUndefined()
      expect((await f.ledger.read()).pendingActivation).toEqual(intent)
      f.finishHuman('next')
      f.world.turns.set(old.inputId, { status: 'completed', usage: { knownTokens: 8 } })
      await first.wake()
      await second.wake()
      expect((await f.ledger.read()).runId).toBe(intent.runId)
      expect(f.world.dispatches).toHaveLength(2)
      expect(f.world.notices.filter(e => e.type === 'goal-v3/armed')).toHaveLength(2)
    } finally { await first.close() }
  })

  it('holds local dispatch and reports an unconfirmed stop on an unavailable intent journal', async () => {
    const f = await setup()
    await f.createViaTools('lead')
    const save = f.store.command
    f.store.command = async () => { throw Error('simulated write failure') }
    try { await expect(f.world.coordinator.stop('lead')).rejects.toThrow() }
    finally { f.store.command = save }
    f.finishHuman('lead')
    await f.wake()
    expect(f.world.dispatches).toEqual([])
    expect(await f.world.coordinator.inspect()).toMatchObject({
      activation: 'disarmed', halted: { code: 'GOAL_STOP_UNCONFIRMED' },
    })
    expect((await f.store.state()).goal.status).toBe('active')
  })

  it.each(['original', 'new'])('honors a stop from the %s owner while a valid resume awaits the old receipt', async who => {
    const f = await setup()
    const created = await f.createViaTools('human-1', { max_goal_rounds: 5 })
    f.finishHuman('human-1')
    await f.wake()
    const first = f.world.dispatches[0]
    const original = f.world.coordinator
    const next = f.spawn()
    f.beginHuman('human-2')
    const result = await f.run('update_goal',
      { goal_id: created.value.goal.id, revision: 1, action: 'resume' }, 'human-2', 'continue-once')
    expect(result.result.errorCode).toBeUndefined()
    f.finishHuman('human-2')
    await next.wake()
    expect((await next.inspect()).hint).toBe('waiting-for-prior-round')
    expect(await (who === 'new' ? next : original).stop(first.inputId)).toBe(true)
    f.world.turns.set(first.inputId, { status: 'stopped', usage: { knownTokens: 10 } })
    await f.wake()
    await original.wake()
    expect((await f.store.state()).goal).toMatchObject({ status: 'paused', roundsClosed: 1 })
    expect(f.world.dispatches).toHaveLength(1)
    expect((await next.inspect()).armed).toBe(false)
    await original.close()
  })

  it('never resends an already dispatched round after a crash when the original turn is unconfirmed', async () => {
    const f = await setup()
    const created = await f.createViaTools('human-1', { max_goal_rounds: 5 })
    const goal = created.value.goal
    f.finishHuman('human-1')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    const first = f.world.dispatches[0]

    const restarted = await f.restart()
    expect(f.port.activation()).toBe('disarmed')
    await restarted.wake()
    expect(f.world.dispatches).toHaveLength(1)
    expect(f.world.cancels).toEqual([])
    let inspected = await restarted.inspect()
    expect(inspected).toMatchObject({
      state: 'active-disarmed',
      activation: 'disarmed',
      phase: 'dispatched',
      round: 1,
      inputId: first.inputId,
      halted: { code: GOAL_V3_COORDINATOR_CODES.dispatchUnconfirmed },
    })
    let state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 1 },
      roundsStarted: 1,
      roundsClosed: 0,
      openRound: 1,
      usedTokens: 0,
    })

    // Explicit human resume still must not resend the unconfirmed dispatch.
    f.beginHuman('human-2')
    const resumed = await f.run(
      'update_goal',
      { goal_id: goal.id, revision: 1, action: 'resume' },
      'human-2',
      'resume-crash',
    )
    expect(resumed.result.errorCode).toBeUndefined()
    f.finishHuman('human-2')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    expect(f.port.activation()).toBe('disarmed')
    expect((await restarted.inspect()).halted?.code).toBe(GOAL_V3_COORDINATOR_CODES.dispatchUnconfirmed)
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 2 },
      roundsStarted: 1,
      roundsClosed: 0,
      openRound: 1,
    })
  })

  it('rejects a stale reserved ticket after an edit and restart, closes it unstarted, and admits a fresh round under the new revision', async () => {
    const f = await setup()
    const created = await f.createViaTools('human-1', { max_goal_rounds: 5 })
    const goal = created.value.goal
    await f.wake()
    f.finishHuman('human-1')

    // Admit round 1, then let the host report non-idle before dispatch so the ticket remains reserved.
    f.world.idle = false
    f.world.idleSequence = [true, false]
    await f.world.coordinator.wake()
    expect(f.world.dispatches).toHaveLength(0)
    let state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 1 },
      roundsStarted: 1,
      roundsClosed: 0,
      openRound: 1,
    })
    const reservedLedger = await f.ledger.read()
    expect(reservedLedger.current).toMatchObject({ round: 1, phase: 'reserved', revision: 1 })
    const staleInputId = reservedLedger.current.inputId
    expect(reservedLedger.current.admitCommandId).toBeTypeOf('string')

    // Restart while the reserved ticket exists: disarmed, nothing dispatched.
    const restarted = await f.restart()
    expect(restarted.activation()).toBe('disarmed')
    await restarted.wake()
    expect(f.world.dispatches).toHaveLength(0)
    expect((await restarted.inspect())).toMatchObject({
      state: 'active-disarmed',
      phase: 'reserved',
      round: 1,
    })

    // A new verified human turn edits the objective (revision 2) and then explicitly resumes (revision 3).
    f.beginHuman('human-2')
    const edited = await f.run(
      'update_goal',
      { goal_id: goal.id, revision: 1, action: 'edit', objective: 'Updated objective' },
      'human-2',
      'edit-1',
    )
    expect(edited.result.errorCode).toBeUndefined()
    expect(edited.value.goal).toMatchObject({
      id: goal.id,
      revision: 2,
      phase: 'active',
      objective: 'Updated objective',
    })
    await f.wake()
    expect(f.port.activation()).toBe('disarmed')
    expect(f.world.dispatches).toHaveLength(0)

    // A stale arm request for the old revision is refused without changing the ledger or life cycle.
    expect(
      await restarted.arm({
        sessionId: SESSION,
        goalId: goal.id,
        revision: 1,
        action: 'create',
        commandId: goal.id,
        origin: { kind: 'human' },
        inputId: 'human-2',
        start: 1,
        request: 2,
        callId: 'stale-arm',
      }),
    ).toBe(false)
    expect(f.port.activation()).toBe('disarmed')

    const resumed = await f.run(
      'update_goal',
      { goal_id: goal.id, revision: 2, action: 'resume' },
      'human-2',
      'resume-stale-ticket',
    )
    expect(resumed.result.errorCode).toBeUndefined()
    expect(resumed.value).toMatchObject({
      activation: 'armed',
      goal: { id: goal.id, revision: 3, phase: 'active', objective: 'Updated objective' },
    })
    await f.wake()
    expect(f.world.dispatches).toHaveLength(0)
    expect(f.port.activation()).toBe('armed')

    f.finishHuman('human-2')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    const fresh = f.world.dispatches[0]
    expect(fresh.round).toBe(2)
    expect(fresh.origin).toEqual({ kind: 'goal', goalId: goal.id, revision: 3, round: 2 })
    expect(fresh.inputId).not.toBe(staleInputId)
    expect(fresh.inputId).toBe(
      goalV3RoundInputId({ sessionId: SESSION, birth: BIRTH, goalId: goal.id, revision: 3, round: 2 }),
    )
    expect(fresh.text).toContain('Goal round 2 of 5')
    expect(fresh.text).toContain('Updated objective')
    expect(fresh.text).toContain(JSON.stringify({ goal_id: goal.id, revision: 3 }))
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 3 },
      objective: 'Updated objective',
      roundsStarted: 2,
      roundsClosed: 1,
      openRound: 2,
      usedTokens: 0,
    })
    const finalLedger = await f.ledger.read()
    expect(finalLedger.rounds).toEqual([
      expect.objectContaining({ round: 1, inputId: staleInputId, status: 'stale', revision: 1 }),
    ])
    expect(finalLedger.current).toMatchObject({
      round: 2,
      revision: 3,
      inputId: fresh.inputId,
      phase: 'dispatched',
    })
  })

  it('refuses activation without a usable coordinator or verified foreground anchor, commits nothing when cannot arm, and recovers through human resume', async () => {
    // Closed coordinator: canArm() is false, so create is refused before any durable write.
    const closed = await setup()
    await closed.world.coordinator.close()
    expect(closed.port.canArm()).toBe(false)
    expect(closed.port.activation()).toBe('disarmed')
    closed.beginHuman('human-1')
    const refused = await closed.run('create_goal', { objective: 'Should not persist' }, 'human-1', 'create-closed')
    expect(refused.result.errorCode).toBe('GOAL_ACTIVATION_UNAVAILABLE')
    expect(refused.result.content).toContain('No continuation coordinator is available')
    const closedState = await closed.store.state()
    expect(closedState.goal).toBeNull()
    expect(closedState.seq).toBe(0)
    await expect(stat(closed.goalsRoot)).rejects.toMatchObject({ code: 'ENOENT' })

    // Coordinator configured, but the host cannot verify the originating foreground turn.
    const f = await setup()
    expect(f.port.canArm()).toBe(true)
    f.beginHuman('human-1', { verified: false })
    const unverified = await f.run(
      'create_goal',
      { objective: 'Persist without activation', max_goal_rounds: 2 },
      'human-1',
      'create-unverified',
    )
    expect(unverified.result.errorCode).toBe('GOAL_TOOL_ACTIVATION_FAILED')
    expect(unverified.value).toMatchObject({ activation: 'disarmed', goal: { phase: 'active', revision: 1 } })
    const persistedGoalId = unverified.value.goal.id
    let state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: persistedGoalId, revision: 1 },
      roundsStarted: 0,
    })
    expect(f.world.dispatches).toHaveLength(0)
    expect(f.world.coordinator.activation()).toBe('disarmed')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(0)
    const inspected = await f.world.coordinator.inspect()
    expect(inspected).toMatchObject({ state: 'active-disarmed', activation: 'disarmed', armed: false })

    // A later verified human resume can arm the durable active goal.
    f.finishHuman('human-1')
    f.beginHuman('human-2')
    const resumed = await f.run(
      'update_goal',
      { goal_id: state.goal.ref.id, revision: 1, action: 'resume' },
      'human-2',
      'resume-after-refusal',
    )
    expect(resumed.result.errorCode).toBeUndefined()
    expect(resumed.value).toMatchObject({
      activation: 'armed',
      goal: { revision: 2, phase: 'active', roundsStarted: 0 },
    })
    f.finishHuman('human-2')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    expect(f.world.dispatches[0].origin).toEqual({
      kind: 'goal',
      goalId: state.goal.ref.id,
      revision: 2,
      round: 1,
    })
  })

  it('refuses malformed, forged-origin, wrong-session, stale and terminal arm requests', async () => {
    const f = await setup()
    const created = await f.createViaTools('human-1', { max_goal_rounds: 4 })
    const goal = created.value.goal
    const coordinator = f.world.coordinator
    const base = {
      sessionId: SESSION,
      goalId: goal.id,
      revision: 1,
      action: 'create',
      commandId: goal.id,
      origin: { kind: 'human' },
      inputId: 'human-1',
      start: 1,
      request: 2,
      callId: 'create-1',
    }
    expect(await coordinator.arm(null)).toBe(false)
    expect(await coordinator.arm({ ...base, sessionId: 'other-session' })).toBe(false)
    expect(await coordinator.arm({ ...base, origin: { kind: 'goal', goalId: goal.id, revision: 1, round: 1 } })).toBe(false)
    expect(await coordinator.arm({ ...base, origin: { kind: 'host', purpose: 'automation' } })).toBe(false)
    expect(await coordinator.arm({ ...base, origin: { kind: 'human', elevation: 'full-access' } })).toBe(false)
    expect(await coordinator.arm({ ...base, revision: 2 })).toBe(false)
    expect(await coordinator.arm({ ...base, goalId: 'another-goal' })).toBe(false)
    expect(await coordinator.arm({ ...base, commandId: 'unknown-command' })).toBe(false)
    expect(await coordinator.arm({ ...base, action: 'resume' })).toBe(false)
    expect(await coordinator.arm({ ...base, start: -1 })).toBe(false)
    expect(await coordinator.arm({ ...base, callId: '' })).toBe(false)
    expect(coordinator.activation()).toBe('armed')

    // Missing port methods and incomplete dependencies fail at construction.
    expect(() => createGoalV3Coordinator({})).toThrow(TypeError)
    expect(() =>
      createGoalV3Coordinator({
        sessionId: SESSION,
        birth: BIRTH,
        store: f.store,
        ledger: f.ledger,
        host: { captureAnchor() {}, submit() {}, cancel() {}, turn() {}, pendingHuman() {} },
      }),
    ).toThrow(/idle|host requires/i)
    expect(() =>
      createGoalV3Coordinator({
        sessionId: SESSION,
        birth: BIRTH,
        store: { state() {}, command() {} },
        ledger: f.ledger,
        host: createHost(f.world),
      }),
    ).toThrow(TypeError)
  })

  it('halts honestly when the token budget is exhausted while leaving the v3 goal active, and resumes only after a human raises the budget and resumes', async () => {
    const f = await setup()
    const created = await f.createViaTools('human-1', { max_goal_rounds: 5 })
    const goal = created.value.goal
    const withBudget = await f.store.apply({
      type: 'edit',
      commandId: 'set-budget-1',
      actor: 'user',
      expected: { sessionId: SESSION, id: goal.id, revision: 1 },
      budgetTokens: 50,
    })
    expect(withBudget.goal.ref.revision).toBe(2)

    f.beginHuman('human-2')
    const resumed = await f.run(
      'update_goal',
      { goal_id: goal.id, revision: 2, action: 'resume' },
      'human-2',
      'resume-funded',
    )
    expect(resumed.result.errorCode).toBeUndefined()
    f.finishHuman('human-2')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    const first = f.world.dispatches[0]
    expect(first.origin).toEqual({ kind: 'goal', goalId: goal.id, revision: 3, round: 1 })
    let state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 3 },
      roundsStarted: 1,
      roundsClosed: 0,
      openRound: 1,
      usedTokens: 0,
      budgetTokens: 50,
    })

    await f.finishGoalTurn(first.inputId, { usage: { knownTokens: 50 } })
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active', // honest: the budget halt does not fake a blocked/completed lifecycle state
      ref: { id: goal.id, revision: 3 },
      roundsStarted: 1,
      roundsClosed: 1,
      openRound: null,
      usedTokens: 50,
      budgetTokens: 50,
    })
    expect(f.world.dispatches).toHaveLength(1)
    expect(f.port.activation()).toBe('disarmed')
    let inspected = await f.world.coordinator.inspect()
    expect(inspected).toMatchObject({
      state: 'active-disarmed',
      activation: 'disarmed',
      halted: { code: GOAL_V3_COORDINATOR_CODES.budgetExhausted },
    })
    expect(inspected.budget).toMatchObject({ exhausted: true, usedTokens: 50, budgetTokens: 50 })
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)

    // A human raises the budget (revision 4) and explicitly resumes (revision 5); round 2 then dispatches.
    f.beginHuman('human-3')
    const raised = await f.store.apply({
      type: 'edit',
      commandId: 'set-budget-2',
      actor: 'user',
      expected: { sessionId: SESSION, id: goal.id, revision: 3 },
      budgetTokens: 200,
    })
    expect(raised.goal.ref.revision).toBe(4)
    const resumedAgain = await f.run(
      'update_goal',
      { goal_id: goal.id, revision: 4, action: 'resume' },
      'human-3',
      'resume-after-raise',
    )
    expect(resumedAgain.result.errorCode).toBeUndefined()
    expect(resumedAgain.value).toMatchObject({ activation: 'armed', goal: { revision: 5, phase: 'active' } })
    f.finishHuman('human-3')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(2)
    expect(f.world.dispatches[1].origin).toEqual({
      kind: 'goal',
      goalId: goal.id,
      revision: 5,
      round: 2,
    })
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 5 },
      roundsStarted: 2,
      roundsClosed: 1,
      openRound: 2,
      usedTokens: 50,
      budgetTokens: 200,
    })
  })

  it('halts after an actual failure but does not stop a successful unbudgeted round for missing usage', async () => {
    const f = await setup()
    const created = await f.createViaTools('human-1', { max_goal_rounds: 5 })
    const goal = created.value.goal
    f.finishHuman('human-1')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    const first = f.world.dispatches[0]

    await f.finishGoalTurn(first.inputId, { status: 'failed', usage: { knownTokens: 7 } })
    let state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 1 },
      roundsStarted: 1,
      roundsClosed: 1,
      openRound: null,
      usedTokens: 7,
    })
    expect(f.port.activation()).toBe('disarmed')
    let inspected = await f.world.coordinator.inspect()
    expect(inspected).toMatchObject({
      state: 'active-disarmed',
      activation: 'disarmed',
      halted: { code: GOAL_V3_COORDINATOR_CODES.roundInterrupted },
    })
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)

    // Explicit human resume starts the next round under the new revision.
    f.beginHuman('human-2')
    const resumed = await f.run(
      'update_goal',
      { goal_id: goal.id, revision: 1, action: 'resume' },
      'human-2',
      'resume-1',
    )
    expect(resumed.result.errorCode).toBeUndefined()
    f.finishHuman('human-2')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(2)
    const second = f.world.dispatches[1]
    expect(second.origin).toEqual({ kind: 'goal', goalId: goal.id, revision: 2, round: 2 })

    // The work is confirmed independently of the absent meter.
    await f.finishGoalTurn(second.inputId, { usage: null })
    state = await f.store.state()
    expect(state.goal).toMatchObject({
      status: 'active',
      ref: { id: goal.id, revision: 2 },
      roundsStarted: 3,
      roundsClosed: 2,
      openRound: 3,
      usedTokens: 7,
    })
    expect(state.usagePending).toBe(true)
    expect(f.port.activation()).toBe('armed')
    inspected = await f.world.coordinator.inspect()
    expect(inspected.halted).toBeNull()
    expect(f.world.dispatches).toHaveLength(3)
  })

  const observations = [
    ['complete', { knownTokens: 75, complete: true }],
    ['absent', null],
    ['partial', { knownTokens: 75, complete: false, partialAttempts: 1 }],
    ['lost step', { knownTokens: 75, complete: false, missing: 1 }],
    ['late duplicate', { knownTokens: 75, complete: false, missing: 1 }],
  ]
  it.each(observations.flatMap(([label, usage]) => [null, 100].map(budget => [label, budget, usage])))(
    'settles confirmed work with %s usage and threshold %s independently',
    async (label, budget, usage) => {
      const f = await setup()
      const created = await f.store.apply({
        type: 'create', actor: 'user', commandId: 'meter', expected: null, objective: 'Check the fixture',
        ...(budget && { budgetTokens: budget }),
      })
      f.beginHuman('enable')
      const resumed = await f.run('update_goal', {
        goal_id: created.goal.ref.id, revision: 1, action: 'resume',
      }, 'enable')
      expect(resumed.value.activation).toBe('armed')
      f.finishHuman('enable')
      await f.wake()
      const [first] = f.world.dispatches
      await f.finishGoalTurn(first.inputId, { usage })
      const waiting = budget !== null && !usage?.complete
      const state = await f.store.state()
      expect(state.goal).toMatchObject({ status: 'active', roundsClosed: 1, roundsStarted: waiting ? 1 : 2 })
      expect(Boolean(state.usagePending)).toBe(!usage?.complete)
      expect(f.world.dispatches).toHaveLength(waiting ? 1 : 2)
      expect(f.port.activation()).toBe('armed')
      if (waiting) expect((await f.world.coordinator.inspect()).hint).toBe('usage-pending')
      if (label === 'late duplicate') {
        const before = f.world.dispatches.length
        for (let i = 0; i < 2; i++) await f.store.accountUsage(first, { knownTokens: 95, complete: true })
        expect((await f.store.state()).goal).toMatchObject({ usedTokens: 95, roundsClosed: 1 })
        expect((await f.store.state()).usagePending).toBeFalsy()
        expect(f.world.dispatches).toHaveLength(before)
        await f.wake()
        expect(f.world.dispatches).toHaveLength(2)
      }
    }, 15000,
  )

  it.each([95,105,'pause','changed'])('rechecks the outstanding user threshold without a manual wake (%s)', async value => {
    const f = await setup()
    await f.store.apply({ type: 'create', actor:'user', commandId:'delayed', expected:null,
      objective:'Finish the last step', maxGoalRounds:2, budgetTokens:100 })
    f.beginHuman('enable')
    await f.run('update_goal', { goal_id:'delayed', revision:1, action:'resume' }, 'enable')
    f.finishHuman('enable')
    await f.wake()
    const [first] = f.world.dispatches
    await f.finishGoalTurn(first.inputId,{usage:{knownTokens:75, complete:false, missing:1}})
    expect((await f.world.coordinator.inspect()).hint).toBe('usage-pending')
    const before = await f.store.state()
    if (value === 'pause' || value === 'changed') {
      await f.store.apply({type:'pause',commandId:'stop',actor:'user',expected:before.goal.ref})
      if (value === 'changed') {
        await f.store.apply({type:'complete',commandId:'done',actor:'user',expected:(await f.store.read()).ref})
        await f.store.apply({type:'create',commandId:'replacement',actor:'user',expected:(await f.store.read()).ref,
          objective:'Another task'})
      }
    }
    const knownTokens = typeof value === 'number' ? value : 95
    await f.store.accountUsage(first, {knownTokens,complete:true})
    await f.store.accountUsage(first, {knownTokens,complete:true})
    await vi.waitFor(async () => {
      const live = await f.world.coordinator.inspect()
      if (value === 95) expect(live.phase).toBe('dispatched')
      else expect(live.armed).toBe(false)
    },{timeout:7000,interval:100})
    const count = f.world.dispatches.length
    expect(count).toBe(value === 95 ? 2 : 1)
    const final = await f.store.state()
    expect(final.goal.usedTokens).toBe(value === 'changed' ? 0 : knownTokens)
    expect(final.goal.roundsClosed).toBe(value === 'changed' ? 0 : 1)
    console.log('R8 late meter', {value, known:final.goal.usedTokens, admissions:count, closed:final.goal.roundsClosed})
  }, 15000)

  it.each(['waiting','paused','attempting','unsent','failed'])('does not spend the last round while a retry is still %s', async kind => {
    const f = await setup()
    const created = await f.createViaTools('lead',{max_goal_rounds:2})
    f.finishHuman('lead')
    await f.wake()
    const first = f.world.dispatches[0]
    await f.finishGoalTurn(first.inputId,{status:'interrupted',usage:{knownTokens:2,complete:true}})
    f.world.retry = { inputId:first.inputId, phase:kind === 'paused' ? 'waiting' : kind === 'unsent' ? 'stopped' : kind,
      unsent:kind==='unsent', nextAttemptAt:Date.now()+1800, retriesUsed:1,maxRetries:2 }
    f.beginHuman('continue')
    await f.run('update_goal',{goal_id:created.value.goal.id,revision:1,action:'resume'},'continue')
    f.finishHuman('continue')
    await f.wake()
    expect(f.world.dispatches).toHaveLength(1)
    expect((await f.store.state()).goal.roundsStarted).toBe(1)
    if (kind === 'paused') {
      await f.store.apply({type:'pause',commandId:'stop',actor:'user',expected:(await f.store.read()).ref})
    }
    if (kind === 'paused' || kind === 'attempting') {
      await new Promise(resolve => setTimeout(resolve,Math.max(30,f.world.retry.nextAttemptAt-Date.now()+500)))
      expect(f.world.dispatches).toHaveLength(1)
      expect((await f.store.state()).goal.roundsStarted).toBe(1)
    } else {
      expect((await f.world.coordinator.inspect()).hint).toBe('retry-wait')
      await vi.waitFor(() => expect(f.world.dispatches).toHaveLength(2),{timeout:7000,interval:50})
      expect(f.world.lastDispatchTime).toBeGreaterThanOrEqual(f.world.retry.nextAttemptAt)
      expect((await f.store.state()).goal.roundsStarted).toBe(2)
    }
    console.log('R2 saved first step', {kind,admissions:f.world.dispatches.length,prior:1,early:0})
  },15000)

  it.each([null, 100])('keeps verified completion closed with no usage and threshold %s', async budget => {
    const f = await setup()
    await f.store.apply({ type: 'create', actor: 'user', commandId: 'verified', expected: null,
      objective: 'Check the fixture', ...(budget && { budgetTokens: budget }) })
    f.beginHuman('enable')
    await f.run('update_goal', { goal_id: 'verified', revision: 1, action: 'resume' }, 'enable')
    f.finishHuman('enable')
    await f.wake()
    await f.store.apply({ type: 'complete', actor: 'user', commandId: 'done', expected: (await f.store.read()).ref,
      evidence: ['The operator verified the fixture'] })
    await f.finishGoalTurn(f.world.dispatches[0].inputId, { usage: null })
    await f.restart()
    await f.wake()
    expect(await f.store.state()).toMatchObject({
      usagePending: true, goal: { status: 'complete', roundsClosed: 1, openRound: null },
    })
    expect(f.world.dispatches).toHaveLength(1)
  }, 15000)

  it('keeps v3 round inputs, command IDs and prompts separate from the legacy goal protocol', () => {
    const legacy = goalRoundInputId({ birth: BIRTH, runId: 'run-1', goalId: 'legacy-goal', round: 1 })
    const v3 = goalV3RoundInputId({
      sessionId: SESSION,
      birth: BIRTH,
      goalId: 'goal-1',
      revision: 1,
      round: 1,
    })
    expect(v3.startsWith(GOAL_V3_ROUND_INPUT_PREFIX)).toBe(true)
    expect(isGoalV3RoundInput(v3)).toBe(true)
    expect(isGoalV3RoundInput(legacy)).toBe(false)
    expect(isGoalInput(v3)).toBe(false)
    expect(isGoalInput(legacy)).toBe(true)
    expect(
      goalV3RoundInputId({ sessionId: SESSION, birth: BIRTH, goalId: 'goal-1', revision: 2, round: 1 }),
    ).not.toBe(v3)
    expect(
      goalV3RoundInputId({ sessionId: SESSION, birth: BIRTH, goalId: 'goal-1', revision: 1, round: 2 }),
    ).not.toBe(v3)
    expect(() =>
      goalV3RoundInputId({ sessionId: SESSION, birth: BIRTH, goalId: 'goal-1', revision: 0, round: 1 }),
    ).toThrow(TypeError)
    expect(() =>
      goalV3RoundInputId({ sessionId: SESSION, birth: BIRTH, goalId: 'goal-1', revision: 1, round: 0 }),
    ).toThrow(TypeError)
    const prompt = goalV3RoundPrompt({ objective: 'Objective X', round: 2, maxGoalRounds: 5 })
    expect(prompt).toContain('Goal round 2 of 5')
    expect(prompt).toContain('Objective X')
    expect(prompt).toContain('get_goal')
    expect(prompt).toContain('update_goal')
    expect(prompt).toContain('leave the goal active')
    expect(prompt).toContain('each original requirement')
    expect(prompt).toContain('user correction')
    expect(prompt).toContain('Use the todo list for concrete work')
    expect(prompt).toContain('Update verified todos before closing the goal')
    expect(prompt).toContain('Your own edits cannot waive a requirement')
    expect(prompt).toContain('final version')
    expect(prompt).toContain('only if explicitly required')
    expect(prompt).toContain('only after update_goal succeeds')
    expect(prompt).not.toMatch(/report_goal_round|independently check|goalEvidence/i)
    const unlimited = goalV3RoundPrompt({ objective: 'Continue', round: 257, maxGoalRounds: null })
    expect(unlimited.split('\n')[0]).toBe('Goal round 257')
    expect(unlimited).not.toMatch(/of null|of undefined|256/)
    expect(unlimited).toContain('Never add or change a limit')
    for (const goal of [
      undefined,
      { status: 'paused', objective: 'Continue', openRound: 2, roundsStarted: 2, ref: { id: 'old', revision: 2 } },
      { status: 'active', objective: 'Changed', openRound: 2, roundsStarted: 2, ref: { id: 'old', revision: 2 } },
      { status: 'active', objective: 'Continue', openRound: 1, roundsStarted: 1, ref: { id: 'old', revision: 1 } },
    ]) {
      const fallback = goalV3RoundPrompt({ objective: 'Continue', round: 2, goal })
      expect(fallback).toContain('Call get_goal')
      expect(fallback).not.toContain('"old"')
    }
  })

  it('wires the coordinator factory through a real local workspace for schema-4 sessions and refuses legacy schema-3 sessions', async () => {
    expect(publicCreateGoalV3Coordinator).toBe(createGoalV3Coordinator)
    expect(publicGoalV3RunJournal).toBe(goalV3RunJournal)
    expect(publicGoalV3RoundInputId).toBe(goalV3RoundInputId)
    expect(PUBLIC_RUN_JOURNAL_KIND).toBe('ih-neo/goal-v3-run')
    expect(GOAL_V3_RUN_JOURNAL_KIND).toBe('ih-neo/goal-v3-run')
    const base = await mkdtemp(path.join(tmpdir(), 'neo-goal-v3-coordinator-ws-'))
    onTestFinished(() => rm(base, { recursive: true, force: true }))
    const workspace = path.join(base, 'workspace')
    await mkdir(workspace)
    const home = path.join(base, 'home')
    const ws = await localWorkspace(workspace, { home })
    const hash = (value) => createHash('sha256').update(value).digest('hex')
    const pathKey = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
    try {
      const sessionId = 'workspace-coordinator-session'
      let birth
      await withResource(await ws.location(sessionId).writer(false), async (log) => {
        expect(log.header().schema).toBe(4)
        birth = log.records()[0].digest
      })
      const world = createWorld()
      const coordinator = await ws.goalV3Coordinator(sessionId, birth, {
        host: createHost(world),
        now: () => 1234,
      })
      world.coordinator = coordinator
      expect(coordinator.sessionId).toBe(sessionId)
      expect(coordinator.birth).toBe(birth)
      expect(coordinator.activation()).toBe('disarmed')
      expect(coordinator.canArm()).toBe(true)
      expect(await coordinator.inspect()).toMatchObject({
        sessionId,
        state: 'no-goal',
        activation: 'disarmed',
        armed: false,
        canArm: true,
      })
      await expect(stat(path.join(home, 'goal-v3-runs'))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(ws.goalV3Coordinator(sessionId, 'f'.repeat(64), { host: createHost(world) })).rejects.toMatchObject({
        code: 'GOAL_V3_BIRTH_MISMATCH',
      })
      await expect(ws.goalV3Coordinator(sessionId, birth, {})).rejects.toThrow(TypeError)
      await expect(
        ws.goalV3Coordinator(sessionId, birth, { host: createHost(world), unexpected: true }),
      ).rejects.toMatchObject({ code: 'INVALID_GOAL_COORDINATOR' })

      // Mount the unchanged goal v3 tools over the real workspace store and coordinator.
      const store = await ws.goalV3(sessionId, birth)
      const tools = goalV3Tools({
        sessionId,
        store,
        originFor: (inputId) => world.origins.get(inputId),
        activation: coordinator,
      })
      const byName = Object.fromEntries(tools.map((tool) => [tool.definition.name, tool]))
      world.origins.set('human-ws', { kind: 'human' })
      world.turns.set('human-ws', { status: 'started', origin: { kind: 'human' } })
      world.anchors.set('human-ws', structuredClone(DEFAULT_ANCHOR))
      world.pendingHuman = true
      world.idle = false
      const createdAt = await byName.create_goal.execute(
        { objective: 'Wire the workspace coordinator', max_goal_rounds: 2 },
        {
          sessionId,
          inputId: 'human-ws',
          start: 1,
          request: 2,
          callId: 'ws-create',
          signal: new AbortController().signal,
        },
      )
      expect(createdAt.errorCode).toBeUndefined()
      const createdValue = JSON.parse(createdAt.content)
      expect(createdValue).toMatchObject({ activation: 'armed', goal: { phase: 'active', revision: 1 } })
      expect(world.dispatches).toHaveLength(0)
      await coordinator.wake()
      expect(world.dispatches).toHaveLength(0)
      world.pendingHuman = false
      world.idle = true
      // An idle observation cannot substitute for the authoring turn's receipt.
      await coordinator.wake()
      expect(world.dispatches).toHaveLength(0)
      expect((await store.state()).goal.roundsStarted).toBe(0)
      world.turns.set('human-ws', { status: 'completed', origin: { kind: 'human' } })
      await coordinator.wake()
      expect(world.dispatches).toHaveLength(1)
      expect(world.dispatches[0].origin).toEqual({
        kind: 'goal',
        goalId: createdValue.goal.id,
        revision: 1,
        round: 1,
      })
      // Durable ledger lived under the home goal-v3-runs root.
      expect((await stat(path.join(home, 'goal-v3-runs'))).isDirectory()).toBe(true)
      await coordinator.close()

      // Legacy schema-3 sessions cannot get a v3 coordinator.
      const legacyId = 'legacy-coordinator-session'
      const workKey = pathKey(ws.workspace)
      const workspaceKey = hash(workKey)
      await withResource(
        await ws.storage.createCommitLog(
          { root: ws.root, sessionId: legacyId },
          {
            header: {
              ...toolContextJournalHeader(legacyId),
              workspace: workKey,
              directoryId: ws.directoryId,
              promptVersion: 2,
            },
          },
        ),
        () => {},
      )
      let legacyBirth
      await withResource(await ws.location(legacyId).read(), async (log) => {
        expect(log.header().schema).toBe(3)
        legacyBirth = log.records()[0].digest
      })
      expect(workspaceKey).toHaveLength(64)
      await expect(
        ws.goalV3Coordinator(legacyId, legacyBirth, { host: createHost(world) }),
      ).rejects.toMatchObject({ code: 'GOAL_V3_SESSION_UNSUPPORTED' })
    } finally {
      await ws.close()
    }
  }, 20000)
})
