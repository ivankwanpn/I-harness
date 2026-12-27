import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_GOAL_ROUNDS,
  goalBudgetStateV3,
  goalRoundLimitBlockV3,
  goalRoundStateV3,
  replaySessionGoal,
  replaySessionGoalV3,
  transitionSessionGoal,
  transitionSessionGoalV3,
} from '../src/index.ts'

const sessionId = 'repo-session-v3'
const objective = 'Ship the governed model-set goal workflow'
const empty = () => replaySessionGoalV3(sessionId)
const create = (extra = {}) => ({
  type: 'create',
  actor: 'user',
  commandId: 'goal-1',
  expected: null,
  objective,
  ...extra,
})
const user = (state, type, commandId, extra = {}) => ({
  type,
  commandId,
  actor: 'user',
  expected: state.goal.ref,
  ...extra,
})
const usage = (state, commandId, tokens) => ({
  type: 'record-usage',
  commandId,
  actor: 'host',
  expected: state.goal.ref,
  tokens,
})
const admit = (state, commandId) => ({
  type: 'admit-round',
  commandId,
  actor: 'host',
  expected: state.goal.ref,
})
const close = (state, commandId) => ({
  type: 'close-round',
  commandId,
  actor: 'host',
  expected: state.goal.ref,
})

function apply(state, command) {
  const result = transitionSessionGoalV3(state, command)
  expect(result.kind).toBe('applied')
  return result
}

function expectRejected(state, command, reason) {
  expect(transitionSessionGoalV3(state, command)).toEqual({ kind: 'rejected', reason })
}

describe('session goal lifecycle v3 creation and revisions', () => {
  it.each(['active', 'paused', 'blocked', 'complete'])('clears only the current %s goal with its exact ref', status => {
    const initial = apply(empty(), create())
    const prior = status === 'active' ? initial : apply(initial.state, user(initial.state,
      status === 'paused' ? 'pause' : status, 'change',
      status === 'blocked' ? { reason: { code: 'waiting', message: 'Waiting for input.' } } : {}))
    const state = prior.state
    const command = user(state, 'clear', 'remove')
    expectRejected(state, { ...command, actor: 'host' }, 'invalid-command')
    const model = { ...command, actor: 'model' }
    expect(apply(state, model).state.goal).toBeNull()
    expectRejected(state, { ...model, objective: 'Not a clear' }, 'invalid-command')
    expectRejected(state, { ...command, expected: null }, 'invalid-command')
    expectRejected(state, { ...command, evidence: ['Not a completion'] }, 'invalid-command')
    expectRejected(state, { ...command, expected: { ...command.expected, id: 'other' } }, 'stale-ref')
    expectRejected(state, { ...command, expected: { ...command.expected, revision: 99 } }, 'stale-ref')
    const cleared = apply(state, command)
    expect(cleared.state.goal).toBeNull()
    expect(cleared.event).toEqual({ version: 3, sessionId, seq: prior.event.seq + 1, command })
    expect(state.goal.status).toBe(status)
    expectRejected(cleared.state, user(state, 'resume', 'late'), 'stale-ref')
    expectRejected(cleared.state, { ...command, commandId: 'another' }, 'stale-ref')
    const next = apply(cleared.state, create({ commandId: 'replacement' }))
    const history = [...(prior === initial ? [] : [initial.event]), prior.event, cleared.event, next.event]
    const restored = replaySessionGoalV3(sessionId, [...history, cleared.event])
    expect(restored.goal).toEqual(next.state.goal)
    expect(transitionSessionGoalV3(restored, command)).toEqual({
      kind: 'duplicate', revision: command.expected.revision + 1, seq: cleared.event.seq,
    })
    expectRejected(restored, user(restored, 'clear', command.commandId), 'command-conflict')
    expectRejected(restored, user(restored, 'clear', 'goal-1'), 'command-conflict')
    expectRejected(restored, { ...command, commandId: 'stale-clear' }, 'stale-ref')
  })

  it('creates a goal without round or token limits at lifecycle revision one', () => {
    const initial = empty()
    expect(initial.goal).toBeNull()
    expect(Object.keys(initial)).toEqual(['sessionId', 'goal'])
    const created = apply(initial, create({ objective: '  ' + objective + '  ' }))
    expect(created.event).toMatchObject({
      version: 3,
      sessionId,
      seq: 1,
      command: {
        type: 'create',
        actor: 'user',
        commandId: 'goal-1',
        expected: null,
        objective,
        maxGoalRounds: DEFAULT_MAX_GOAL_ROUNDS,
      },
    })
    expect(DEFAULT_MAX_GOAL_ROUNDS).toBeNull()
    expect(created.state.goal).toEqual({
      ref: { sessionId, id: 'goal-1', revision: 1 },
      objective,
      status: 'active',
      roundsStarted: 0,
      roundsClosed: 0,
      openRound: null,
      maxGoalRounds: null,
      budgetTokens: null,
      usedTokens: 0,
    })
    expect(initial.goal).toBeNull()
  })

  it('materializes custom caps and validates creation inputs', () => {
    const custom = apply(empty(), create({ commandId: 'custom', maxGoalRounds: 7, budgetTokens: 50 }))
    expect(custom.state.goal).toMatchObject({
      ref: { sessionId, id: 'custom', revision: 1 },
      maxGoalRounds: 7,
      budgetTokens: 50,
      usedTokens: 0,
    })
    const initial = empty()
    for (const actor of ['host', 'model', 'system']) {
      expectRejected(initial, create({ actor }), 'invalid-command')
    }
    for (const value of ['', '   ', undefined, 42]) {
      expectRejected(initial, create({ objective: value }), 'invalid-command')
    }
    for (const maxGoalRounds of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, '5']) {
      expectRejected(initial, create({ maxGoalRounds }), 'invalid-command')
    }
    for (const budgetTokens of [0, -1, 1.5, Infinity, null, '50']) {
      expectRejected(initial, create({ budgetTokens }), 'invalid-command')
    }
    for (const expected of [undefined, {}, { sessionId, id: 'goal-1', revision: 0 }, { sessionId, id: '', revision: 1 }]) {
      expectRejected(initial, { ...create(), expected }, 'invalid-command')
    }
    expectRejected(initial, create({ expected: { sessionId, id: 'ghost', revision: 1 } }), 'stale-ref')
    expectRejected(initial, create({ commandId: '  ' }), 'invalid-command')
  })

  it('allows user create to replace only a completed goal and keeps journal sequence global', () => {
    const started = apply(empty(), create()).state
    for (const status of ['active', 'paused', 'blocked']) {
      let state = started
      if (status === 'paused') state = apply(state, user(state, 'pause', 'pause-for-create')).state
      if (status === 'blocked') {
        state = apply(state, user(state, 'blocked', 'block-for-create', {
          actor: 'model',
          reason: { code: 'model-reported', message: 'Missing fixture.' },
        })).state
      }
      expectRejected(state, create({ expected: state.goal.ref, commandId: 'replace-' + status }), 'unfinished-goal')
      expectRejected(state, create({ commandId: 'replace-null-' + status }), 'stale-ref')
    }
    const completed = apply(started, user(started, 'complete', 'done', { actor: 'host' })).state
    expectRejected(completed, create({ commandId: 'replace-completed' }), 'stale-ref')
    expectRejected(
      completed,
      create({ expected: { ...completed.goal.ref, revision: 1 }, commandId: 'stale' }),
      'stale-ref',
    )
    const next = apply(
      completed,
      create({ expected: completed.goal.ref, commandId: 'goal-2', objective: 'Review the result' }),
    )
    expect(next.event.seq).toBe(3)
    expect(next.state.goal).toEqual({
      ref: { sessionId, id: 'goal-2', revision: 1 },
      objective: 'Review the result',
      status: 'active',
      roundsStarted: 0,
      roundsClosed: 0,
      openRound: null,
      maxGoalRounds: null,
      budgetTokens: null,
      usedTokens: 0,
    })
    expect(completed.goal.status).toBe('complete')
    expectRejected(next.state, usage(completed, 'stale-ledger', 1), 'stale-ref')
    expectRejected(next.state, create({ expected: next.state.goal.ref, commandId: 'goal-1' }), 'command-conflict')
  })

  it('starts revisions at one for each new goal after completion', () => {
    const first = apply(empty(), create({ commandId: 'first' }))
    const done = apply(first.state, user(first.state, 'complete', 'first-done'))
    const secondCreate = create({ expected: done.state.goal.ref, commandId: 'second' })
    const second = apply(done.state, secondCreate)
    const paused = apply(second.state, user(second.state, 'pause', 'second-pause'))
    expect(paused.state.goal.ref).toEqual({ sessionId, id: 'second', revision: 2 })
    expect(done.state.goal.ref).toEqual({ sessionId, id: 'first', revision: 2 })
    const restored = replaySessionGoalV3(sessionId, [first.event, done.event, second.event, paused.event])
    expect(restored.goal).toEqual(paused.state.goal)
  })
})

