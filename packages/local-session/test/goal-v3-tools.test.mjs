import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { goalV3Tools as publicGoalV3Tools } from '@ih-neo/local-session'
import { DEFAULT_MAX_GOAL_ROUNDS } from '@ih-neo/session-goal'
import {
  CREATE_GOAL_DESCRIPTION,
  GET_GOAL_DESCRIPTION,
  GOAL_TOOL_COMMAND_DOMAIN,
  GOAL_V3_TOOL_NAMES,
  UPDATE_GOAL_DESCRIPTION,
  goalV3Tools,
  goalV3TurnControl,
} from '../src/goal-v3-tools.mjs'
import { sessionGoalV3 } from '../src/session-goal-v3.mjs'

const SESSION = 'goal-tool-session'
const BIRTH = 'b'.repeat(64)
const signal = new AbortController().signal
const human = Object.freeze({ kind: 'human' })
const host = Object.freeze({ kind: 'host', purpose: 'automation' })

function context(inputId, callId = 'call-1', extra = {}) {
  return { sessionId: SESSION, inputId, start: 1, request: 2, callId, signal, ...extra }
}

function expectedCommandId(action, inputId, callId, start = 1, request = 2) {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        GOAL_TOOL_COMMAND_DOMAIN,
        SESSION,
        inputId,
        start,
        request,
        callId,
        action,
      ]),
    )
    .digest('hex')
  return `goal-tool-${action}-${digest}`
}

function fakeActivation(initial = {}) {
  let state = initial.armed ? 'armed' : 'disarmed'
  let can = initial.canArm !== false
  let result = initial.result !== false
  let failure = initial.throws === true
  let canArmCalls = 0
  let activationCalls = 0
  const requests = []
  const port = {
    activation() {
      activationCalls++
      return state
    },
    canArm() {
      canArmCalls++
      return can
    },
    async arm(request) {
      requests.push(request)
      if (failure) throw new Error('coordinator arm failed')
      if (result) state = 'armed'
      return result
    },
  }
  return {
    port,
    requests,
    state: () => state,
    activationCalls: () => activationCalls,
    canArmCalls: () => canArmCalls,
    setArmed(value) {
      state = value ? 'armed' : 'disarmed'
    },
    setCanArm(value) {
      can = value
    },
    setResult(value) {
      result = value
    },
    setThrows(value) {
      failure = value
    },
  }
}

async function setup(options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-goal-tools-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const root = path.join(directory, 'goals-v3')
  const store = sessionGoalV3(neoCommitLog, root, SESSION, BIRTH, async () => {})
  const origins = new Map()
  let originLookups = 0
  const defaultOrigin = 'defaultOrigin' in options ? options.defaultOrigin : human
  const activation = 'activation' in options ? options.activation : fakeActivation()
  const control = options.allowGoalSuggestion && goalV3TurnControl({
    store, activation: activation.port,
    inputFor: inputId => ({ inputId, start: 1, status: 'started', origin: origins.get(inputId) ?? defaultOrigin }),
    allowGoalSuggestion: options.allowGoalSuggestion, canCreateGoal: options.canCreateGoal,
  })
  const tools = goalV3Tools({
    sessionId: SESSION,
    store, control,
    originFor: (inputId) => {
      originLookups++
      return origins.has(inputId) ? origins.get(inputId) : defaultOrigin
    },
    ...(activation ? { activation: activation.port } : {}),
    ...(options.canCreateGoal && { canCreateGoal: options.canCreateGoal }),
    ...(options.blockedAfterConsecutiveRounds !== undefined && {
      blockedAfterConsecutiveRounds: options.blockedAfterConsecutiveRounds,
    }),
  })
  const byName = Object.fromEntries(tools.map((tool) => [tool.definition.name, tool]))
  const run = async (name, args, ctx) => {
    const result = await byName[name].execute(args, ctx)
    let value
    try {
      value = JSON.parse(result.content)
    } catch {
      value = undefined
    }
    return { result, value }
  }
  return {
    directory,
    root,
    store, control,
    tools,
    byName,
    origins,
    activation,
    run,
    originLookups: () => originLookups,
  }
}

async function createGoal(f, ctx, args = {}) {
  const { result, value } = await f.run('create_goal', { objective: 'Test goal', ...args }, ctx)
  expect(result.errorCode).toBeUndefined()
  return value.goal
}