describe('host-attested model changes', () => {
  it.each(['active', 'paused', 'blocked', 'complete'])('checks edits and atomic replacement during an open round (%s)', status => {
    const initial = apply(empty(), create({ maxGoalRounds: 5, budgetTokens: 80 }))
    const started = apply(initial.state, admit(initial.state, 'round'))
    const paid = apply(started.state, usage(started.state, 'paid', 30))
    const prior = status === 'active' ? paid : apply(paid.state, user(paid.state,
      status === 'paused' ? 'pause' : status, 'change',
      status === 'blocked' ? { reason: { code: 'waiting', message: 'Waiting.' } } :
        status === 'complete' ? { evidence: ['Original result'] } : {}))
    const state = prior.state
    const edit = user(state, 'edit', 'revise', { actor: 'model', objective: '  Revised  ' })
    if (status === 'complete') expectRejected(state, edit, 'goal-complete')
    else {
      const edited = apply(state, edit)
      expect(edited.state.goal).toEqual({
        ...state.goal, objective: 'Revised', ref: { ...state.goal.ref, revision: state.goal.ref.revision + 1 },
      })
      expectRejected(edited.state, { ...edit, commandId: 'stale' }, 'stale-ref')
      expect(transitionSessionGoalV3(edited.state, { ...edit, objective: 'Revised' }).kind).toBe('duplicate')
    }
    const replace = { ...edit, type: 'replace', commandId: 'successor' }
    const next = apply(state, replace)
    expect(next.state.goal).toEqual({
      ref: { sessionId, id: 'successor', revision: 1 }, objective: 'Revised',
      status: status === 'paused' ? 'paused' : 'active',
      roundsStarted: 0, roundsClosed: 0, openRound: null, usedTokens: 0,
      maxGoalRounds: status === 'complete' ? null : 4, budgetTokens: status === 'complete' ? null : 50,
    })
    expect(next.event).toEqual({ version: 3, sessionId, seq: prior.event.seq + 1, command: { ...replace, objective: 'Revised' } })
    const events = [initial.event, started.event, paid.event, ...(prior === paid ? [] : [prior.event]), next.event]
    const replay = replaySessionGoalV3(sessionId, events)
    expect(replay.goal).toEqual(next.state.goal)
    expect(transitionSessionGoalV3(replay, replace)).toEqual({ kind: 'duplicate', seq: events.length, revision: 1 })
    expectRejected(replay, { ...replace, objective: 'Other' }, 'command-conflict')
    expectRejected(replay, { ...replace, commandId: 'late' }, 'stale-ref')
    expectRejected(replay, user(state, 'clear', 'remove', { actor: 'model' }), 'stale-ref')
  })

  it('charges open and closed rounds against one cap through repeated replacements', () => {
    const replace = (state, id) => user(state, 'replace', id, { actor: 'model', objective: id })
    const initial = apply(empty(), create({ maxGoalRounds: 3, budgetTokens: 100 }))
    let state = initial.state
    const events = [initial.event]
    const commit = cmd => {
      const next = apply(state, cmd)
      events.push(next.event)
      state = next.state
    }
    commit(admit(state, 'first'))
    commit(close(state, 'close-first'))
    commit(usage(state, 'pay-first', 25))
    commit(replace(state, 'B'))
    expect(state.goal).toMatchObject({ maxGoalRounds: 2, budgetTokens: 75, usedTokens: 0 })
    commit(admit(state, 'second'))
    commit(usage(state, 'pay-second', 5))
    commit(replace(state, 'C'))
    expect(state.goal).toMatchObject({ maxGoalRounds: 1, budgetTokens: 70, usedTokens: 0 })
    commit(admit(state, 'third'))
    expectRejected(state, replace(state, 'D'), 'round-limit')
    commit(user(state, 'edit', 'raise-rounds', { maxGoalRounds: 4 }))
    commit(usage(state, 'pay-third', 70))
    expectRejected(state, replace(state, 'D'), 'budget-exhausted')
    commit(user(state, 'edit', 'remove-budget', { budgetTokens: null }))
    commit(replace(state, 'D'))
    expect(state.goal).toMatchObject({ maxGoalRounds: 3, budgetTokens: null, usedTokens: 0 })
    expect(replaySessionGoalV3(sessionId, events).goal).toEqual(state.goal)
  })

  it('keeps objective changes distinct from limit and activation control', () => {
    const state = apply(empty(), create()).state
    for (const type of ['edit', 'replace']) {
      const command = user(state, type, 'change', { actor: 'model', objective: 'New' })
      for (const patch of [
        { expected: null }, { expected: { id: 'goal-1', revision: 1 } }, { actor: 'host' },
        { objective: '' }, { objective: undefined }, { maxGoalRounds: null }, { budgetTokens: 100 },
        { activationDigest: 'a'.repeat(64) }, { evidence: ['stale'] },
      ]) expectRejected(state, { ...command, ...patch }, 'invalid-command')
      expectRejected(state, { ...command, commandId: state.goal.ref.id }, 'command-conflict')
      expectRejected(state, { ...command, expected: { ...state.goal.ref, sessionId: 'other' } }, 'stale-ref')
      if (type === 'replace') expectRejected(state, { ...command, actor: 'user' }, 'invalid-command')
    }
  })
})

describe('session goal lifecycle v3 edit, pause, resume, blocked, and complete', () => {
  it('edits replacements while preserving identity, phase, counters, budget use, and blockers', () => {
    let state = apply(empty(), create({ maxGoalRounds: 4, budgetTokens: 100 })).state
    state = apply(state, admit(state, 'admit-1')).state
    state = apply(state, usage(state, 'use-1', 30)).state
    state = apply(state, user(state, 'blocked', 'block-1', {
      actor: 'model',
      reason: { code: 'model-reported', message: 'Waiting for the fixture.' },
    })).state
    const before = state.goal
    const edited = apply(state, user(state, 'edit', 'edit-1', {
      objective: '  Ship the reviewed workflow  ',
      maxGoalRounds: 9,
      budgetTokens: 250,
    }))
    expect(edited.event.seq).toBe(5)
    expect(edited.event.command).toMatchObject({
      type: 'edit',
      objective: 'Ship the reviewed workflow',
      maxGoalRounds: 9,
      budgetTokens: 250,
    })
    expect(edited.state.goal).toMatchObject({
      ref: { sessionId, id: 'goal-1', revision: before.ref.revision + 1 },
      objective: 'Ship the reviewed workflow',
      status: 'blocked',
      roundsStarted: 1,
      roundsClosed: 0,
      openRound: 1,
      maxGoalRounds: 9,
      budgetTokens: 250,
      usedTokens: 30,
      blockedReason: { code: 'model-reported', message: 'Waiting for the fixture.' },
    })
    expect(before.ref.revision).toBe(2)
    expect(before.objective).toBe(objective)
  })

  it('edits a paused goal, removes a token limit, and keeps edit validation strict', () => {
    const started = apply(empty(), create({ budgetTokens: 100 })).state
    const paused = apply(started, user(started, 'pause', 'pause-1')).state
    const edited = apply(paused, user(paused, 'edit', 'edit-1', { budgetTokens: null, objective: 'Revised' })).state
    expect(edited.goal).toMatchObject({
      status: 'paused',
      objective: 'Revised',
      budgetTokens: null,
      usedTokens: 0,
      ref: { sessionId, id: 'goal-1', revision: 3 },
    })
    const before = edited
    expectRejected(before, user(before, 'edit', 'edit-empty', {}), 'invalid-command')
    expectRejected(before, user(before, 'edit', 'edit-blank', { objective: '  ' }), 'invalid-command')
    expectRejected(before, user(before, 'edit', 'edit-actor', { actor: 'host', objective: 'x' }), 'invalid-command')
    for (const maxGoalRounds of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expectRejected(before, user(before, 'edit', 'edit-max-' + String(maxGoalRounds), { maxGoalRounds }), 'invalid-command')
    }
    for (const budgetTokens of [0, -1, 1.5, Infinity]) {
      expectRejected(before, user(before, 'edit', 'edit-budget-' + String(budgetTokens), { budgetTokens }), 'invalid-command')
    }
    const sameObjective = apply(before, user(before, 'edit', 'edit-same', { objective: 'Revised' })).state
    expect(sameObjective.goal.ref.revision).toBe(before.goal.ref.revision + 1)
  })

  it('rejects lowering maxGoalRounds below admitted rounds but permits lowering to the admitted count', () => {
    let state = apply(empty(), create({ maxGoalRounds: 5 })).state
    state = apply(state, admit(state, 'admit-1')).state
    state = apply(state, close(state, 'close-1')).state
    state = apply(state, admit(state, 'admit-2')).state
    state = apply(state, close(state, 'close-2')).state
    expectRejected(state, user(state, 'edit', 'too-low', { maxGoalRounds: 1 }), 'invalid-transition')
    const lowered = apply(state, user(state, 'edit', 'lower', { maxGoalRounds: 2 })).state
    expect(lowered.goal.maxGoalRounds).toBe(2)
    expect(goalRoundStateV3(lowered.goal)).toMatchObject({ limitReached: true, remaining: 0, canAdmit: false })
    expectRejected(lowered, admit(lowered, 'admit-3'), 'round-limit')
    const raised = apply(lowered, user(lowered, 'edit', 'raise', { maxGoalRounds: 4 })).state
    expect(goalRoundStateV3(raised.goal)).toMatchObject({ limitReached: false, remaining: 2, canAdmit: true })
  })

  it('pauses active goals, resumes active/paused/blocked goals, and clears blockers', () => {
    const started = apply(empty(), create()).state
    const paused = apply(started, user(started, 'pause', 'pause-1'))
    expect(paused.state.goal).toMatchObject({
      status: 'paused',
      ref: { sessionId, id: 'goal-1', revision: 2 },
    })
    expectRejected(paused.state, user(paused.state, 'pause', 'pause-again'), 'invalid-transition')
    expectRejected(paused.state, user(paused.state, 'pause', 'pause-model', { actor: 'model' }), 'invalid-command')
    const hostPaused = apply(started, user(started, 'pause', 'pause-host', { actor: 'host' }))
    expect(hostPaused.state.goal.status).toBe('paused')

    const resumed = apply(paused.state, user(paused.state, 'resume', 'resume-1'))
    expect(resumed.state.goal).toMatchObject({
      status: 'active',
      ref: { revision: 3 },
      objective,
      roundsStarted: 0,
      maxGoalRounds: null,
    })
    const rearmed = apply(resumed.state, user(resumed.state, 'resume', 'resume-active'))
    expect(rearmed.state.goal).toMatchObject({ status: 'active', ref: { revision: 4 } })

    const blocked = apply(started, user(started, 'blocked', 'block-1', {
      actor: 'model',
      reason: { code: 'model-reported', message: 'Waiting on the upstream release.' },
    })).state
    expect(blocked.goal.blockedReason).toEqual({
      code: 'model-reported',
      message: 'Waiting on the upstream release.',
    })
    const unblocked = apply(blocked, user(blocked, 'resume', 'resume-blocked'))
    expect(unblocked.state.goal.status).toBe('active')
    expect(unblocked.state.goal).not.toHaveProperty('blockedReason')
    expect(unblocked.state.goal.ref.revision).toBe(blocked.goal.ref.revision + 1)
    expectRejected(blocked, user(blocked, 'pause', 'pause-blocked'), 'invalid-transition')
    expectRejected(blocked, admit(blocked, 'admit-blocked'), 'invalid-transition')

    expectRejected(unblocked.state, user(unblocked.state, 'resume', 'resume-host', { actor: 'host' }), 'invalid-command')
    expectRejected(unblocked.state, user(unblocked.state, 'resume', 'resume-model', { actor: 'model' }), 'invalid-command')
    const completed = apply(unblocked.state, user(unblocked.state, 'complete', 'done')).state
    expectRejected(completed, user(completed, 'resume', 'resume-complete'), 'goal-complete')
    expectRejected(completed, user(completed, 'pause', 'pause-complete'), 'goal-complete')
    expectRejected(completed, user(completed, 'complete', 'complete-again'), 'goal-complete')
    expectRejected(completed, admit(completed, 'admit-complete'), 'goal-complete')
    expectRejected(completed, user(completed, 'blocked', 'block-complete', {
      actor: 'model',
      reason: { code: 'model-reported', message: 'late' },
    }), 'goal-complete')
  })

  it('validates blocker codes, messages, and structural actor permissions', () => {
    const started = apply(empty(), create()).state
    const blockedByModel = apply(started, user(started, 'blocked', 'model-block', {
      actor: 'model',
      reason: { code: 'model-reported', message: '  The required fixture is missing.  ' },
    }))
    expect(blockedByModel.state.goal.blockedReason).toEqual({
      code: 'model-reported',
      message: 'The required fixture is missing.',
    })
    expectRejected(started, user(started, 'blocked', 'no-message', {
      actor: 'model',
      reason: { code: 'model-reported' },
    }), 'invalid-command')
    expectRejected(started, user(started, 'blocked', 'blank-message', {
      actor: 'model',
      reason: { code: 'model-reported', message: '   ' },
    }), 'invalid-command')
    for (const code of ['', 'Model-Reported', 'model_reported', '1bad', 'model-', 'round--limit']) {
      expectRejected(started, user(started, 'blocked', 'bad-code-' + code, {
        actor: 'model',
        reason: { code, message: 'blocked' },
      }), 'invalid-command')
    }
    expectRejected(started, user(started, 'blocked', 'model-policy-code', {
      actor: 'model',
      reason: { code: 'provider-limit', message: 'Provider quota reached.' },
    }), 'invalid-command')
    expectRejected(started, user(started, 'blocked', 'host-round-limit-early', {
      actor: 'host',
      reason: { code: 'round-limit', message: 'Not actually at the limit.' },
    }), 'invalid-transition')
    expectRejected(started, user(started, 'blocked', 'user-round-limit', {
      actor: 'user',
      reason: { code: 'round-limit', message: 'Not allowed.' },
    }), 'invalid-command')
    expectRejected(started, user(started, 'blocked', 'model-round-limit', {
      actor: 'model',
      reason: { code: 'round-limit', message: 'Not allowed.' },
    }), 'invalid-command')
    expectRejected(started, user(started, 'blocked', 'bad-actor', {
      actor: 'system',
      reason: { code: 'model-reported', message: 'blocked' },
    }), 'invalid-command')
    expectRejected(started, user(started, 'blocked', 'bad-reason', {
      actor: 'model',
      reason: 'missing',
    }), 'invalid-command')

    const hostBlocked = apply(started, user(started, 'blocked', 'queue-failed', {
      actor: 'host',
      reason: { code: 'queue-failed', message: 'Could not queue goal round 1.' },
    })).state
    expect(hostBlocked.goal.blockedReason).toEqual({
      code: 'queue-failed',
      message: 'Could not queue goal round 1.',
    })
    expectRejected(hostBlocked, user(hostBlocked, 'blocked', 'block-again', {
      actor: 'host',
      reason: { code: 'queue-failed', message: 'again' },
    }), 'invalid-transition')
    const userBlocked = apply(started, user(started, 'blocked', 'user-block', {
      actor: 'user',
      reason: { code: 'model-reported', message: 'User requested a stop.' },
    }))
    expect(userBlocked.state.goal.status).toBe('blocked')
  })

  it('completes from active, paused, and blocked with optional detached evidence', () => {
    const started = apply(empty(), create()).state
    const direct = apply(started, user(started, 'complete', 'complete-model', { actor: 'model' }))
    expect(direct.state.goal).toMatchObject({
      status: 'complete',
      ref: { revision: 2 },
      completion: { actor: 'model', evidence: [], revision: 2 },
    })
    expect(direct.state.goal).not.toHaveProperty('blockedReason')

    const evidence = ['Offline test receipt passed', 'Packaged smoke check exited 0']
    const paused = apply(started, user(started, 'pause', 'pause-1')).state
    const pausedComplete = apply(paused, user(paused, 'complete', 'complete-paused', { evidence }))
    evidence.push('Client mutation after submission')
    expect(pausedComplete.state.goal.completion).toEqual({
      actor: 'user',
      evidence: ['Offline test receipt passed', 'Packaged smoke check exited 0'],
      revision: 3,
    })
    expect(pausedComplete.event.command.evidence).toEqual([
      'Offline test receipt passed',
      'Packaged smoke check exited 0',
    ])

    const blocked = apply(started, user(started, 'blocked', 'block-1', {
      actor: 'host',
      reason: { code: 'prompt-rejected', message: 'Rejected before entering its step.' },
    })).state
    const blockedComplete = apply(blocked, user(blocked, 'complete', 'complete-blocked', {
      actor: 'host',
      evidence: ['Human reviewed the objective and accepted the result'],
    })).state
    expect(blockedComplete.goal.status).toBe('complete')
    expect(blockedComplete.goal).not.toHaveProperty('blockedReason')
    expect(blockedComplete.goal.completion.actor).toBe('host')
    expect(blockedComplete.goal.ref.revision).toBe(3)

    for (const badEvidence of ['not-an-array', null, ['   '], ['ok', 42]]) {
      expectRejected(started, user(started, 'complete', 'bad-evidence-' + String(badEvidence), {
        evidence: badEvidence,
      }), 'invalid-command')
    }
    expectRejected(started, user(started, 'complete', 'bad-actor', { actor: 'system' }), 'invalid-command')
  })

  it('allows explicit edits of a completed goal while retaining its completion', () => {
    const completed = apply(empty(), create()).state
    const done = apply(completed, user(completed, 'complete', 'done', {
      actor: 'host',
      evidence: ['Receipt'],
    })).state
    const edited = apply(done, user(done, 'edit', 'edit-complete', { objective: 'Clarified objective' })).state
    expect(edited.goal).toMatchObject({
      status: 'complete',
      objective: 'Clarified objective',
      completion: { actor: 'host', evidence: ['Receipt'], revision: 2 },
      ref: { sessionId, id: 'goal-1', revision: 3 },
    })
    expect(edited.goal).not.toHaveProperty('blockedReason')
  })
})