describe('goal v3 model-facing tools', () => {
  it('replaces once and clears once, leaving an unrelated successor untouched on replay', async () => {
    const f = await setup()
    const original = await createGoal(f, context('owner'), { max_goal_rounds: 4 })
    const change = context('owner', 'next')
    const args = { action: 'replace', goal_id: original.id, revision: 1, objective: '  Different task  ' }
    const successor = await f.run('update_goal', args, change)
    const id = expectedCommandId('replace', 'owner', 'next')
    expect(successor.value.goal).toMatchObject({ id, revision: 1, objective: 'Different task', maxGoalRounds: 4 })
    expect((await f.run('update_goal', args, change)).value.goal).toEqual(successor.value.goal)
    expect((await f.run('update_goal', { ...args, objective: 'Conflict' }, change)).result.errorCode)
      .toBe('GOAL_TOOL_COMMAND_CONFLICT')
    expect((await f.run('update_goal', { action: 'clear', goal_id: original.id, revision: 1 }, context('late'))).result.errorCode)
      .toBe('GOAL_TOOL_STALE_REVISION')
    expect((await f.store.state()).seq).toBe(2)
    const clear = context('owner', 'retire')
    const retire = { action: 'clear', goal_id: id, revision: 1 }
    expect((await f.run('update_goal', retire, clear)).value).toEqual({ goal: null })
    expect(await f.store.read()).toBeNull()
    await f.store.apply({ type: 'create', actor: 'user', commandId: 'independent', expected: null, objective: 'User request' })
    await f.run('update_goal', retire, clear)
    await f.run('update_goal', args, change)
    expect(await f.store.state()).toMatchObject({ seq: 4, goal: { ref: { id: 'independent', revision: 1 },
      objective: 'User request' } })
    expect(f.activation.requests).toHaveLength(1)
  })

  it.each(['edit', 'clear', 'replace'])('allows %s inside the authorized goal round only, without a new steer', async action => {
    const activation = fakeActivation()
    const applied = []
    activation.port.change = async (request, commit) => {
      const result = await commit()
      if (result.status === 'applied') applied.push(request.action)
      return result
    }
    const f = await setup({ activation, allowGoalSuggestion: () => true })
    const { id } = await createGoal(f, context('human'))
    const expected = (await f.store.read()).ref
    await f.store.apply({ type: 'admit-round', commandId: 'round', expected, actor: 'host' })
    const args = { action, goal_id: id, revision: 1, ...(action !== 'clear' && { objective: 'New objective' }) }
    const call = { name: 'update_goal', argumentsJson: JSON.stringify(args) }
    const ctx = context('lead', 'control', { liveAdmission: true })
    const owner = { kind: 'goal', goalId: id, revision: 1, round: 1 }
    for (const origin of [host, { kind: 'host', purpose: 'teammate' }, { ...owner, round: 2 }, { ...owner, revision: 2 }]) {
      f.origins.set('lead', origin)
      expect(await f.control.automatic(call, ctx)).toBeUndefined()
      expect((await f.run('update_goal', args, ctx)).result.errorCode).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    }
    f.origins.set('lead', owner)
    expect(await f.control.automatic(call, ctx)).toBe(action)
    if (action === 'edit')
      expect((await f.run('update_goal', { ...args, max_goal_rounds: 55 }, ctx)).result.errorCode)
        .toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    expect((await f.run('update_goal', args, ctx)).result.errorCode).toBeUndefined()
    expect(applied).toEqual([action])
    expect((await f.store.state()).seq).toBe(3)
  })

  it('binds the creation and completion exception to the live turn and rechecks it at commit', async () => {
    let eligible = true
    const f = await setup({ allowGoalSuggestion: () => eligible })
    const create = context('task', 'create', { liveAdmission: true })
    const complete = context('task', 'complete', { liveAdmission: true })
    const args = { objective: 'Test goal' }
    const call = (name, args) => ({ name, argumentsJson: JSON.stringify(args) })
    const start = call('create_goal', args)
    const done = { action: 'complete', goal_id: expectedCommandId('create', 'task', 'create'), revision: 1 }
    const end = call('update_goal', done)
    expect(await f.control.automatic(start, create)).toBeUndefined()
    f.control.offered('task', 1, 0)
    for (const change of [{ liveAdmission: false }, { inputId: 'other' }, { start: 9 }])
      expect(await f.control.automatic(start, { ...create, ...change })).toBeUndefined()
    expect(await f.control.automatic(end, complete)).toBeUndefined()
    expect(await f.control.automatic(start, create)).toBe('create')
    eligible = false
    expect((await f.run('create_goal', args, create)).result.errorCode).toBe('GOAL_TOOL_STALE_REVISION')
    expect((await f.store.state()).seq).toBe(0)
    eligible = true
    expect((await createGoal(f, { ...create })).id).toBe(done.goal_id)
    for (const change of [{ revision: 2 }, { goal_id: 'other' }, { action: 'edit' }, { action: 'resume' }])
      expect(await f.control.automatic(call('update_goal', { ...done, ...change }), complete)).toBeUndefined()
    expect(await f.control.automatic(end, { ...complete, inputId: 'other' })).toBeUndefined()
    expect(await f.control.automatic(end, complete)).toBe('complete')
    eligible = false
    expect((await f.run('update_goal', done, complete)).result.errorCode).toBe('GOAL_TOOL_STALE_REVISION')
    expect((await f.store.read()).status).toBe('active')
    eligible = true
    expect((await f.run('update_goal', done, { ...complete })).value.goal.phase).toBe('complete')
    f.activation.setArmed(false)
    expect(await f.control.automatic(start, create)).toBeUndefined()
    expect((await f.run('create_goal', args, { ...create, callId: 'again' })).result.errorCode)
      .toBe('GOAL_TOOL_STALE_REVISION')
  })

  it('does not derive same-turn ownership from a replayed creation', async () => {
    const f = await setup({ allowGoalSuggestion: () => true })
    const ctx = context('task', 'create', { liveAdmission: true })
    const created = await createGoal(f, ctx)
    f.control.offered('task', 1, 0)
    expect((await createGoal(f, ctx)).id).toBe(created.id)
    expect(await f.control.automatic({
      name: 'update_goal', argumentsJson: JSON.stringify({ action: 'complete', goal_id: created.id, revision: 1 }),
    }, { ...ctx, callId: 'complete' })).toBeUndefined()
    expect((await f.store.state()).seq).toBe(1)
  })

  it('requires the seen completed revision even without a prior clear', async () => {
    let seen
    const f = await setup({ canCreateGoal: (inputId, seq, ref) =>
      inputId === 'fresh' && seen?.id === ref?.id && seen?.revision === ref?.revision })
    await createGoal(f, context('old'))
    const done = await f.store.apply({
      type: 'complete', actor: 'user', commandId: 'complete', expected: (await f.store.read()).ref,
    })
    seen = done.goal.ref
    const late = await f.run('create_goal', { objective: 'Stale' }, context('old', 'another'))
    expect(late.result.errorCode).toBe('GOAL_TOOL_STALE_REVISION')
    expect((await createGoal(f, context('fresh'))).phase).toBe('active')
  })

  it('rejects a delayed first create after clear and keeps recorded commands idempotent', async () => {
    const checks = []
    const seen = new Map([['old-turn', 0], ['fresh', 2], ['other-turn', 2]])
    const f = await setup({ canCreateGoal: (id, afterClearSeq) => {
      checks.push([id, afterClearSeq])
      return seen.get(id) === afterClearSeq
    } })
    const original = context('old-turn')
    await createGoal(f, original)
    expect(checks).toEqual([])
    const clear = async commandId => f.store.apply({
      type: 'clear', actor: 'user', commandId, expected: (await f.store.read()).ref,
    })
    await clear('remove-first')
    const replay = await f.run('create_goal', { objective: 'Test goal' }, original)
    expect(replay.result.errorCode).toBeUndefined()
    expect(replay.value).toEqual({ goal: null })
    expect(checks).toEqual([])
    const late = await f.run('create_goal', { objective: 'Stale' }, context('old-turn', 'late-first-call'))
    expect(late.result.errorCode).toBe('GOAL_TOOL_STALE_REVISION')
    expect(await f.store.lookup(expectedCommandId('create', 'old-turn', 'late-first-call'))).toBeNull()
    expect(await f.store.state()).toMatchObject({ seq: 2, goal: null })
    expect(f.activation.requests).toHaveLength(1)
    const fresh = await createGoal(f, context('fresh'))
    expect((await f.store.read()).ref.id).toBe(fresh.id)
    await clear('remove-second')
    const stale = await f.run('create_goal', { objective: 'Stale again' }, context('other-turn'))
    expect(stale.result.errorCode).toBe('GOAL_TOOL_STALE_REVISION')
    expect(checks).toEqual([['old-turn', 2], ['fresh', 2], ['other-turn', 4]])
    expect(await f.store.state()).toMatchObject({ seq: 4, goal: null })
    expect(f.activation.requests).toHaveLength(2)
  })

  it('requires submission evidence for a first create after clear, even when the host hook is missing', async () => {
    const f = await setup()
    await createGoal(f, context('initial'))
    await f.store.apply({ type: 'clear', actor: 'user', commandId: 'remove', expected: (await f.store.read()).ref })
    const late = await f.run('create_goal', { objective: 'Stale' }, context('late'))
    expect(late.result.errorCode).toBe('GOAL_TOOL_STALE_REVISION')
    expect(await f.store.state()).toMatchObject({ seq: 2, goal: null })
    expect(f.activation.requests).toHaveLength(1)
  })

  it('requires the submitting turn to have seen the completed successor after clear', async () => {
    const snapshots = new Map()
    const checks = []
    const f = await setup({ canCreateGoal: (id, seq, current) => {
      checks.push([id, seq, current])
      const ref = snapshots.get(id)
      return !!ref && current?.id === ref.id && current?.revision === ref.revision
    } })
    const create = commandId => f.store.apply({
      type: 'create', actor: 'user', commandId, objective: 'Test goal', expected: null,
    })
    const a = (await create('A')).goal.ref
    snapshots.set('old-turn', a)
    await f.store.apply({ type: 'clear', actor: 'user', commandId: 'remove-A', expected: a })
    const b = (await create('B')).goal.ref
    snapshots.set('before-finish', b)
    const done = await f.store.apply({ type: 'complete', actor: 'user', commandId: 'done-B', expected: b })
    snapshots.set('fresh', done.goal.ref)
    for (const id of ['old-turn', 'before-finish']) {
      const stale = await f.run('create_goal', { objective: 'Stale' }, context(id))
      expect(stale.result.errorCode).toBe('GOAL_TOOL_STALE_REVISION')
      expect(await f.store.lookup(expectedCommandId('create', id, 'call-1'))).toBeNull()
      expect(await f.store.state()).toMatchObject({ seq: 4, goal: done.goal })
    }
    expect(f.activation.requests).toHaveLength(0)
    const c = await createGoal(f, context('fresh'))
    expect(checks).toEqual(['old-turn', 'before-finish', 'fresh'].map(id => [id, 2, done.goal.ref]))
    expect(await f.store.state()).toMatchObject({ seq: 5, goal: { ref: { id: c.id } } })
    expect(f.activation.requests).toHaveLength(1)
  })

  it('publishes the three DSH-shaped ordinary non-deferred tools and validates the factory', () => {
    expect(publicGoalV3Tools).toBe(goalV3Tools)
    expect(GOAL_V3_TOOL_NAMES).toEqual(['get_goal', 'create_goal', 'update_goal'])
    const store = {
      state: async () => ({ goal: null }),
      command: async () => null,
    }
    const tools = goalV3Tools({ sessionId: 'session', store, originFor: () => undefined })
    expect(Object.isFrozen(tools)).toBe(true)
    expect(tools.map((tool) => tool.definition.name)).toEqual([
      'get_goal',
      'create_goal',
      'update_goal',
    ])
    const [getGoal, createGoalTool, updateGoal] = tools
    expect(getGoal.definition.description).toBe(GET_GOAL_DESCRIPTION)
    expect(createGoalTool.definition.description).toBe(CREATE_GOAL_DESCRIPTION)
    expect(updateGoal.definition.description).toBe(UPDATE_GOAL_DESCRIPTION)
    expect(GET_GOAL_DESCRIPTION).toBe(
      'Read the current session goal. Returns {goal: null} if absent. Otherwise read goal.phase for status. ' +
      'For update_goal pass goal_id: goal.id and revision: goal.revision.',
    )
    expect(CREATE_GOAL_DESCRIPTION).toBe(
      'Create a persisted goal that keeps this session working across automatic continuation rounds. ' +
        'Use for new, sustained work requested directly by the user. Skip single steps and existing or resumed work. ' +
        'Leave automatic rounds unlimited unless the user explicitly sets a limit.',
    )
    expect(UPDATE_GOAL_DESCRIPTION).toContain('during automatic work')
    expect(UPDATE_GOAL_DESCRIPTION).toContain('replace it with a distinct successor')
    expect(UPDATE_GOAL_DESCRIPTION).toContain('clear an obsolete goal')
    expect(UPDATE_GOAL_DESCRIPTION).toContain('Complete only after verifying every requirement.')
    expect(getGoal.definition.inputSchema).toEqual({ type: 'object', properties: {} })
    expect(createGoalTool.definition.inputSchema).toEqual({
      type: 'object',
      properties: {
        objective: {
          type: 'string',
          description: 'The concrete completion objective inferred from the direct human request.',
        },
        max_goal_rounds: {
          type: 'number',
          description: 'Omit unless the user explicitly requested a positive integer round limit. Use 0 if the schema requires a value and no limit was requested.',
        },
      },
      required: ['objective'],
    })
    expect(updateGoal.definition.inputSchema).toEqual({
      type: 'object',
      properties: {
        goal_id: { type: 'string', description: 'Exact goal.id returned by get_goal.' },
        revision: { type: 'number', description: 'Exact goal.revision returned by get_goal.' },
        action: {
          type: 'string',
          enum: ['edit', 'replace', 'clear', 'pause', 'resume', 'complete', 'blocked'],
          description:
            'edit keeps the goal and its progress. replace starts a different goal. clear removes the goal without marking it complete. ' +
            'These actions also work in this goal’s automatic round. pause and resume require a direct user turn.',
        },
        objective: { type: 'string', description: 'Full updated objective for edit or replace, including all remaining constraints.' },
        max_goal_rounds: {
          type: 'number',
          description: 'For edit only. Use a positive integer only when the user explicitly changes the limit. Omit or use 0 to keep the current setting.',
        },
        blocked_reason: {
          type: 'string',
          description:
            'Required only with action blocked: the concrete condition that persisted across rounds and blocks progress.',
        },
      },
      required: ['goal_id', 'revision', 'action'],
    })
    for (const tool of tools) {
      expect(tool.requiresLiveAdmission).toBe(true)
      expect(tool.deferred).not.toBe(true)
    }
    expect(getGoal.effect).toBe('read')
    expect(createGoalTool.effect).toBe('write')
    expect(updateGoal.effect).toBe('write')

    expect(() => goalV3Tools()).toThrow(TypeError)
    expect(() => goalV3Tools({ sessionId: '', store, originFor: () => undefined })).toThrow(TypeError)
    expect(() => goalV3Tools({ sessionId: 'session', store: {}, originFor: () => undefined })).toThrow(
      TypeError,
    )
    expect(() => goalV3Tools({ sessionId: 'session', store })).toThrow(TypeError)
    expect(() =>
      goalV3Tools({
        sessionId: 'session',
        store,
        originFor: () => undefined,
        activation: { activation: () => 'disarmed' },
      }),
    ).toThrow(TypeError)
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() =>
        goalV3Tools({
          sessionId: 'session',
          store,
          originFor: () => undefined,
          blockedAfterConsecutiveRounds: invalid,
        }),
      ).toThrow(TypeError)
    }
  })

  it('get_goal is side-effect free, takes no arguments, ignores origin, and reports compact canonical state', async () => {
    const f = await setup({ defaultOrigin: undefined })
    const empty = await f.run('get_goal', {}, context('input-empty', 'call-empty'))
    expect(empty.result).toEqual({ content: '{"goal":null}' })
    expect(empty.value).toEqual({ goal: null })
    expect(f.originLookups()).toBe(0)

    const created = await f.store.apply({
      type: 'create',
      commandId: 'seed-goal',
      actor: 'user',
      expected: null,
      objective: 'Ship neutral goal',
      maxGoalRounds: 4,
      budgetTokens: 500,
    })
    f.activation.setArmed(true)
    const activeCtx = context('input-get', 'call-get')
    f.origins.set(activeCtx.inputId, host)
    const active = await f.run('get_goal', {}, activeCtx)
    expect(active.result.errorCode).toBeUndefined()
    expect(active.value).toEqual({
      goal: {
        id: 'seed-goal',
        revision: 1,
        objective: 'Ship neutral goal',
        phase: 'active',
        roundsStarted: 0,
        maxGoalRounds: 4,
      },
      activation: 'armed',
    })
    expect(active.result.content).toBe(JSON.stringify(active.value))
    expect(active.result.content).not.toMatch(
      /budget|usedTokens|remainingTokens|completion|roundsClosed|openRound|"status"|"ref"/,
    )
    expect(f.originLookups()).toBe(0)

    expect((await f.run('get_goal', { objective: 'ignored' }, context('input-bad'))).result).toMatchObject({
      errorCode: 'GOAL_TOOL_INVALID_GET',
      content: 'get_goal takes no arguments.',
    })
    expect((await f.run('get_goal', null, context('input-null'))).result.errorCode).toBe(
      'GOAL_TOOL_INVALID_GET',
    )

    await f.store.apply({
      type: 'blocked',
      commandId: 'seed-block',
      actor: 'model',
      expected: created.goal.ref,
      reason: { code: 'model-reported', message: 'Waiting for user decision' },
    })
    const blocked = await f.run('get_goal', {}, context('input-get-blocked', 'call-get-blocked'))
    expect(blocked.value).toEqual({
      goal: {
        id: 'seed-goal',
        revision: 2,
        objective: 'Ship neutral goal',
        phase: 'blocked',
        roundsStarted: 0,
        maxGoalRounds: 4,
        blockedReason: { code: 'model-reported', message: 'Waiting for user decision' },
      },
      activation: 'disarmed',
    })
    expect((await f.store.state()).seq).toBe(2)
  })

  it('direct human create_goal writes durable v3 state and returns armed only after coordinator acceptance', async () => {
    const f = await setup()
    const callCtx = context('input-create', 'call-create')
    const { result, value } = await f.run(
      'create_goal',
      { objective: '  Ship goal tools  ', max_goal_rounds: 4 },
      callCtx,
    )
    expect(result.errorCode).toBeUndefined()
    expect(value).toEqual({
      goal: {
        id: expect.stringMatching(/^goal-tool-create-[0-9a-f]{64}$/),
        revision: 1,
        objective: 'Ship goal tools',
        phase: 'active',
        roundsStarted: 0,
        maxGoalRounds: 4,
      },
      activation: 'armed',
    })
    const goalId = value.goal.id
    const commandId = expectedCommandId('create', 'input-create', 'call-create')
    expect(goalId).toBe(commandId)
    const state = await f.store.state()
    expect(state.seq).toBe(1)
    expect(state.goal).toMatchObject({
      ref: { sessionId: SESSION, id: goalId, revision: 1 },
      objective: 'Ship goal tools',
      status: 'active',
      roundsStarted: 0,
      roundsClosed: 0,
      openRound: null,
      maxGoalRounds: 4,
      budgetTokens: null,
      usedTokens: 0,
    })
    expect(state.goal).not.toHaveProperty('completion')
    expect(state.goal).not.toHaveProperty('blockedReason')
    expect(await f.store.lookup(commandId)).toEqual({
      type: 'create',
      commandId,
      actor: 'user',
      expected: null,
      objective: 'Ship goal tools',
      maxGoalRounds: 4,
    })
    expect(f.activation.requests).toHaveLength(1)
    expect(f.activation.requests[0]).toEqual({
      sessionId: SESSION,
      goalId,
      revision: 1,
      action: 'create',
      commandId,
      origin: { kind: 'human' },
      inputId: 'input-create',
      start: 1,
      request: 2,
      callId: 'call-create',
    })
    expect(Object.isFrozen(f.activation.requests[0])).toBe(true)
    // The token budget is host/user-only; the tool cannot attach it.
    const stored = await f.store.lookup(commandId)
    expect(stored).not.toHaveProperty('budgetTokens')
  })

  it('defaults to unlimited rounds and requires direct human authority', async () => {
    const f = await setup({ defaultOrigin: undefined })
    const args = { objective: 'Default cap goal' }
    const missing = await f.run('create_goal', args, context('input-missing', 'call-missing'))
    expect(missing.result.errorCode).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    expect((await f.store.state()).seq).toBe(0)
    expect(await readdir(f.directory)).toEqual([])

    const hostCtx = context('input-host', 'call-host')
    f.origins.set(hostCtx.inputId, host)
    expect((await f.run('create_goal', args, hostCtx)).result.errorCode).toBe(
      'GOAL_TOOL_AUTHORITY_REQUIRED',
    )
    const badOriginCtx = context('input-bad-origin', 'call-bad-origin')
    f.origins.set('input-bad-origin', { kind: 'goal', goalId: 'x', revision: 0, round: 1 })
    expect((await f.run('create_goal', args, badOriginCtx)).result.errorCode).toBe(
      'GOAL_TOOL_AUTHORITY_REQUIRED',
    )
    const goalOriginCtx = context('input-goal-origin', 'call-goal-origin')
    f.origins.set('input-goal-origin', { kind: 'goal', goalId: 'x', revision: 1, round: 1 })
    expect((await f.run('create_goal', args, goalOriginCtx)).result.errorCode).toBe(
      'GOAL_TOOL_AUTHORITY_REQUIRED',
    )
    expect((await f.store.state()).seq).toBe(0)
    expect(f.activation.requests).toHaveLength(0)

    const humanCtx = context('input-human', 'call-human')
    f.origins.set(humanCtx.inputId, human)
    const created = await f.run('create_goal', args, humanCtx)
    expect(created.result.errorCode).toBeUndefined()
    expect(created.value.goal.maxGoalRounds).toBeNull()
    expect(created.value.goal.maxGoalRounds).toBe(DEFAULT_MAX_GOAL_ROUNDS)
    expect(created.value.activation).toBe('armed')
    expect(f.activation.requests).toHaveLength(1)

    const invalidCases = [
      { objective: 'x', actor: 'user' },
      { objective: 'x', commandId: 'model-chosen' },
      { objective: 'x', budgetTokens: 100 },
      { objective: '   ' },
      { objective: 42 },
      { objective: 'x', max_goal_rounds: -1 },
      { objective: 'x', max_goal_rounds: 1.5 },
      { objective: 'x', max_goal_rounds: '2' },
      { objective: 'x', max_goal_rounds: null },
    ]
    for (const [index, bad] of invalidCases.entries()) {
      const out = await f.run(
        'create_goal',
        bad,
        context(`input-invalid-${index}`, `call-invalid-${index}`),
      )
      expect(out.result.errorCode).toBe('GOAL_TOOL_INVALID_CREATE')
    }
    f.origins.set('input-second', human)
    const second = await f.run(
      'create_goal',
      { objective: 'Second active goal' },
      context('input-second', 'call-second'),
    )
    expect(second.result.errorCode).toBe('GOAL_TOOL_GOAL_EXISTS')
    expect((await f.store.state()).seq).toBe(1)
    expect(f.activation.requests).toHaveLength(1)
  })

  it('treats a strict schema zero as an omitted create limit and keeps the stored value null', async () => {
    const f = await setup()
    const ctx = context('strict-schema')
    const goal = await createGoal(f, ctx, { max_goal_rounds: 0 })
    expect(goal.maxGoalRounds).toBeNull()
    expect(await f.store.lookup(goal.id)).toMatchObject({ maxGoalRounds: null })
    expect(await createGoal(f, ctx)).toEqual(goal)
    expect(await f.store.state()).toMatchObject({
      seq: 1, budget: { budgetTokens: null }, rounds: { remaining: null, canAdmit: true },
    })
  })

  it.each([256, 3])('does not re-arm a previous capped create on an omitted-limit retry (%s)', async maxGoalRounds => {
    const f = await setup()
    const ctx = context('previous')
    const commandId = expectedCommandId('create', ctx.inputId, ctx.callId)
    const args = { objective: 'Original' }
    await f.store.apply({ type: 'create', commandId, actor: 'user', expected: null, ...args, maxGoalRounds })
    const retry = await f.run('create_goal', args, ctx)
    if (maxGoalRounds === 256) {
      expect(retry.result.errorCode).toBeUndefined()
      expect(retry.value).toMatchObject({ goal: { id: commandId, maxGoalRounds }, activation: 'disarmed' })
    } else expect(retry.result.errorCode).toBe('GOAL_TOOL_COMMAND_CONFLICT')
    const changed = await f.run('create_goal', { ...args, max_goal_rounds: 0 }, ctx)
    expect(changed.result.errorCode).toBe('GOAL_TOOL_COMMAND_CONFLICT')
    expect(f.activation.requests).toEqual([])
    expect(await f.store.state()).toMatchObject({ seq: 1, goal: { maxGoalRounds } })
  })

  it('create_goal fails GOAL_ACTIVATION_UNAVAILABLE before writing when no coordinator can arm', async () => {
    const noPort = await setup({ activation: null, defaultOrigin: human })
    const refused = await noPort.run(
      'create_goal',
      { objective: 'No coordinator' },
      context('input-no-port', 'call-no-port'),
    )
    expect(refused.result.errorCode).toBe('GOAL_ACTIVATION_UNAVAILABLE')
    expect(refused.result.content).toMatch(/Nothing was recorded/)
    expect((await noPort.store.state()).seq).toBe(0)
    expect((await noPort.store.state()).goal).toBeNull()
    expect(await readdir(noPort.directory)).toEqual([])
    // Without a port an already durable goal honestly reports disarmed.
    await noPort.store.apply({
      type: 'create',
      commandId: 'seed-without-port',
      actor: 'user',
      expected: null,
      objective: 'Seeded goal',
    })
    const observed = await noPort.run('get_goal', {}, context('input-get-no-port', 'call-get'))
    expect(observed.value.goal.phase).toBe('active')
    expect(observed.value.activation).toBe('disarmed')

    const notReady = await setup()
    notReady.activation.setCanArm(false)
    const unavailable = await notReady.run(
      'create_goal',
      { objective: 'Not ready' },
      context('input-not-ready', 'call-not-ready'),
    )
    expect(unavailable.result.errorCode).toBe('GOAL_ACTIVATION_UNAVAILABLE')
    expect((await notReady.store.state()).seq).toBe(0)
    expect(notReady.activation.requests).toHaveLength(0)
    expect(notReady.activation.canArmCalls()).toBeGreaterThanOrEqual(1)
  })

  it('leaves durable create state on arm failure, reports disarmed honestly, and re-arms on exact retry', async () => {
    const f = await setup()
    f.activation.setResult(false)
    const ctx = context('input-arm-fail', 'call-arm-fail')
    const failed = await f.run('create_goal', { objective: 'Arm failure goal' }, ctx)
    expect(failed.result.errorCode).toBe('GOAL_TOOL_ACTIVATION_FAILED')
    expect(failed.value.goal).toMatchObject({
      revision: 1,
      objective: 'Arm failure goal',
      phase: 'active',
      roundsStarted: 0,
      maxGoalRounds: null,
    })
    expect(failed.value.activation).toBe('disarmed')
    const goalId = failed.value.goal.id
    expect((await f.store.state()).seq).toBe(1)
    expect((await f.store.state()).goal.ref.id).toBe(goalId)
    expect(f.activation.requests).toHaveLength(1)
    expect(f.activation.requests[0]).toMatchObject({ goalId, revision: 1, action: 'create' })
    const read = await f.run('get_goal', {}, context('input-read-arm-fail', 'call-read'))
    expect(read.value.goal.phase).toBe('active')
    expect(read.value.activation).toBe('disarmed')

    f.activation.setResult(true)
    const retried = await f.run('create_goal', { objective: 'Arm failure goal' }, ctx)
    expect(retried.result.errorCode).toBeUndefined()
    expect(retried.value.goal.id).toBe(goalId)
    expect(retried.value.goal.revision).toBe(1)
    expect(retried.value.activation).toBe('armed')
    expect((await f.store.state()).seq).toBe(1)
    expect(f.activation.requests).toHaveLength(2)
    expect(f.activation.requests[1].commandId).toBe(f.activation.requests[0].commandId)

    const throwing = await setup()
    throwing.activation.setThrows(true)
    const throwCtx = context('input-arm-throw', 'call-arm-throw')
    const thrown = await throwing.run('create_goal', { objective: 'Throwing arm' }, throwCtx)
    expect(thrown.result.errorCode).toBe('GOAL_TOOL_ACTIVATION_FAILED')
    expect(thrown.value.activation).toBe('disarmed')
    expect((await throwing.store.state()).seq).toBe(1)
    throwing.activation.setThrows(false)
    const recovered = await throwing.run('create_goal', { objective: 'Throwing arm' }, throwCtx)
    expect(recovered.result.errorCode).toBeUndefined()
    expect(recovered.value.activation).toBe('armed')
    expect((await throwing.store.state()).seq).toBe(1)
  })

  it('rejects model-supplied actor, command IDs, evidence, or budget and derives command IDs from the call coordinate', async () => {
    const f = await setup()
    const createCtx = context('input-auth-create', 'call-auth-create')
    const goal = await createGoal(f, createCtx, { objective: 'Original objective', max_goal_rounds: 6 })
    const id = goal.id
    const revision = goal.revision

    const rejected = [
      { goal_id: id, revision, action: 'edit', objective: 'Hijack', actor: 'user' },
      { goal_id: id, revision, action: 'edit', objective: 'Hijack', commandId: 'model-chosen' },
      { goal_id: id, revision, action: 'edit', objective: 'Hijack', command_id: 'model-chosen' },
      { goal_id: id, revision, action: 'edit', objective: 'Hijack', expected: { id, revision } },
      { goal_id: id, revision, action: 'edit', objective: 'Hijack', budgetTokens: 1 },
      { goal_id: id, revision, action: 'edit', objective: 'Hijack', evidence: ['proof'] },
      { goal_id: id, revision, action: 'complete', evidence: ['proof'] },
      { goal_id: id, revision, action: 'complete', actor: 'host' },
      { goal_id: id, revision, action: 'blocked', blocked_reason: 'reason', actor: 'host' },
    ]
    for (const [index, args] of rejected.entries()) {
      const out = await f.run(
        'update_goal',
        args,
        context(`input-extras-${index}`, `call-extras-${index}`),
      )
      expect(out.result.errorCode).toBe('GOAL_TOOL_INVALID_UPDATE')
    }
    expect((await f.store.state()).seq).toBe(1)
    expect((await f.store.state()).goal.ref).toMatchObject({ id, revision: 1 })
    expect(f.activation.requests).toHaveLength(1)

    const editCtx = context('input-edit-derived', 'call-edit-derived')
    const edited = await f.run(
      'update_goal',
      { goal_id: id, revision: 1, action: 'edit', objective: 'Edited' },
      editCtx,
    )
    expect(edited.result.errorCode).toBeUndefined()
    const derived = expectedCommandId('edit', 'input-edit-derived', 'call-edit-derived')
    expect(await f.store.lookup('model-chosen')).toBeNull()
    expect(await f.store.lookup(derived)).toEqual({
      type: 'edit',
      commandId: derived,
      actor: 'model',
      expected: { sessionId: SESSION, id, revision: 1 },
      objective: 'Edited',
    })
    expect((await f.store.state()).seq).toBe(2)
    expect(f.activation.requests).toHaveLength(1)
  })

  it('replays deterministic retries without appending, rejects reused arguments, and never overwrites later state', async () => {
    const f = await setup()
    const createCtx = context('input-retry-create', 'call-retry-create')
    const first = await f.run(
      'create_goal',
      { objective: 'Original', max_goal_rounds: 8 },
      createCtx,
    )
    expect(first.result.errorCode).toBeUndefined()
    const id = first.value.goal.id
    const createCommandId = expectedCommandId(
      'create',
      'input-retry-create',
      'call-retry-create',
    )
    expect(f.activation.requests).toHaveLength(1)

    const retry = await f.run(
      'create_goal',
      { objective: 'Original', max_goal_rounds: 8 },
      createCtx,
    )
    expect(retry.result.errorCode).toBeUndefined()
    expect(retry.value.goal).toEqual(first.value.goal)
    expect(retry.value.activation).toBe('armed')
    expect((await f.store.state()).seq).toBe(1)
    expect(f.activation.requests).toHaveLength(2)

    const changed = await f.run(
      'create_goal',
      { objective: 'Changed', max_goal_rounds: 8 },
      createCtx,
    )
    expect(changed.result.errorCode).toBe('GOAL_TOOL_COMMAND_CONFLICT')
    const changedCap = await f.run(
      'create_goal',
      { objective: 'Original', max_goal_rounds: 9 },
      createCtx,
    )
    expect(changedCap.result.errorCode).toBe('GOAL_TOOL_COMMAND_CONFLICT')
    expect((await f.store.state()).seq).toBe(1)
    expect((await f.store.state()).goal.objective).toBe('Original')
    expect(f.activation.requests).toHaveLength(2)

    const editCtx = context('input-retry-edit', 'call-retry-edit')
    const editArgs = { goal_id: id, revision: 1, action: 'edit', objective: 'Edited' }
    const edited = await f.run('update_goal', editArgs, editCtx)
    expect(edited.result.errorCode).toBeUndefined()
    expect(edited.value.goal.revision).toBe(2)
    expect(edited.value.activation).toBe('armed')
    // edit does not re-arm; it only observes the coordinator port.
    expect(f.activation.requests).toHaveLength(2)
    expect((await f.store.state()).seq).toBe(2)

    const editRetry = await f.run('update_goal', editArgs, editCtx)
    expect(editRetry.result.errorCode).toBeUndefined()
    expect(editRetry.value.goal.revision).toBe(2)
    expect(editRetry.value.goal.objective).toBe('Edited')
    expect((await f.store.state()).seq).toBe(2)
    expect(f.activation.requests).toHaveLength(2)

    const editConflict = await f.run(
      'update_goal',
      { ...editArgs, objective: 'Other' },
      editCtx,
    )
    expect(editConflict.result.errorCode).toBe('GOAL_TOOL_COMMAND_CONFLICT')
    expect((await f.store.state()).seq).toBe(2)
    expect((await f.store.state()).goal.objective).toBe('Edited')

    // Replaying the original create after a later edit returns current state,
    // writes nothing, and re-arms the same still-active goal.
    const replayCreate = await f.run(
      'create_goal',
      { objective: 'Original', max_goal_rounds: 8 },
      createCtx,
    )
    expect(replayCreate.result.errorCode).toBeUndefined()
    expect(replayCreate.value.goal).toMatchObject({
      id,
      revision: 2,
      objective: 'Edited',
      phase: 'active',
    })
    expect(replayCreate.value.activation).toBe('armed')
    expect((await f.store.state()).seq).toBe(2)
    // The replay belongs to revision 1. It cannot newly activate revision 2.
    expect(f.activation.requests).toHaveLength(2)
    expect(await f.store.lookup(createCommandId)).toMatchObject({
      type: 'create',
      objective: 'Original',
      expected: null,
    })
  })

  it('edits, pauses, completes, and replaces goals with exact refs while stale refs are rejected without overwrite', async () => {
    const f = await setup()
    const id = (
      await createGoal(f, context('input-flow-create', 'call-flow-create'), {
        objective: 'Initial',
        max_goal_rounds: 5,
      })
    ).id
    expect(f.activation.requests).toHaveLength(1)

    const staleCtx = context('input-flow-stale', 'call-flow-stale')
    const stale = await f.run(
      'update_goal',
      { goal_id: id, revision: 2, action: 'edit', objective: 'Stale' },
      staleCtx,
    )
    expect(stale.result.errorCode).toBe('GOAL_TOOL_STALE_REVISION')
    expect(stale.result.content).toContain(`"${id}" revision 1`)
    const wrongId = await f.run(
      'update_goal',
      { goal_id: 'some-other-goal', revision: 1, action: 'edit', objective: 'Stale' },
      context('input-flow-wrong-id', 'call-flow-wrong-id'),
    )
    expect(wrongId.result.errorCode).toBe('GOAL_TOOL_STALE_REVISION')
    expect(wrongId.result.content).toContain(`"${id}" revision 1`)
    const invalidRefs = [
      { goal_id: '', revision: 1, action: 'edit', objective: 'x' },
      { goal_id: ` ${id} `, revision: 1, action: 'edit', objective: 'x' },
      { goal_id: id, revision: 0, action: 'edit', objective: 'x' },
      { goal_id: id, revision: 1.5, action: 'edit', objective: 'x' },
      { goal_id: id, revision: 1, action: 'clear', objective: 'unrelated' },
      { goal_id: id, revision: 1, action: 'replace' },
      { goal_id: id, revision: 1, action: 'replace', objective: '  ' },
      { goal_id: id, revision: 1, action: 'replace', objective: 'valid', max_goal_rounds: 8 },
    ]
    for (const [index, args] of invalidRefs.entries()) {
      const out = await f.run(
        'update_goal',
        args,
        context(`input-flow-invalid-${index}`, `call-flow-invalid-${index}`),
      )
      expect(out.result.errorCode).toBe('GOAL_TOOL_INVALID_UPDATE')
    }
    expect((await f.store.state()).seq).toBe(1)
    expect((await f.store.state()).goal).toMatchObject({ objective: 'Initial', ref: { revision: 1 } })

    const editCtx = context('input-flow-edit', 'call-flow-edit')
    const edit = await f.run(
      'update_goal',
      { goal_id: id, revision: 1, action: 'edit', objective: '  Refined  ', max_goal_rounds: 6 },
      editCtx,
    )
    expect(edit.result.errorCode).toBeUndefined()
    expect(edit.value).toEqual({
      goal: {
        id,
        revision: 2,
        objective: 'Refined',
        phase: 'active',
        roundsStarted: 0,
        maxGoalRounds: 6,
      },
      activation: 'armed',
    })
    const editCommandId = expectedCommandId('edit', 'input-flow-edit', 'call-flow-edit')
    expect(await f.store.lookup(editCommandId)).toEqual({
      type: 'edit',
      commandId: editCommandId,
      actor: 'user',
      expected: { sessionId: SESSION, id, revision: 1 },
      objective: 'Refined',
      maxGoalRounds: 6,
    })
    expect(f.activation.requests).toHaveLength(1)

    const pauseCtx = context('input-flow-pause', 'call-flow-pause')
    const paused = await f.run(
      'update_goal',
      { goal_id: id, revision: 2, action: 'pause' },
      pauseCtx,
    )
    expect(paused.result.errorCode).toBeUndefined()
    expect(paused.value.goal).toMatchObject({ revision: 3, phase: 'paused', objective: 'Refined' })
    expect(paused.value.activation).toBe('disarmed')
    const pauseCommandId = expectedCommandId('pause', 'input-flow-pause', 'call-flow-pause')
    expect(await f.store.lookup(pauseCommandId)).toEqual({
      type: 'pause',
      commandId: pauseCommandId,
      actor: 'user',
      expected: { sessionId: SESSION, id, revision: 2 },
    })

    const pausedResume = await f.run(
      'update_goal',
      { goal_id: id, revision: 3, action: 'resume' },
      context('input-flow-resume-paused', 'call-flow-resume-paused'),
    )
    expect(pausedResume.result.errorCode).toBe('GOAL_TOOL_RESUME_PAUSED')
    expect((await f.store.state()).seq).toBe(3)
    expect((await f.store.state()).goal).toMatchObject({ status: 'paused', ref: { revision: 3 } })

    const completeCtx = context('input-flow-complete', 'call-flow-complete')
    const completed = await f.run(
      'update_goal',
      { goal_id: id, revision: 3, action: 'complete' },
      completeCtx,
    )
    expect(completed.result.errorCode).toBeUndefined()
    expect(completed.value.goal).toMatchObject({ revision: 4, phase: 'complete' })
    expect(completed.value.activation).toBe('disarmed')
    const completeCommandId = expectedCommandId(
      'complete',
      'input-flow-complete',
      'call-flow-complete',
    )
    const completeCommand = await f.store.lookup(completeCommandId)
    expect(completeCommand).toEqual({
      type: 'complete',
      commandId: completeCommandId,
      actor: 'model',
      expected: { sessionId: SESSION, id, revision: 3 },
    })
    expect(completeCommand).not.toHaveProperty('evidence')
    expect((await f.store.state()).goal.completion).toEqual({
      actor: 'model',
      evidence: [],
      revision: 4,
    })
    // Direct human completion is recorded as the model tool's terminal report,
    // never as a fabricated host/user completion.
    expect(f.activation.requests).toHaveLength(1)

    const nextCtx = context('input-flow-next', 'call-flow-next')
    const next = await f.run(
      'create_goal',
      { objective: 'Next goal', max_goal_rounds: 3 },
      nextCtx,
    )
    expect(next.result.errorCode).toBeUndefined()
    expect(next.value.goal.id).not.toBe(id)
    expect(next.value.goal).toMatchObject({
      revision: 1,
      objective: 'Next goal',
      phase: 'active',
      maxGoalRounds: 3,
    })
    expect(next.value.activation).toBe('armed')
    const nextCommandId = expectedCommandId('create', 'input-flow-next', 'call-flow-next')
    expect(await f.store.lookup(nextCommandId)).toMatchObject({
      type: 'create',
      actor: 'user',
      expected: { sessionId: SESSION, id, revision: 4 },
      objective: 'Next goal',
      maxGoalRounds: 3,
    })
    expect(f.activation.requests).toHaveLength(2)
  })

  it('rejects model resume of durable paused goals even without a port, and only direct humans may pause or resume', async () => {
    const f = await setup()
    const createCtx = context('input-paused-create', 'call-paused-create')
    const id = (await createGoal(f, createCtx)).id
    const paused = await f.run(
      'update_goal',
      { goal_id: id, revision: 1, action: 'pause' },
      context('input-paused-pause', 'call-paused-pause'),
    )
    expect(paused.value.goal.phase).toBe('paused')
    expect(paused.value.activation).toBe('disarmed')
    expect(f.activation.requests).toHaveLength(1)

    const pausedResume = await f.run(
      'update_goal',
      { goal_id: id, revision: 2, action: 'resume' },
      context('input-paused-resume', 'call-paused-resume'),
    )
    expect(pausedResume.result.errorCode).toBe('GOAL_TOOL_RESUME_PAUSED')
    expect(pausedResume.result.content).toMatch(/user must resume/i)
    expect((await f.store.state()).seq).toBe(2)
    expect((await f.store.state()).goal).toMatchObject({ status: 'paused', ref: { revision: 2 } })
    expect(f.activation.requests).toHaveLength(1)

    const noOriginCtx = context('input-paused-no-origin', 'call-paused-no-origin')
    f.origins.set(noOriginCtx.inputId, undefined)
    expect(
      (
        await f.run(
          'update_goal',
          { goal_id: id, revision: 2, action: 'resume' },
          noOriginCtx,
        )
      ).result.errorCode,
    ).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    for (const action of ['pause', 'resume']) {
      const goalOriginCtx = context(`input-paused-goal-${action}`, `call-paused-goal-${action}`)
      f.origins.set(goalOriginCtx.inputId, { kind: 'goal', goalId: id, revision: 2, round: 1 })
      const out = await f.run(
        'update_goal',
        { goal_id: id, revision: 2, action },
        goalOriginCtx,
      )
      expect(out.result.errorCode).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    }
    const editOrigin = context('input-paused-goal-edit', 'call-paused-goal-edit')
    f.origins.set(editOrigin.inputId, { kind: 'goal', goalId: id, revision: 2, round: 1 })
    expect(
      (
        await f.run(
          'update_goal',
          { goal_id: id, revision: 2, action: 'edit', objective: 'Autonomous edit' },
          editOrigin,
        )
      ).result.errorCode,
    ).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    expect((await f.store.state()).seq).toBe(2)
    expect((await f.store.state()).goal).toMatchObject({
      status: 'paused',
      objective: 'Test goal',
      ref: { revision: 2 },
    })

    const noPort = await setup({ activation: null })
    const seeded = await noPort.store.apply({
      type: 'create',
      commandId: 'seed-paused',
      actor: 'user',
      expected: null,
      objective: 'Seeded paused',
    })
    await noPort.store.apply({
      type: 'pause',
      commandId: 'seed-pause',
      actor: 'user',
      expected: seeded.goal.ref,
    })
    const rejected = await noPort.run(
      'update_goal',
      { goal_id: 'seed-paused', revision: 2, action: 'resume' },
      context('input-no-port-resume', 'call-no-port-resume'),
    )
    expect(rejected.result.errorCode).toBe('GOAL_TOOL_RESUME_PAUSED')
    expect((await noPort.store.state()).goal.status).toBe('paused')
  })

  it('requires three verified admitted goal rounds before a goal-sourced blocked report, then allows it', async () => {
    const f = await setup()
    const id = (
      await createGoal(f, context('input-blocked-create', 'call-blocked-create'), {
        objective: 'Complete the release',
        max_goal_rounds: 5,
      })
    ).id
    const stateRef = async () => (await f.store.state()).goal.ref
    const ref = await stateRef()
    const admit = (round) =>
      f.store.apply({
        type: 'admit-round',
        actor: 'host',
        commandId: `admit-round-${round}`,
        expected: ref,
      })
    const close = (round) =>
      f.store.apply({
        type: 'close-round',
        actor: 'host',
        commandId: `close-round-${round}`,
        expected: ref,
      })

    await admit(1)
    await close(1)
    await admit(2)
    expect((await f.store.state()).goal).toMatchObject({
      status: 'active',
      roundsStarted: 2,
      openRound: 2,
      ref: { id, revision: 1 },
    })
    const roundTwo = context('input-goal-round-2', 'call-goal-round-2')
    f.origins.set('input-goal-round-2', { kind: 'goal', goalId: id, revision: 1, round: 2 })
    const early = await f.run(
      'update_goal',
      {
        goal_id: id,
        revision: 1,
        action: 'blocked',
        blocked_reason: '  Same failing test needs a human decision  ',
      },
      roundTwo,
    )
    expect(early.result.errorCode).toBe('GOAL_TOOL_BLOCK_THRESHOLD')
    expect(early.result.content).toContain('at least 3')
    expect(early.result.content).toContain('has 2')
    expect((await f.store.state()).seq).toBe(4)
    expect((await f.store.state()).goal).toMatchObject({ status: 'active', roundsStarted: 2 })
    expect(f.activation.requests).toHaveLength(1)

    await close(2)
    await admit(3)
    expect((await f.store.state()).seq).toBe(6)
    // The earlier admitted round's authority cannot block the later round.
    const staleRound = await f.run(
      'update_goal',
      { goal_id: id, revision: 1, action: 'blocked', blocked_reason: 'Old round' },
      roundTwo,
    )
    expect(staleRound.result.errorCode).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    const wrongRevision = context('input-goal-wrong-rev', 'call-goal-wrong-rev')
    f.origins.set('input-goal-wrong-rev', { kind: 'goal', goalId: id, revision: 2, round: 3 })
    expect(
      (
        await f.run(
          'update_goal',
          { goal_id: id, revision: 1, action: 'blocked', blocked_reason: 'Wrong revision' },
          wrongRevision,
        )
      ).result.errorCode,
    ).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    expect((await f.store.state()).seq).toBe(6)

    const roundThree = context('input-goal-round-3', 'call-goal-round-3')
    f.origins.set('input-goal-round-3', { kind: 'goal', goalId: id, revision: 1, round: 3 })
    const allowed = await f.run(
      'update_goal',
      {
        goal_id: id,
        revision: 1,
        action: 'blocked',
        blocked_reason: '  Same failing test needs a human decision  ',
      },
      roundThree,
    )
    expect(allowed.result.errorCode).toBeUndefined()
    expect(allowed.value).toEqual({
      goal: {
        id,
        revision: 2,
        objective: 'Complete the release',
        phase: 'blocked',
        roundsStarted: 3,
        maxGoalRounds: 5,
        blockedReason: {
          code: 'model-reported',
          message: 'Same failing test needs a human decision',
        },
      },
      activation: 'disarmed',
    })
    const commandId = expectedCommandId('blocked', 'input-goal-round-3', 'call-goal-round-3')
    expect(await f.store.lookup(commandId)).toEqual({
      type: 'blocked',
      commandId,
      actor: 'model',
      expected: { sessionId: SESSION, id, revision: 1 },
      reason: { code: 'model-reported', message: 'Same failing test needs a human decision' },
    })
    expect((await f.store.state()).seq).toBe(7)
    expect(f.activation.requests).toHaveLength(1)

    const resumed = await f.run(
      'update_goal',
      { goal_id: id, revision: 2, action: 'resume' },
      context('input-blocked-resume', 'call-blocked-resume'),
    )
    expect(resumed.result.errorCode).toBeUndefined()
    expect(resumed.value.goal).toEqual({
      id,
      revision: 3,
      objective: 'Complete the release',
      phase: 'active',
      roundsStarted: 3,
      maxGoalRounds: 5,
    })
    expect(resumed.value.activation).toBe('armed')
    expect(f.activation.requests).toHaveLength(2)
    expect(f.activation.requests[1]).toMatchObject({
      sessionId: SESSION,
      goalId: id,
      revision: 3,
      action: 'resume',
      origin: { kind: 'human' },
    })
    expect((await f.store.state()).seq).toBe(8)
  })

  it('honours a configured blockedAfterConsecutiveRounds threshold', async () => {
    const f = await setup({ blockedAfterConsecutiveRounds: 2 })
    const id = (await createGoal(f, context('input-config-create', 'call-config-create'))).id
    const ref = (await f.store.state()).goal.ref
    await f.store.apply({
      type: 'admit-round',
      actor: 'host',
      commandId: 'config-admit-1',
      expected: ref,
    })
    const roundOne = context('input-config-round-1', 'call-config-round-1')
    f.origins.set('input-config-round-1', { kind: 'goal', goalId: id, revision: 1, round: 1 })
    const first = await f.run(
      'update_goal',
      { goal_id: id, revision: 1, action: 'blocked', blocked_reason: 'Still stuck' },
      roundOne,
    )
    expect(first.result.errorCode).toBe('GOAL_TOOL_BLOCK_THRESHOLD')
    expect(first.result.content).toContain('at least 2')
    await f.store.apply({
      type: 'close-round',
      actor: 'host',
      commandId: 'config-close-1',
      expected: ref,
    })
    await f.store.apply({
      type: 'admit-round',
      actor: 'host',
      commandId: 'config-admit-2',
      expected: ref,
    })
    const roundTwo = context('input-config-round-2', 'call-config-round-2')
    f.origins.set('input-config-round-2', { kind: 'goal', goalId: id, revision: 1, round: 2 })
    const second = await f.run(
      'update_goal',
      { goal_id: id, revision: 1, action: 'blocked', blocked_reason: 'Still stuck' },
      roundTwo,
    )
    expect(second.result.errorCode).toBeUndefined()
    expect(second.value.goal).toMatchObject({
      phase: 'blocked',
      revision: 2,
      roundsStarted: 2,
      blockedReason: { code: 'model-reported', message: 'Still stuck' },
    })
  })

  it('rejects stale, closed-round, wrong-goal, and non-terminal goal-origin authority without appending', async () => {
    const f = await setup()
    const id = (
      await createGoal(f, context('input-authority-create', 'call-authority-create'), {
        objective: 'Authority goal',
        max_goal_rounds: 10,
      })
    ).id
    const ref = (await f.store.state()).goal.ref
    await f.store.apply({
      type: 'admit-round',
      actor: 'host',
      commandId: 'authority-admit-1',
      expected: ref,
    })
    expect((await f.store.state()).seq).toBe(2)
    expect((await f.store.state()).goal).toMatchObject({
      status: 'active',
      roundsStarted: 1,
      openRound: 1,
      ref: { revision: 1 },
    })

    const wrongRoundCtx = context('input-authority-wrong-round', 'call-authority-wrong-round')
    f.origins.set('input-authority-wrong-round', { kind: 'goal', goalId: id, revision: 1, round: 2 })
    expect(
      (
        await f.run(
          'update_goal',
          { goal_id: id, revision: 1, action: 'complete' },
          wrongRoundCtx,
        )
      ).result.errorCode,
    ).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    expect(
      (
        await f.run(
          'update_goal',
          { goal_id: id, revision: 1, action: 'blocked', blocked_reason: 'Blocked early' },
          wrongRoundCtx,
        )
      ).result.errorCode,
    ).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    const wrongGoal = context('input-authority-wrong-goal', 'call-authority-wrong-goal')
    f.origins.set('input-authority-wrong-goal', {
      kind: 'goal',
      goalId: 'another-goal',
      revision: 1,
      round: 1,
    })
    expect(
      (
        await f.run(
          'update_goal',
          { goal_id: id, revision: 1, action: 'complete' },
          wrongGoal,
        )
      ).result.errorCode,
    ).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    expect((await f.store.state()).seq).toBe(2)

    // An origin label alone cannot grant a live ticket or a transfer port.
    for (const [name, args] of [
      ['edit', { goal_id: id, revision: 1, action: 'edit', objective: 'Autonomous edit' }],
      ['replace', { goal_id: id, revision: 1, action: 'replace', objective: 'New work' }],
      ['clear', { goal_id: id, revision: 1, action: 'clear' }],
      ['pause', { goal_id: id, revision: 1, action: 'pause' }],
      ['resume', { goal_id: id, revision: 1, action: 'resume' }],
    ]) {
      const ctx = context(`input-authority-goal-${name}`, `call-authority-goal-${name}`)
      f.origins.set(ctx.inputId, { kind: 'goal', goalId: id, revision: 1, round: 1 })
      expect((await f.run('update_goal', args, ctx)).result.errorCode).toBe(
        'GOAL_TOOL_AUTHORITY_REQUIRED',
      )
    }
    const createCtx = context('input-authority-goal-create', 'call-authority-goal-create')
    f.origins.set('input-authority-goal-create', { kind: 'goal', goalId: id, revision: 1, round: 1 })
    expect(
      (await f.run('create_goal', { objective: 'Autonomous goal' }, createCtx)).result.errorCode,
    ).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    expect((await f.store.state()).seq).toBe(2)

    // Edit advances the lifecycle revision; the old goal round becomes stale.
    const editCtx = context('input-authority-edit', 'call-authority-edit')
    const edited = await f.run(
      'update_goal',
      { goal_id: id, revision: 1, action: 'edit', objective: 'Authority goal v2' },
      editCtx,
    )
    expect(edited.result.errorCode).toBeUndefined()
    expect(edited.value.goal).toMatchObject({ revision: 2, phase: 'active' })
    const staleRevisionCtx = context('input-authority-stale-rev', 'call-authority-stale-rev')
    f.origins.set('input-authority-stale-rev', {
      kind: 'goal',
      goalId: id,
      revision: 1,
      round: 1,
    })
    expect(
      (
        await f.run(
          'update_goal',
          { goal_id: id, revision: 2, action: 'complete' },
          staleRevisionCtx,
        )
      ).result.errorCode,
    ).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    expect((await f.store.state()).seq).toBe(3)

    const exactCtx = context('input-authority-exact', 'call-authority-exact')
    f.origins.set('input-authority-exact', { kind: 'goal', goalId: id, revision: 2, round: 1 })
    const completed = await f.run(
      'update_goal',
      { goal_id: id, revision: 2, action: 'complete' },
      exactCtx,
    )
    expect(completed.result.errorCode).toBeUndefined()
    expect(completed.value.goal).toMatchObject({
      revision: 3,
      phase: 'complete',
      roundsStarted: 1,
    })
    expect(completed.value.activation).toBe('disarmed')
    expect(completed.value.goal).not.toHaveProperty('blockedReason')
    expect((await f.store.state()).goal.completion).toEqual({
      actor: 'model',
      evidence: [],
      revision: 3,
    })
    expect((await f.store.state()).seq).toBe(4)
    // The completed goal round cannot replay terminal authority in a new call.
    const afterComplete = context('input-authority-after-complete', 'call-authority-after-complete')
    f.origins.set('input-authority-after-complete', {
      kind: 'goal',
      goalId: id,
      revision: 3,
      round: 1,
    })
    expect(
      (
        await f.run(
          'update_goal',
          { goal_id: id, revision: 3, action: 'complete' },
          afterComplete,
        )
      ).result.errorCode,
    ).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    expect((await f.store.state()).seq).toBe(4)

    const closed = await setup()
    const closedId = (await createGoal(closed, context('input-closed-create', 'call-closed-create'))).id
    const closedRef = (await closed.store.state()).goal.ref
    await closed.store.apply({
      type: 'admit-round',
      actor: 'host',
      commandId: 'closed-admit',
      expected: closedRef,
    })
    await closed.store.apply({
      type: 'close-round',
      actor: 'host',
      commandId: 'closed-close',
      expected: closedRef,
    })
    const closedCtx = context('input-closed-goal', 'call-closed-goal')
    closed.origins.set('input-closed-goal', { kind: 'goal', goalId: closedId, revision: 1, round: 1 })
    expect(
      (
        await closed.run(
          'update_goal',
          { goal_id: closedId, revision: 1, action: 'complete' },
          closedCtx,
        )
      ).result.errorCode,
    ).toBe('GOAL_TOOL_AUTHORITY_REQUIRED')
    expect((await closed.store.state()).seq).toBe(3)
    expect((await closed.store.state()).goal.status).toBe('active')
  })

  it('allows direct humans to block immediately and resume blocked goals with honest activation outcomes', async () => {
    const f = await setup()
    const id = (await createGoal(f, context('input-human-create', 'call-human-create'))).id
    const blockedCtx = context('input-human-block', 'call-human-block')
    const blocked = await f.run(
      'update_goal',
      {
        goal_id: id,
        revision: 1,
        action: 'blocked',
        blocked_reason: '  Waiting on external API  ',
      },
      blockedCtx,
    )
    expect(blocked.result.errorCode).toBeUndefined()
    expect(blocked.value).toEqual({
      goal: {
        id,
        revision: 2,
        objective: 'Test goal',
        phase: 'blocked',
        roundsStarted: 0,
        maxGoalRounds: null,
        blockedReason: { code: 'model-reported', message: 'Waiting on external API' },
      },
      activation: 'disarmed',
    })
    expect(await f.store.lookup(expectedCommandId('blocked', 'input-human-block', 'call-human-block'))).toEqual({
      type: 'blocked',
      commandId: expectedCommandId('blocked', 'input-human-block', 'call-human-block'),
      actor: 'model',
      expected: { sessionId: SESSION, id, revision: 1 },
      reason: { code: 'model-reported', message: 'Waiting on external API' },
    })
    expect(f.activation.requests).toHaveLength(1)

    const resumeCtx = context('input-human-resume', 'call-human-resume')
    const resumed = await f.run(
      'update_goal',
      { goal_id: id, revision: 2, action: 'resume' },
      resumeCtx,
    )
    expect(resumed.result.errorCode).toBeUndefined()
    expect(resumed.value.goal).toEqual({
      id,
      revision: 3,
      objective: 'Test goal',
      phase: 'active',
      roundsStarted: 0,
      maxGoalRounds: null,
    })
    expect(resumed.value.activation).toBe('armed')
    expect(resumed.value.goal).not.toHaveProperty('blockedReason')
    expect(f.activation.requests).toHaveLength(2)
    expect(f.activation.requests[1]).toEqual({
      sessionId: SESSION,
      goalId: id,
      revision: 3,
      action: 'resume',
      commandId: expectedCommandId('resume', 'input-human-resume', 'call-human-resume'),
      origin: { kind: 'human' },
      inputId: 'input-human-resume',
      start: 1,
      request: 2,
      callId: 'call-human-resume',
    })

    const completeCtx = context('input-human-complete', 'call-human-complete')
    const completed = await f.run(
      'update_goal',
      { goal_id: id, revision: 3, action: 'complete' },
      completeCtx,
    )
    expect(completed.result.errorCode).toBeUndefined()
    expect(completed.value.goal).toMatchObject({ revision: 4, phase: 'complete' })
    expect(completed.value.activation).toBe('disarmed')
    expect((await f.store.state()).goal.completion).toEqual({
      actor: 'model',
      evidence: [],
      revision: 4,
    })
    expect(f.activation.requests).toHaveLength(2)
  })

  it('treats DSH ignored fields permissively with declared types while keeping edit replacements meaningful', async () => {
    const f = await setup()
    const id = (
      await createGoal(f, context('input-ignored-create', 'call-ignored-create'), {
        objective: 'Original',
        max_goal_rounds: 5,
      })
    ).id

    const bothFillers = await f.run(
      'update_goal',
      { goal_id: id, revision: 1, action: 'edit', objective: '', max_goal_rounds: 0 },
      context('input-edit-fillers', 'call-edit-fillers'),
    )
    expect(bothFillers.result.errorCode).toBe('GOAL_TOOL_INVALID_UPDATE')
    expect((await f.store.state()).seq).toBe(1)

    const maxOnly = await f.run(
      'update_goal',
      {
        goal_id: id,
        revision: 1,
        action: 'edit',
        objective: '',
        max_goal_rounds: 7,
        blocked_reason: 'ignored on edit',
      },
      context('input-edit-max', 'call-edit-max'),
    )
    expect(maxOnly.result.errorCode).toBeUndefined()
    expect(maxOnly.value.goal).toMatchObject({
      revision: 2,
      objective: 'Original',
      maxGoalRounds: 7,
    })

    const objectiveOnly = await f.run(
      'update_goal',
      {
        goal_id: id,
        revision: 2,
        action: 'edit',
        objective: 'New objective',
        max_goal_rounds: 0,
        blocked_reason: '',
      },
      context('input-edit-objective', 'call-edit-objective'),
    )
    expect(objectiveOnly.result.errorCode).toBeUndefined()
    expect(objectiveOnly.value.goal).toMatchObject({
      revision: 3,
      objective: 'New objective',
      maxGoalRounds: 7,
    })

    const paused = await f.run(
      'update_goal',
      {
        goal_id: id,
        revision: 3,
        action: 'pause',
        objective: 'Ignored objective',
        max_goal_rounds: 99,
        blocked_reason: 'ignored reason',
      },
      context('input-pause-ignored', 'call-pause-ignored'),
    )
    expect(paused.result.errorCode).toBeUndefined()
    expect(paused.value.goal).toMatchObject({
      revision: 4,
      phase: 'paused',
      objective: 'New objective',
      maxGoalRounds: 7,
    })

    const completed = await f.run(
      'update_goal',
      {
        goal_id: id,
        revision: 4,
        action: 'complete',
        objective: 'Ignored complete objective',
        max_goal_rounds: 99,
        blocked_reason: 'Ignored complete reason',
      },
      context('input-complete-ignored', 'call-complete-ignored'),
    )
    expect(completed.result.errorCode).toBeUndefined()
    expect(completed.value.goal).toMatchObject({
      revision: 5,
      phase: 'complete',
      objective: 'New objective',
      maxGoalRounds: 7,
    })
    expect((await f.store.state()).goal.completion).toEqual({
      actor: 'model',
      evidence: [],
      revision: 5,
    })

    const secondId = (
      await createGoal(f, context('input-ignored-create-2', 'call-ignored-create-2'), {
        objective: 'Second',
        max_goal_rounds: 4,
      })
    ).id
    for (const [index, reason] of [undefined, '', '   '].entries()) {
      const args = { goal_id: secondId, revision: 1, action: 'blocked' }
      if (reason !== undefined) args.blocked_reason = reason
      const out = await f.run(
        'update_goal',
        args,
        context(`input-block-missing-${index}`, `call-block-missing-${index}`),
      )
      expect(out.result.errorCode).toBe('GOAL_TOOL_INVALID_UPDATE')
    }
    expect((await f.store.state()).goal.ref).toMatchObject({ id: secondId, revision: 1 })

    const blocked = await f.run(
      'update_goal',
      {
        goal_id: secondId,
        revision: 1,
        action: 'blocked',
        blocked_reason: '  Concrete blocker  ',
        objective: 'Ignored block objective',
        max_goal_rounds: 99,
      },
      context('input-block-ignored', 'call-block-ignored'),
    )
    expect(blocked.result.errorCode).toBeUndefined()
    expect(blocked.value.goal).toMatchObject({
      revision: 2,
      phase: 'blocked',
      objective: 'Second',
      maxGoalRounds: 4,
      blockedReason: { code: 'model-reported', message: 'Concrete blocker' },
    })

    const resumed = await f.run(
      'update_goal',
      { goal_id: secondId, revision: 2, action: 'resume' },
      context('input-ignored-resume', 'call-ignored-resume'),
    )
    expect(resumed.result.errorCode).toBeUndefined()
    expect(resumed.value.goal).toMatchObject({ revision: 3, phase: 'active' })
    const seqBeforeTypes = (await f.store.state()).seq

    const badTypes = [
      { goal_id: secondId, revision: 3, action: 'pause', objective: 123 },
      { goal_id: secondId, revision: 3, action: 'pause', max_goal_rounds: '4' },
      { goal_id: secondId, revision: 3, action: 'pause', blocked_reason: ['reason'] },
      { goal_id: secondId, revision: 3, action: 'edit', objective: 'Refined', max_goal_rounds: -1 },
      { goal_id: secondId, revision: 3, action: 'edit', objective: 'Refined', max_goal_rounds: 2.5 },
      { goal_id: secondId, revision: 3, action: 'edit', objective: '   ', max_goal_rounds: 0 },
      { goal_id: secondId, revision: 3, action: 'edit', objective: 42 },
    ]
    for (const [index, args] of badTypes.entries()) {
      const out = await f.run(
        'update_goal',
        args,
        context(`input-bad-type-${index}`, `call-bad-type-${index}`),
      )
      expect(out.result.errorCode).toBe('GOAL_TOOL_INVALID_UPDATE')
    }
    expect((await f.store.state()).seq).toBe(seqBeforeTypes)
    expect((await f.store.state()).goal).toMatchObject({
      ref: { revision: 3 },
      status: 'active',
      objective: 'Second',
      maxGoalRounds: 4,
    })
  })

  it('reports budget exhaustion honestly on resume without exposing token budget fields to the model', async () => {
    const f = await setup()
    const id = (await createGoal(f, context('input-budget-create', 'call-budget-create'))).id
    const ref = (await f.store.state()).goal.ref
    const budgeted = await f.store.apply({
      type: 'edit',
      commandId: 'user-budget-set',
      actor: 'user',
      expected: ref,
      budgetTokens: 100,
    })
    expect(budgeted.goal.ref.revision).toBe(2)
    await f.store.apply({
      type: 'record-usage',
      commandId: 'host-budget-usage',
      actor: 'host',
      expected: budgeted.goal.ref,
      tokens: 100,
    })
    const exhaustedState = await f.store.state()
    expect(exhaustedState.budget).toMatchObject({ budgetTokens: 100, exhausted: true })
    expect(exhaustedState.seq).toBe(3)

    const blocked = await f.run(
      'update_goal',
      { goal_id: id, revision: 2, action: 'blocked', blocked_reason: 'No further progress' },
      context('input-budget-block', 'call-budget-block'),
    )
    expect(blocked.result.errorCode).toBeUndefined()
    expect(blocked.value.goal).toMatchObject({ revision: 3, phase: 'blocked' })
    expect(blocked.result.content).not.toMatch(/budgetTokens|usedTokens|remainingTokens/)
    expect(f.activation.requests).toHaveLength(1)

    const refused = await f.run(
      'update_goal',
      { goal_id: id, revision: 3, action: 'resume' },
      context('input-budget-resume', 'call-budget-resume'),
    )
    expect(refused.result.errorCode).toBe('GOAL_TOOL_BUDGET_EXHAUSTED')
    expect(refused.result.content).toMatch(/token threshold was reached/i)
    expect(refused.result.content).toMatch(/do not retry or replace the goal/i)
    expect(refused.result.content).not.toMatch(/user must raise|adjust limits/i)
    expect((await f.store.state()).seq).toBe(4)
    expect((await f.store.state()).goal).toMatchObject({
      status: 'blocked',
      ref: { revision: 3 },
      budgetTokens: 100,
      usedTokens: 100,
    })
    expect(f.activation.requests).toHaveLength(1)

    const observed = await f.run('get_goal', {}, context('input-budget-get', 'call-budget-get'))
    expect(observed.result.errorCode).toBeUndefined()
    expect(observed.value.goal).toMatchObject({
      id,
      revision: 3,
      phase: 'blocked',
      roundsStarted: 0,
      maxGoalRounds: null,
    })
    expect(observed.value.goal).not.toHaveProperty('budgetTokens')
    expect(observed.value.goal).not.toHaveProperty('usedTokens')
    expect(observed.result.content).not.toMatch(/budget|token/i)

    const raised = await f.store.apply({
      type: 'edit',
      commandId: 'user-budget-raise',
      actor: 'user',
      expected: (await f.store.state()).goal.ref,
      budgetTokens: null,
    })
    expect(raised.goal.ref.revision).toBe(4)
    const resumed = await f.run(
      'update_goal',
      { goal_id: id, revision: 4, action: 'resume' },
      context('input-budget-resume-ok', 'call-budget-resume-ok'),
    )
    expect(resumed.result.errorCode).toBeUndefined()
    expect(resumed.value.goal).toMatchObject({ revision: 5, phase: 'active' })
    expect(resumed.value.activation).toBe('armed')
    expect(f.activation.requests).toHaveLength(2)
  })

  it('reports round-limit refusal on resume honestly and leaves the goal unchanged', async () => {
    const f = await setup()
    const id = (
      await createGoal(f, context('input-limit-create', 'call-limit-create'), {
        objective: 'Limited goal',
        max_goal_rounds: 1,
      })
    ).id
    const ref = (await f.store.state()).goal.ref
    await f.store.apply({
      type: 'admit-round',
      actor: 'host',
      commandId: 'limit-admit',
      expected: ref,
    })
    await f.store.apply({
      type: 'close-round',
      actor: 'host',
      commandId: 'limit-close',
      expected: ref,
    })
    f.activation.setArmed(false)
    const refused = await f.run(
      'update_goal',
      { goal_id: id, revision: 1, action: 'resume' },
      context('input-limit-resume', 'call-limit-resume'),
    )
    expect(refused.result.errorCode).toBe('GOAL_TOOL_ROUND_LIMIT')
    expect(refused.result.content).toMatch(/reached its configured round limit/i)
    expect(refused.result.content).toMatch(/do not retry.*without explicit user instructions/i)
    expect((await f.store.state()).seq).toBe(3)
    expect((await f.store.state()).goal).toMatchObject({
      status: 'active',
      roundsStarted: 1,
      maxGoalRounds: 1,
      ref: { revision: 1 },
    })
    expect(f.activation.requests).toHaveLength(1)
  })

  it('resumes an active disarmed or blocked goal for a direct human, while leaving failed arming durable and disarmed', async () => {
    const active = await setup()
    const activeId = (
      await createGoal(active, context('input-active-resume-create', 'call-active-resume-create'))
    ).id
    active.activation.setArmed(false)
    const activeResumeCtx = context('input-active-resume', 'call-active-resume')
    const activeResumed = await active.run(
      'update_goal',
      { goal_id: activeId, revision: 1, action: 'resume' },
      activeResumeCtx,
    )
    expect(activeResumed.result.errorCode).toBeUndefined()
    expect(activeResumed.value.goal).toEqual({
      id: activeId,
      revision: 2,
      objective: 'Test goal',
      phase: 'active',
      roundsStarted: 0,
      maxGoalRounds: null,
    })
    expect(activeResumed.value.activation).toBe('armed')
    expect(active.activation.requests).toHaveLength(2)
    expect(active.activation.requests[1]).toMatchObject({
      goalId: activeId,
      revision: 2,
      action: 'resume',
      commandId: expectedCommandId('resume', 'input-active-resume', 'call-active-resume'),
    })
    expect((await active.store.state()).seq).toBe(2)

    const second = await setup()
    const secondId = (
      await createGoal(second, context('input-resume-fail2-create', 'call-resume-fail2-create'))
    ).id
    const secondBlocked = await second.run(
      'update_goal',
      { goal_id: secondId, revision: 1, action: 'blocked', blocked_reason: 'Needs resume' },
      context('input-resume-fail2-block', 'call-resume-fail2-block'),
    )
    expect(secondBlocked.value.goal.phase).toBe('blocked')
    expect(second.activation.requests).toHaveLength(1)

    second.activation.setArmed(false)
    second.activation.setResult(false)
    const resumeCtx = context('input-resume-fail2-resume', 'call-resume-fail2-resume')
    const failed = await second.run(
      'update_goal',
      { goal_id: secondId, revision: 2, action: 'resume' },
      resumeCtx,
    )
    expect(failed.result.errorCode).toBe('GOAL_TOOL_ACTIVATION_FAILED')
    expect(failed.value.goal).toEqual({
      id: secondId,
      revision: 3,
      objective: 'Test goal',
      phase: 'active',
      roundsStarted: 0,
      maxGoalRounds: null,
    })
    expect(failed.value.activation).toBe('disarmed')
    expect((await second.store.state()).seq).toBe(3)
    expect((await second.store.state()).goal).toMatchObject({
      status: 'active',
      ref: { revision: 3, id: secondId },
    })
    expect(second.activation.requests).toHaveLength(2)
    expect(second.activation.requests[1]).toMatchObject({
      goalId: secondId,
      revision: 3,
      action: 'resume',
      origin: { kind: 'human' },
    })
    const read = await second.run('get_goal', {}, context('input-resume-fail2-get', 'call-get'))
    expect(read.value.goal.phase).toBe('active')
    expect(read.value.activation).toBe('disarmed')

    second.activation.setResult(true)
    const retried = await second.run(
      'update_goal',
      { goal_id: secondId, revision: 2, action: 'resume' },
      resumeCtx,
    )
    expect(retried.result.errorCode).toBeUndefined()
    expect(retried.value.goal).toMatchObject({ revision: 3, phase: 'active' })
    expect(retried.value.activation).toBe('armed')
    expect((await second.store.state()).seq).toBe(3)
    expect(second.activation.requests).toHaveLength(3)
    expect(second.activation.requests[2].commandId).toBe(second.activation.requests[1].commandId)
  })

  it('validates live call coordinates and session binding for mutations', async () => {
    const f = await setup()
    const ctx = context('input-coord', 'call-coord')
    expect(
      (
        await f.run(
          'create_goal',
          { objective: 'Missing coordinate' },
          { ...ctx, callId: '' },
        )
      ).result.errorCode,
    ).toBe('GOAL_TOOL_DRIVER_REQUIRED')
    expect(
      (
        await f.run(
          'create_goal',
          { objective: 'Missing coordinate' },
          { ...ctx, start: -1 },
        )
      ).result.errorCode,
    ).toBe('GOAL_TOOL_DRIVER_REQUIRED')
    expect(
      (
        await f.run(
          'create_goal',
          { objective: 'Wrong session' },
          { ...ctx, sessionId: 'another-session' },
        )
      ).result.errorCode,
    ).toBe('GOAL_TOOL_SESSION_MISMATCH')
    expect(
      (await f.run('get_goal', {}, { ...ctx, sessionId: 'another-session' })).result.errorCode,
    ).toBe('GOAL_TOOL_SESSION_MISMATCH')
    expect((await f.store.state()).seq).toBe(0)
    expect(f.activation.requests).toHaveLength(0)
  })
})