describe('session goal lifecycle v3 metering and round bookkeeping', () => {
  it('records usage without changing lifecycle revision, status, or ref validity', () => {
    const started = apply(empty(), create({ budgetTokens: 1000 }))
    const originalRef = started.state.goal.ref
    const measured = apply(started.state, usage(started.state, 'usage-1', 30))
    expect(measured.event).toMatchObject({ version: 3, seq: 2, command: { type: 'record-usage', tokens: 30 } })
    expect(measured.state.goal.ref).toEqual(originalRef)
    expect(measured.state.goal.ref.revision).toBe(1)
    expect(measured.state.goal).toMatchObject({
      status: 'active',
      usedTokens: 30,
      budgetTokens: 1000,
      roundsStarted: 0,
      roundsClosed: 0,
      openRound: null,
    })
    const repeated = apply(measured.state, usage(started.state, 'usage-2', 0))
    expect(repeated.state.goal.ref).toEqual(originalRef)
    expect(repeated.state.goal.usedTokens).toBe(30)
    expect(transitionSessionGoalV3(measured.state, usage(started.state, 'usage-1', 30))).toEqual({
      kind: 'duplicate',
      revision: 1,
      seq: 2,
    })
    expectRejected(measured.state, usage(started.state, 'usage-1', 31), 'command-conflict')

    const paused = apply(measured.state, user(started.state, 'pause', 'pause-with-old-ref'))
    expect(paused.state.goal).toMatchObject({ status: 'paused', usedTokens: 30, ref: { revision: 2 } })
    expect(transitionSessionGoalV3(paused.state, usage(started.state, 'usage-1', 30))).toEqual({
      kind: 'duplicate',
      revision: 1,
      seq: 2,
    })
    expectRejected(paused.state, usage(started.state, 'late-usage-with-old-lifecycle-ref', 5), 'stale-ref')
    const lateUsage = apply(paused.state, usage(paused.state, 'late-usage-current-ref', 5))
    expect(lateUsage.state.goal).toMatchObject({ status: 'paused', usedTokens: 35, ref: { revision: 2 } })
  })

  it('validates usage commands and rejects token overflow without changing prior state', () => {
    const started = apply(empty(), create()).state
    for (const actor of ['user', 'model']) {
      expectRejected(started, { ...usage(started, 'usage-actor-' + actor, 1), actor }, 'invalid-command')
    }
    for (const tokens of [-1, 1.5, Infinity, NaN, '1', null]) {
      expectRejected(started, { ...usage(started, 'usage-bad-' + String(tokens), 1), tokens }, 'invalid-command')
    }
    const counted = apply(started, usage(started, 'large-ledger', Number.MAX_SAFE_INTEGER)).state
    expect(counted.goal.ref.revision).toBe(1)
    expectRejected(counted, usage(counted, 'overflow', 1), 'overflow')
    expect(counted.goal.usedTokens).toBe(Number.MAX_SAFE_INTEGER)
    expect(counted.goal.ref.revision).toBe(1)
  })

  it('keeps token budget exhaustion as metering and gates resume and admission', () => {
    const started = apply(empty(), create({ budgetTokens: 100 })).state
    expect(goalBudgetStateV3(started.goal)).toEqual({
      budgetTokens: 100,
      usedTokens: 0,
      remainingTokens: 100,
      exhausted: false,
      overBy: 0,
    })
    const within = apply(started, usage(started, 'use-1', 40)).state
    expect(goalBudgetStateV3(within.goal)).toMatchObject({ remainingTokens: 60, exhausted: false, overBy: 0 })
    const admitted = apply(within, admit(within, 'admit-1')).state
    const closed = apply(admitted, close(admitted, 'close-1')).state

    const over = apply(closed, usage(closed, 'use-2', 70)).state
    expect(over.goal).toMatchObject({ status: 'active', usedTokens: 110, budgetTokens: 100, ref: { revision: 1 } })
    expect(over.goal).not.toHaveProperty('blockedReason')
    expect(goalBudgetStateV3(over.goal)).toEqual({
      budgetTokens: 100,
      usedTokens: 110,
      remainingTokens: 0,
      exhausted: true,
      overBy: 10,
    })
    expect(goalRoundStateV3(over.goal)).toMatchObject({ canAdmit: false, limitReached: false, remaining: null })
    expectRejected(over, admit(over, 'admit-over-budget'), 'budget-exhausted')
    expectRejected(over, user(over, 'resume', 'resume-over-budget'), 'budget-exhausted')

    const paused = apply(over, user(over, 'pause', 'pause-over-budget')).state
    expect(paused.goal.status).toBe('paused')
    expectRejected(paused, admit(paused, 'admit-paused'), 'invalid-transition')
    expectRejected(paused, user(paused, 'resume', 'resume-paused-over-budget'), 'budget-exhausted')

    const raised = apply(paused, user(paused, 'edit', 'raise-budget', { budgetTokens: 200 })).state
    expect(raised.goal).toMatchObject({ status: 'paused', budgetTokens: 200, usedTokens: 110, ref: { revision: 3 } })
    expect(goalBudgetStateV3(raised.goal)).toMatchObject({ remainingTokens: 90, exhausted: false, overBy: 0 })
    const resumed = apply(raised, user(raised, 'resume', 'resume-after-raise')).state
    expect(resumed.goal).toMatchObject({ status: 'active', ref: { revision: 4 } })
    const next = apply(resumed, admit(resumed, 'admit-after-raise')).state
    expect(next.goal).toMatchObject({ roundsStarted: 2, openRound: 2, ref: { revision: 4 } })
    const unlimited = apply(next, user(next, 'edit', 'remove-budget', { budgetTokens: null })).state
    expect(unlimited.goal).toMatchObject({ status: 'active', budgetTokens: null, ref: { revision: 5 } })
    expect(goalBudgetStateV3(unlimited.goal)).toEqual({
      budgetTokens: null,
      usedTokens: 110,
      remainingTokens: null,
      exhausted: false,
      overBy: 0,
    })
  })

  it('lets a paused goal complete over budget and still records late usage at the completed ref', () => {
    const started = apply(empty(), create({ budgetTokens: 50 })).state
    const paused = apply(started, user(started, 'pause', 'pause-1')).state
    const atBudget = apply(paused, usage(paused, 'prior-work', 50)).state
    expect(atBudget.goal.status).toBe('paused')
    expect(goalBudgetStateV3(atBudget.goal).exhausted).toBe(true)
    expectRejected(atBudget, user(atBudget, 'resume', 'resume-at-budget'), 'budget-exhausted')
    const proof = ['Offline command exited zero in the packaged build']
    const complete = apply(atBudget, user(atBudget, 'complete', 'done', { evidence: proof })).state
    expect(complete.goal).toMatchObject({
      status: 'complete',
      usedTokens: 50,
      completion: { actor: 'user', evidence: proof, revision: 3 },
    })
    const late = apply(complete, usage(complete, 'late-cleanup', 5)).state
    expect(late.goal).toMatchObject({
      status: 'complete',
      usedTokens: 55,
      completion: { actor: 'user', evidence: proof, revision: 3 },
      ref: { revision: 3 },
    })
    const nextBudget = apply(late, user(late, 'edit', 'edit-over-budget', { budgetTokens: 80 })).state
    expect(nextBudget.goal).toMatchObject({ status: 'complete', budgetTokens: 80, usedTokens: 55 })
    expect(goalBudgetStateV3(nextBudget.goal).exhausted).toBe(false)
  })

  it('admits round 257 with no limit, but honors a recorded 256 and an explicit stop', () => {
    const created = apply(empty(), create())
    const events = [created.event]
    let state = created.state
    for (let i = 1; i <= 256; i++) {
      const admitted = apply(state, admit(state, 'start-' + i))
      const closed = apply(admitted.state, close(admitted.state, 'close-' + i))
      events.push(admitted.event, closed.event)
      state = closed.state
    }
    const restored = replaySessionGoalV3(sessionId, JSON.parse(JSON.stringify(events)))
    expect(goalRoundStateV3(restored.goal)).toEqual({
      roundsStarted: 256, roundsClosed: 256, openRound: null,
      maxGoalRounds: null, remaining: null, limitReached: false, canAdmit: true,
    })
    expect(goalRoundLimitBlockV3(restored.goal, 'limit')).toBeUndefined()
    expectRejected(restored, user(restored, 'blocked', 'force-limit', {
      actor: 'host', reason: { code: 'round-limit' },
    }), 'invalid-transition')
    const next = apply(restored, admit(restored, 'start-257')).state
    expect(next.goal.openRound).toBe(257)
    const stopped = apply(next, user(next, 'pause', 'stop')).state
    expect(goalRoundStateV3(stopped.goal).canAdmit).toBe(false)

    const legacyCreate = { ...created.event, command: create({ maxGoalRounds: 256 }) }
    const previous = replaySessionGoalV3(sessionId, [legacyCreate, ...events.slice(1)])
    expect(goalRoundStateV3(previous.goal)).toMatchObject({ limitReached: true, remaining: 0, canAdmit: false })
    expectRejected(previous, admit(previous, 'start-257'), 'round-limit')
    expect(transitionSessionGoalV3(previous, create())).toEqual({ kind: 'duplicate', seq: 1, revision: 1 })
    expectRejected(previous, create({ maxGoalRounds: null }), 'command-conflict')
    expectRejected(previous, create({ objective: 'New work' }), 'command-conflict')
    const blocked = apply(previous, goalRoundLimitBlockV3(previous.goal, 'limit')).state
    const uncapped = apply(blocked, user(blocked, 'edit', 'remove-cap', { maxGoalRounds: null })).state
    expect(uncapped.goal).toMatchObject({ status: 'blocked', maxGoalRounds: null, roundsClosed: 256 })
    const resumed = apply(uncapped, user(uncapped, 'resume', 'continue')).state
    expect(apply(resumed, admit(resumed, 'start-257')).state.goal.openRound).toBe(257)
  })

  it('admits and closes rounds without changing lifecycle revision', () => {
    const started = apply(empty(), create({ maxGoalRounds: 2 }))
    let state = started.state
    expect(goalRoundStateV3(state.goal)).toEqual({
      roundsStarted: 0,
      roundsClosed: 0,
      openRound: null,
      maxGoalRounds: 2,
      remaining: 2,
      limitReached: false,
      canAdmit: true,
    })
    const admitted = apply(state, admit(state, 'admit-1'))
    expect(admitted.event).toMatchObject({ version: 3, seq: 2, command: { type: 'admit-round', actor: 'host' } })
    state = admitted.state
    expect(state.goal).toMatchObject({
      status: 'active',
      roundsStarted: 1,
      roundsClosed: 0,
      openRound: 1,
      ref: { sessionId, id: 'goal-1', revision: 1 },
    })
    expect(goalRoundStateV3(state.goal)).toMatchObject({ remaining: 1, limitReached: false, canAdmit: false })
    expectRejected(state, admit(state, 'admit-while-open'), 'round-in-progress')
    const closed = apply(state, close(state, 'close-1'))
    expect(closed.event.seq).toBe(3)
    state = closed.state
    expect(state.goal).toMatchObject({
      status: 'active',
      roundsStarted: 1,
      roundsClosed: 1,
      openRound: null,
      ref: { revision: 1 },
    })
    expectRejected(state, close(state, 'close-without-open'), 'no-open-round')
    const second = apply(state, admit(state, 'admit-2')).state
    expect(second.goal).toMatchObject({
      roundsStarted: 2,
      roundsClosed: 1,
      openRound: 2,
      status: 'active',
      ref: { revision: 1 },
    })
    const done = apply(second, close(second, 'close-2')).state
    expect(done.goal).toMatchObject({
      roundsStarted: 2,
      roundsClosed: 2,
      openRound: null,
      status: 'active',
      ref: { revision: 1 },
    })
    expect(goalRoundStateV3(done.goal)).toMatchObject({
      remaining: 0,
      limitReached: true,
      canAdmit: false,
    })
    expectRejected(done, admit(done, 'admit-3'), 'round-limit')
    expectRejected(done, user(done, 'resume', 'resume-at-cap'), 'round-limit')
    // The old lifecycle ref remains valid because admissions and closes never bumped it.
    expect(apply(done, user(started.state, 'pause', 'pause-at-cap')).state.goal).toMatchObject({
      status: 'paused',
      roundsStarted: 2,
      roundsClosed: 2,
      ref: { revision: 2 },
    })
  })

  it('blocks at the round cap deterministically with round-limit and allows recovery by raising the cap', () => {
    let state = apply(empty(), create({ maxGoalRounds: 1 })).state
    state = apply(state, admit(state, 'admit-1')).state
    expect(goalRoundLimitBlockV3(state.goal, 'block-1')).toBeUndefined()
    state = apply(state, close(state, 'close-1')).state
    expect(state.goal.ref.revision).toBe(1)
    expect(goalRoundLimitBlockV3(state.goal, ' ')).toBeUndefined()
    const blockCommand = goalRoundLimitBlockV3(state.goal, 'block-1')
    expect(blockCommand).toEqual({
      type: 'blocked',
      commandId: 'block-1',
      actor: 'host',
      expected: { sessionId, id: 'goal-1', revision: 1 },
      reason: { code: 'round-limit', message: 'Goal reached its configured limit of 1 rounds.' },
    })
    const blocked = apply(state, blockCommand)
    expect(blocked.event).toMatchObject({ version: 3, seq: 4, command: { type: 'blocked', actor: 'host' } })
    state = blocked.state
    expect(state.goal).toMatchObject({
      status: 'blocked',
      blockedReason: { code: 'round-limit', message: 'Goal reached its configured limit of 1 rounds.' },
      roundsStarted: 1,
      roundsClosed: 1,
      openRound: null,
      ref: { revision: 2 },
    })
    expect(goalRoundLimitBlockV3(state.goal, 'block-again')).toBeUndefined()
    expectRejected(state, admit(state, 'admit-blocked'), 'invalid-transition')
    expectRejected(state, user(state, 'resume', 'resume-blocked-at-cap'), 'round-limit')
    expectRejected(state, user(state, 'blocked', 'block-again', {
      actor: 'host',
      reason: { code: 'round-limit' },
    }), 'invalid-transition')

    const raised = apply(state, user(state, 'edit', 'raise-cap', { maxGoalRounds: 2 })).state
    expect(raised.goal).toMatchObject({
      status: 'blocked',
      maxGoalRounds: 2,
      blockedReason: { code: 'round-limit', message: 'Goal reached its configured limit of 1 rounds.' },
      ref: { revision: 3 },
    })
    const resumed = apply(raised, user(raised, 'resume', 'resume-after-raise')).state
    expect(resumed.goal).toMatchObject({ status: 'active', maxGoalRounds: 2, ref: { revision: 4 } })
    expect(resumed.goal).not.toHaveProperty('blockedReason')
    const admitted = apply(resumed, admit(resumed, 'admit-2')).state
    expect(admitted.goal).toMatchObject({ roundsStarted: 2, openRound: 2, ref: { revision: 4 } })
    const closed = apply(admitted, close(admitted, 'close-2')).state
    expect(closed.goal.ref.revision).toBe(4)
    expect(goalRoundLimitBlockV3(closed.goal, 'block-2')).toMatchObject({
      reason: { code: 'round-limit', message: 'Goal reached its configured limit of 2 rounds.' },
    })
  })

  it('fills the canonical round-limit message when a host omits it', () => {
    let state = apply(empty(), create({ maxGoalRounds: 1 })).state
    state = apply(state, admit(state, 'admit-1')).state
    state = apply(state, close(state, 'close-1')).state
    const blocked = apply(state, user(state, 'blocked', 'manual-round-limit', {
      actor: 'host',
      reason: { code: 'round-limit' },
    }))
    expect(blocked.state.goal.blockedReason).toEqual({
      code: 'round-limit',
      message: 'Goal reached its configured limit of 1 rounds.',
    })
  })

  it('allows closing a late round after pause or completion and clears the open round', () => {
    let state = apply(empty(), create({ maxGoalRounds: 3 })).state
    state = apply(state, admit(state, 'admit-1')).state
    const paused = apply(state, user(state, 'pause', 'pause-during-round')).state
    expect(paused.goal).toMatchObject({ status: 'paused', openRound: 1, roundsStarted: 1, roundsClosed: 0 })
    expectRejected(paused, admit(paused, 'admit-paused'), 'invalid-transition')
    const closedLate = apply(paused, close(paused, 'close-late')).state
    expect(closedLate.goal).toMatchObject({
      status: 'paused',
      openRound: null,
      roundsStarted: 1,
      roundsClosed: 1,
      ref: { revision: 2 },
    })
    const resumed = apply(closedLate, user(closedLate, 'resume', 'resume-after-late-close')).state
    const second = apply(resumed, admit(resumed, 'admit-2')).state
    const completed = apply(second, user(second, 'complete', 'complete-during-round', { actor: 'model' })).state
    expect(completed.goal).toMatchObject({
      status: 'complete',
      openRound: 2,
      roundsStarted: 2,
      roundsClosed: 1,
      completion: { actor: 'model', evidence: [], revision: 4 },
    })
    expectRejected(completed, admit(completed, 'admit-complete'), 'goal-complete')
    const closedAfterComplete = apply(completed, close(completed, 'close-after-complete')).state
    expect(closedAfterComplete.goal).toMatchObject({
      status: 'complete',
      openRound: null,
      roundsStarted: 2,
      roundsClosed: 2,
      completion: { actor: 'model', evidence: [], revision: 4 },
      ref: { revision: 4 },
    })
    expectRejected(closedAfterComplete, close(closedAfterComplete, 'close-again'), 'no-open-round')
  })

  it('restricts round bookkeeping commands to the host and to exact current refs', () => {
    const state = apply(empty(), create({ maxGoalRounds: 2 })).state
    for (const actor of ['user', 'model']) {
      expectRejected(state, { ...admit(state, 'admit-' + actor), actor }, 'invalid-command')
      expectRejected(state, { ...close(state, 'close-' + actor), actor }, 'invalid-command')
    }
    expectRejected(state, { ...admit(state, 'admit-stale'), expected: { ...state.goal.ref, revision: 2 } }, 'stale-ref')
    expectRejected(state, { ...close(state, 'close-stale'), expected: { ...state.goal.ref, id: 'other' } }, 'stale-ref')
    expectRejected(state, {
      ...close(state, 'close-wrong-ref'),
      expected: { ...state.goal.ref, id: 'ghost' },
    }, 'stale-ref')
    expectRejected(empty(), {
      type: 'admit-round',
      commandId: 'admit-empty',
      actor: 'host',
      expected: { sessionId, id: 'goal-1', revision: 1 },
    }, 'stale-ref')
    expectRejected(empty(), {
      type: 'close-round',
      commandId: 'close-empty',
      actor: 'host',
      expected: { sessionId, id: 'goal-1', revision: 1 },
    }, 'stale-ref')
  })
})

describe('session goal lifecycle v3 duplicate receipts and replay', () => {
  it('returns duplicate receipts across later changes and rejects reused command IDs', () => {
    const started = apply(empty(), create())
    const pauseCommand = user(started.state, 'pause', 'pause-1')
    const paused = apply(started.state, pauseCommand)
    const resumed = apply(paused.state, user(paused.state, 'resume', 'resume-1'))
    const blocked = apply(resumed.state, user(resumed.state, 'blocked', 'block-1', {
      actor: 'model',
      reason: { code: 'model-reported', message: 'Missing input.' },
    }))
    expect(transitionSessionGoalV3(blocked.state, create())).toEqual({ kind: 'duplicate', revision: 1, seq: 1 })
    expect(transitionSessionGoalV3(blocked.state, pauseCommand)).toEqual({ kind: 'duplicate', revision: 2, seq: 2 })
    expect(transitionSessionGoalV3(blocked.state, { ...pauseCommand, expected: blocked.state.goal.ref })).toEqual({
      kind: 'rejected',
      reason: 'command-conflict',
    })
    expectRejected(blocked.state, { ...pauseCommand, actor: 'host' }, 'command-conflict')
    expectRejected(blocked.state, { ...pauseCommand, type: 'resume' }, 'command-conflict')
    const fresh = apply(blocked.state, user(blocked.state, 'resume', 'resume-2'))
    expect(fresh.event.seq).toBe(5)
    expect(fresh.state.goal.ref.revision).toBe(5)

    const metered = apply(started.state, usage(started.state, 'usage-1', 10))
    expect(transitionSessionGoalV3(metered.state, usage(started.state, 'usage-1', 10))).toEqual({
      kind: 'duplicate',
      revision: 1,
      seq: 2,
    })
    expect(metered.state.goal.usedTokens).toBe(10)
    expect(metered.state.goal.ref.revision).toBe(1)
  })

  it('replays v3 journals, tolerates exact duplicate events, and restores receipts', () => {
    let state = empty()
    const events = []
    const push = (result) => {
      expect(result.kind).toBe('applied')
      state = result.state
      events.push(result.event)
      return result
    }
    push(apply(state, create({ commandId: 'goal-1', maxGoalRounds: 3, budgetTokens: 500 })))
    push(apply(state, user(state, 'edit', 'edit-1', { objective: 'Ship v3 lifecycle' })))
    push(apply(state, admit(state, 'admit-1')))
    push(apply(state, usage(state, 'usage-1', 40)))
    push(apply(state, close(state, 'close-1')))
    push(apply(state, user(state, 'pause', 'pause-1')))
    const pauseEvent = events.at(-1)
    push(apply(state, user(state, 'resume', 'resume-1')))
    push(apply(state, user(state, 'blocked', 'block-1', {
      actor: 'model',
      reason: { code: 'model-reported', message: 'Waiting for review.' },
    })))
    push(apply(state, user(state, 'complete', 'complete-1', {
      actor: 'host',
      evidence: ['Review receipt passed'],
    })))
    push(apply(state, create({ commandId: 'goal-2', expected: state.goal.ref, maxGoalRounds: 2 })))
    push(apply(state, admit(state, 'admit-2')))
    push(apply(state, usage(state, 'usage-2', 10)))
    push(apply(state, close(state, 'close-2')))
    push(apply(state, user(state, 'complete', 'complete-2', { actor: 'model' })))
    push(apply(state, usage(state, 'usage-late', 5)))

    const journal = JSON.parse(JSON.stringify([...events, pauseEvent]))
    const restored = replaySessionGoalV3(sessionId, journal)
    expect(Object.keys(restored)).toEqual(['sessionId', 'goal'])
    expect(restored.goal).toEqual(state.goal)
    expect(restored.goal).toMatchObject({
      ref: { sessionId, id: 'goal-2', revision: 2 },
      status: 'complete',
      completion: { actor: 'model', evidence: [], revision: 2 },
      usedTokens: 15,
      roundsStarted: 1,
      roundsClosed: 1,
      openRound: null,
    })
    expect(transitionSessionGoalV3(restored, pauseEvent.command)).toEqual({
      kind: 'duplicate',
      revision: 3,
      seq: 6,
    })
    expectRejected(restored, {
      ...user(restored, 'edit', 'edit-1', { objective: 'Different objective' }),
    }, 'command-conflict')
    const originalUsage2 = journal.find((event) => event.command.commandId === 'usage-2').command
    expect(transitionSessionGoalV3(restored, originalUsage2)).toEqual({ kind: 'duplicate', revision: 1, seq: 12 })
    expectRejected(restored, { ...originalUsage2, tokens: 11 }, 'command-conflict')
  })

  it('allows a fresh command after replay using the next journal sequence and lifecycle revision', () => {
    const created = apply(empty(), create({ maxGoalRounds: 2 }))
    const paused = apply(created.state, user(created.state, 'pause', 'pause-1'))
    const restored = replaySessionGoalV3(sessionId, [created.event, paused.event, paused.event])
    expect(restored.goal).toEqual(paused.state.goal)
    expect(transitionSessionGoalV3(restored, paused.event.command)).toEqual({
      kind: 'duplicate',
      revision: 2,
      seq: 2,
    })
    const resumed = apply(restored, user(restored, 'resume', 'resume-after-reopen'))
    expect(resumed.event.seq).toBe(3)
    expect(resumed.state.goal.ref.revision).toBe(3)
    expect(replaySessionGoalV3(sessionId, [created.event, paused.event, paused.event, resumed.event]).goal).toEqual(
      resumed.state.goal,
    )
  })

  it('rejects malformed envelopes, commands, ordering, conflicts, and invalid transitions on replay', () => {
    const created = apply(empty(), create({ commandId: 'goal-1' }))
    const paused = apply(created.state, user(created.state, 'pause', 'pause-1'))
    expect(() => replaySessionGoalV3('', [])).toThrow('session ID')
    for (const version of [1, 2, 4, undefined, '3']) {
      expect(() => replaySessionGoalV3(sessionId, [{ ...created.event, version }])).toThrow('event envelope')
    }
    expect(() => replaySessionGoalV3(sessionId, [{ ...created.event, sessionId: 'other' }])).toThrow('event envelope')
    for (const seq of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => replaySessionGoalV3(sessionId, [{ ...created.event, seq }])).toThrow('event envelope')
    }
    expect(() => replaySessionGoalV3(sessionId, [null])).toThrow('event envelope')
    expect(() => replaySessionGoalV3(sessionId, [{ ...created.event, command: undefined }])).toThrow('event command')
    expect(() => replaySessionGoalV3(sessionId, [{
      ...created.event,
      command: { ...created.event.command, type: 'clear' },
    }])).toThrow('event command')
    expect(() => replaySessionGoalV3(sessionId, [{
      ...created.event,
      command: { ...created.event.command, objective: ' ' },
    }])).toThrow('event command')
    expect(() => replaySessionGoalV3(sessionId, [{ ...created.event, seq: 2 }])).toThrow('Out-of-order')
    expect(() => replaySessionGoalV3(sessionId, [paused.event])).toThrow('Out-of-order')
    expect(() => replaySessionGoalV3(sessionId, [created.event, { ...paused.event, seq: 3 }])).toThrow('Out-of-order')
    expect(() => replaySessionGoalV3(sessionId, [created.event, paused.event, {
      ...paused.event,
      command: { ...paused.event.command, type: 'resume' },
    }])).toThrow('Conflicting')
    expect(() => replaySessionGoalV3(sessionId, [created.event, {
      ...paused.event,
      command: { ...paused.event.command, actor: 'model' },
    }])).toThrow('event command')
    expect(() => replaySessionGoalV3(sessionId, [created.event, {
      ...created.event,
      command: { ...created.event.command, objective: 'Different' },
    }])).toThrow('Conflicting')
    expect(() => replaySessionGoalV3(sessionId, [created.event, { ...created.event, seq: 2 }])).toThrow('Conflicting')
    expect(() => replaySessionGoalV3(sessionId, [created.event, {
      ...paused.event,
      command: { ...paused.event.command, expected: { ...paused.event.command.expected, revision: 9 } },
    }])).toThrow('Invalid session goal v3 history: stale-ref.')
    expect(() => replaySessionGoalV3(sessionId, [created.event, paused.event, {
      version: 3,
      sessionId,
      seq: 3,
      command: {
        type: 'pause',
        commandId: 'pause-2',
        actor: 'user',
        expected: paused.state.goal.ref,
      },
    }])).toThrow('Invalid session goal v3 history: invalid-transition.')

    const large = apply(created.state, usage(created.state, 'large', Number.MAX_SAFE_INTEGER))
    expect(() => replaySessionGoalV3(sessionId, [created.event, large.event, {
      version: 3,
      sessionId,
      seq: 3,
      command: {
        type: 'record-usage',
        commandId: 'overflow',
        actor: 'host',
        expected: { sessionId, id: 'goal-1', revision: 1 },
        tokens: 1,
      },
    }])).toThrow('Invalid session goal v3 history: overflow.')
  })

  it('never mixes v1/v2 and v3 journals in either reader', () => {
    const v3 = apply(empty(), create({ commandId: 'goal-v3' }))
    const legacyState = replaySessionGoal(sessionId)
    const legacy = transitionSessionGoal(legacyState, {
      type: 'create',
      actor: 'user',
      commandId: 'goal-v1',
      expected: null,
      objective,
    })
    expect(legacy.kind).toBe('applied')
    expect(legacy.event.version).toBe(1)
    expect(() => replaySessionGoalV3(sessionId, [legacy.event])).toThrow('event envelope')
    expect(() => replaySessionGoalV3(sessionId, [v3.event, legacy.event])).toThrow('event envelope')
    expect(() => replaySessionGoal(sessionId, [v3.event])).toThrow('event envelope')
    expect(() => replaySessionGoal(sessionId, [legacy.event, v3.event])).toThrow('event envelope')
    expect(legacyState.goal).toBeNull()
    expect(v3.state.goal.ref).toEqual({ sessionId, id: 'goal-v3', revision: 1 })
  })

  it('does not retain references to mutable command inputs', () => {
    const started = apply(empty(), create()).state
    const target = started.goal.ref
    const evidence = ['Receipt A']
    const complete = apply(started, {
      type: 'complete',
      actor: 'user',
      commandId: 'done',
      expected: target,
      evidence,
    })
    evidence.push('Receipt B')
    expect(complete.state.goal.completion.evidence).toEqual(['Receipt A'])
    expect(complete.event.command.evidence).toEqual(['Receipt A'])
    expect(complete.state.goal.ref).toEqual({ sessionId, id: 'goal-1', revision: 2 })
    expect(Object.isFrozen(complete.state.goal)).toBe(true)
    expect(Object.isFrozen(complete.state.goal.completion)).toBe(true)
    expect(Object.isFrozen(complete.state.goal.completion.evidence)).toBe(true)
    expect(Object.isFrozen(complete.state.goal.ref)).toBe(true)
    expect(Object.isFrozen(complete.event.command)).toBe(true)
  })
})
