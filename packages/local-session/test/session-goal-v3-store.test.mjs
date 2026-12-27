import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import {
  SESSION_GOAL_V3_JOURNAL_KIND as PUBLIC_KIND,
  sessionGoalV3 as publicSessionGoalV3,
} from '@ih-neo/local-session'
import {
  goalRoundLimitBlockV3,
  replaySessionGoal,
  transitionSessionGoal,
} from '@ih-neo/session-goal'
import { featureJournal } from '../src/feature-journal.mjs'
import { sessionGoal } from '../src/session-goal.mjs'
import {
  SESSION_GOAL_V3_JOURNAL_KIND,
  sessionGoalV3,
} from '../src/session-goal-v3.mjs'

const SESSION = 'goal-v3-session'
const BIRTH = 'b'.repeat(64)
const header = (sessionId = SESSION, birth = BIRTH) => ({
  kind: SESSION_GOAL_V3_JOURNAL_KIND,
  schema: 1,
  sessionId,
  birth,
})

async function fixture(options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-goal-v3-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const root = path.join(directory, 'goals-v3')
  const legacyRoot = path.join(directory, 'goals')
  const storage = options.storage ?? neoCommitLog
  const healthy = { value: true }
  let assertions = 0
  async function assertWorkspace() {
    assertions++
    if (!healthy.value)
      throw Object.assign(new Error('workspace changed'), { code: 'WORKSPACE_CHANGED' })
  }
  const open = (overrides = {}) =>
    sessionGoalV3(
      storage,
      overrides.root ?? root,
      overrides.sessionId ?? SESSION,
      overrides.birth ?? BIRTH,
      overrides.assertWorkspace ?? assertWorkspace,
    )
  return {
    directory,
    root,
    legacyRoot,
    open,
    healthy,
    assertions: () => assertions,
  }
}

const createCmd = (extra = {}) => ({
  type: 'create',
  actor: 'user',
  commandId: 'goal-1',
  expected: null,
  objective: 'Ship the v3 goal store',
  maxGoalRounds: 4,
  budgetTokens: 1000,
  ...extra,
})
const editCmd = (ref, extra = {}) => ({
  type: 'edit',
  actor: 'user',
  commandId: 'edit-1',
  expected: ref,
  ...extra,
})
const pauseCmd = (ref, extra = {}) => ({
  type: 'pause',
  actor: 'user',
  commandId: 'pause-1',
  expected: ref,
  ...extra,
})
const resumeCmd = (ref, extra = {}) => ({
  type: 'resume',
  actor: 'user',
  commandId: 'resume-1',
  expected: ref,
  ...extra,
})
const completeCmd = (ref, extra = {}) => ({
  type: 'complete',
  actor: 'host',
  commandId: 'complete-1',
  expected: ref,
  evidence: ['tests pass'],
  ...extra,
})
const usageCmd = (ref, commandId, tokens) => ({
  type: 'record-usage',
  actor: 'host',
  commandId,
  expected: ref,
  tokens,
})
const admitCmd = (ref, commandId) => ({
  type: 'admit-round',
  actor: 'host',
  commandId,
  expected: ref,
})
const closeCmd = (ref, commandId) => ({
  type: 'close-round',
  actor: 'host',
  commandId,
  expected: ref,
})

function faultyStorage() {
  let loseNext = false
  const wrap = (log) => ({
    header: () => log.header(),
    records: () => log.records(),
    close: () => log.close(),
    async append(build) {
      const saved = await log.append(build)
      if (loseNext) {
        loseNext = false
        throw new Error('synthetic lost acknowledgement')
      }
      return saved
    },
  })
  return {
    CommitLogNotFoundError: neoCommitLog.CommitLogNotFoundError,
    CommitLogConflictError: neoCommitLog.CommitLogConflictError,
    async openCommitLog(options, mode) {
      return wrap(await neoCommitLog.openCommitLog(options, mode))
    },
    async createCommitLog(options, input) {
      return wrap(await neoCommitLog.createCommitLog(options, input))
    },
    loseNext() {
      loseNext = true
    },
  }
}

describe('durable session goal v3 store', () => {
  it('is exported from the package public entry', () => {
    expect(publicSessionGoalV3).toBe(sessionGoalV3)
    expect(PUBLIC_KIND).toBe(SESSION_GOAL_V3_JOURNAL_KIND)
    expect(SESSION_GOAL_V3_JOURNAL_KIND).toBe('ih-neo/session-goal-v3')
  })

  it('reads an empty journal without creating storage and exposes goal, budget and round state', async () => {
    const f = await fixture()
    const store = f.open()
    expect(await store.read()).toBeNull()
    expect(await store.lookup('goal-1')).toBeNull()
    expect(await store.state()).toEqual({
      sessionId: SESSION,
      goal: null,
      seq: 0,
      budget: null,
      rounds: null,
    })
    expect(await readdir(f.directory)).toEqual([])
    expect(f.assertions()).toBe(3)
  })

  it('retains a persisted 256 on replay and only removes it through an explicit edit', async () => {
    const f = await fixture()
    const raw = featureJournal(neoCommitLog, f.root, BIRTH, header())
    const prior = createCmd({ maxGoalRounds: 256, activationDigest: 'a'.repeat(64) })
    await raw.append(0, { version: 3, sessionId: SESSION, seq: 1, command: prior })
    const retry = { ...prior }
    delete retry.maxGoalRounds
    expect(await f.open().apply(retry)).toMatchObject({
      status: 'duplicate', seq: 1, goal: { maxGoalRounds: 256 }, event: { command: prior },
    })
    for (const changed of [{ maxGoalRounds: null }, { maxGoalRounds: 5 }, { activationDigest: 'b'.repeat(64) }])
      await expect(f.open().apply({ ...retry, ...changed })).rejects.toMatchObject({ reason: 'command-conflict' })
    const before = await f.open().state()
    expect(before).toMatchObject({ seq: 1, rounds: { remaining: 256 } })
    await f.open().apply(editCmd(before.goal.ref, { maxGoalRounds: null }))
    expect(await f.open().state()).toMatchObject({
      seq: 2, goal: { maxGoalRounds: null, budgetTokens: 1000 }, rounds: { remaining: null, canAdmit: true },
    })
    expect(await f.open().finalizeRoundLimit('not-due')).toBeNull()
    expect(await f.open().lookup(prior.commandId)).toEqual(prior)
  })

  it('creates, edits, pauses, resumes, blocks, completes, and starts a new goal id', async () => {
    const f = await fixture()
    const store = f.open()
    const created = await store.apply(createCmd({ objective: '  Ship the v3 goal store  ' }))
    expect(created).toEqual({
      status: 'applied',
      commandId: 'goal-1',
      seq: 1,
      revision: 1,
      event: {
        version: 3,
        sessionId: SESSION,
        seq: 1,
        command: {
          type: 'create',
          commandId: 'goal-1',
          actor: 'user',
          expected: null,
          objective: 'Ship the v3 goal store',
          maxGoalRounds: 4,
          budgetTokens: 1000,
        },
      },
      goal: {
        ref: { sessionId: SESSION, id: 'goal-1', revision: 1 },
        objective: 'Ship the v3 goal store',
        status: 'active',
        roundsStarted: 0,
        roundsClosed: 0,
        openRound: null,
        maxGoalRounds: 4,
        budgetTokens: 1000,
        usedTokens: 0,
      },
      budget: { budgetTokens: 1000, usedTokens: 0, remainingTokens: 1000, exhausted: false, overBy: 0 },
      rounds: {
        roundsStarted: 0,
        roundsClosed: 0,
        openRound: null,
        maxGoalRounds: 4,
        remaining: 4,
        limitReached: false,
        canAdmit: true,
      },
    })
    expect(await store.read()).toEqual(created.goal)
    expect(await store.state()).toEqual({
      sessionId: SESSION,
      goal: created.goal,
      seq: 1,
      budget: created.budget,
      rounds: created.rounds,
    })
    expect(await store.lookup('goal-1')).toEqual(created.event.command)

    const edited = await store.apply(
      editCmd(created.goal.ref, {
        commandId: 'edit-1',
        objective: '  Ship the reviewed v3 goal store  ',
        maxGoalRounds: 4,
        budgetTokens: 500,
      }),
    )
    expect(edited).toMatchObject({ status: 'applied', seq: 2, revision: 2 })
    expect(edited.goal).toMatchObject({
      ref: { sessionId: SESSION, id: 'goal-1', revision: 2 },
      objective: 'Ship the reviewed v3 goal store',
      status: 'active',
      maxGoalRounds: 4,
      budgetTokens: 500,
      usedTokens: 0,
    })
    expect(edited.budget).toEqual({
      budgetTokens: 500,
      usedTokens: 0,
      remainingTokens: 500,
      exhausted: false,
      overBy: 0,
    })

    const paused = await store.apply({ ...pauseCmd(edited.goal.ref, { commandId: 'pause-1' }), actor: 'host' })
    expect(paused.goal).toMatchObject({ status: 'paused', ref: { revision: 3 } })
    expect(paused.rounds?.canAdmit).toBe(false)

    const editedPaused = await store.apply(
      editCmd(paused.goal.ref, { commandId: 'edit-2', maxGoalRounds: 3, budgetTokens: null }),
    )
    expect(editedPaused.goal).toMatchObject({
      status: 'paused',
      maxGoalRounds: 3,
      budgetTokens: null,
      ref: { revision: 4, id: 'goal-1' },
    })
    expect(editedPaused.budget).toEqual({
      budgetTokens: null,
      usedTokens: 0,
      remainingTokens: null,
      exhausted: false,
      overBy: 0,
    })

    const resumed = await store.apply(resumeCmd(editedPaused.goal.ref, { commandId: 'resume-1' }))
    expect(resumed.goal).toMatchObject({ status: 'active', ref: { revision: 5 } })
    expect(resumed.rounds).toMatchObject({ canAdmit: true, remaining: 3 })

    const blocked = await store.apply({
      type: 'blocked',
      actor: 'model',
      commandId: 'block-1',
      expected: resumed.goal.ref,
      reason: { code: 'model-reported', message: '  Need a human decision  ' },
    })
    expect(blocked.goal).toMatchObject({
      status: 'blocked',
      ref: { revision: 6 },
      blockedReason: { code: 'model-reported', message: 'Need a human decision' },
    })
    expect(blocked.rounds?.canAdmit).toBe(false)

    const resumedAgain = await store.apply(resumeCmd(blocked.goal.ref, { commandId: 'resume-2' }))
    expect(resumedAgain.goal).toMatchObject({ status: 'active', ref: { revision: 7 } })
    expect(resumedAgain.goal).not.toHaveProperty('blockedReason')

    const completed = await store.apply(
      completeCmd(resumedAgain.goal.ref, {
        commandId: 'complete-1',
        evidence: ['tests pass', 'review OK'],
      }),
    )
    expect(completed.goal).toMatchObject({
      status: 'complete',
      ref: { revision: 8 },
      completion: { actor: 'host', evidence: ['tests pass', 'review OK'], revision: 8 },
    })
    expect(completed.rounds?.canAdmit).toBe(false)

    const second = await store.apply(
      createCmd({
        commandId: 'goal-2',
        expected: completed.goal.ref,
        objective: 'Second goal',
        maxGoalRounds: 2,
        budgetTokens: undefined,
      }),
    )
    expect(second).toMatchObject({ status: 'applied', seq: 9, revision: 1, commandId: 'goal-2' })
    expect(second.goal).toMatchObject({
      ref: { sessionId: SESSION, id: 'goal-2', revision: 1 },
      objective: 'Second goal',
      status: 'active',
      maxGoalRounds: 2,
      budgetTokens: null,
      usedTokens: 0,
      roundsStarted: 0,
      roundsClosed: 0,
      openRound: null,
    })
    expect(second.goal).not.toHaveProperty('completion')
    expect(second.event).toMatchObject({ seq: 9, command: { expected: { id: 'goal-1', revision: 8 } } })

    const original = await store.apply(createCmd())
    expect(original).toEqual({ ...created, status: 'duplicate' })
    expect(await store.read()).toEqual(second.goal)
    expect((await store.state()).seq).toBe(9)
  })

  it('keeps lifecycle revision fixed across usage, round admission, closure and budget exhaustion', async () => {
    const f = await fixture()
    const store = f.open()
    const created = await store.apply(createCmd())
    const ref = created.goal.ref
    let seq = created.seq
    for (let round = 1; round <= 3; round++) {
      const usage = await store.apply(usageCmd(ref, `usage-${round}`, 10))
      expect(usage).toMatchObject({ status: 'applied', seq: ++seq, revision: 1 })
      expect(usage.goal.ref).toEqual(ref)
      expect(usage.goal).toMatchObject({ status: 'active', usedTokens: round * 10 })

      const admitted = await store.apply(admitCmd(ref, `admit-${round}`))
      expect(admitted).toMatchObject({ status: 'applied', seq: ++seq, revision: 1 })
      expect(admitted.goal.ref).toEqual(ref)
      expect(admitted.goal).toMatchObject({ roundsStarted: round, roundsClosed: round - 1, openRound: round })
      expect(admitted.rounds).toEqual({
        roundsStarted: round,
        roundsClosed: round - 1,
        openRound: round,
        maxGoalRounds: 4,
        remaining: 4 - round,
        limitReached: false,
        canAdmit: false,
      })

      const closed = await store.apply(closeCmd(ref, `close-${round}`))
      expect(closed).toMatchObject({ status: 'applied', seq: ++seq, revision: 1 })
      expect(closed.goal.ref).toEqual(ref)
      expect(closed.goal).toMatchObject({ roundsStarted: round, roundsClosed: round, openRound: null })
    }
    const extra = await store.apply(usageCmd(ref, 'usage-extra', 50))
    expect(extra).toMatchObject({ status: 'applied', seq: ++seq, revision: 1 })
    expect(extra.goal.ref).toEqual(ref)
    expect(extra.goal).toMatchObject({ status: 'active', usedTokens: 80 })

    const atRevisionOne = await store.state()
    expect(atRevisionOne.seq).toBe(11)
    expect(atRevisionOne.goal.ref).toEqual(ref)
    expect(atRevisionOne.goal).toMatchObject({
      status: 'active',
      roundsStarted: 3,
      roundsClosed: 3,
      openRound: null,
      usedTokens: 80,
      budgetTokens: 1000,
    })
    expect(atRevisionOne.budget).toEqual({
      budgetTokens: 1000,
      usedTokens: 80,
      remainingTokens: 920,
      exhausted: false,
      overBy: 0,
    })
    expect(atRevisionOne.rounds).toEqual({
      roundsStarted: 3,
      roundsClosed: 3,
      openRound: null,
      maxGoalRounds: 4,
      remaining: 1,
      limitReached: false,
      canAdmit: true,
    })

    const exhausted = await store.apply(usageCmd(ref, 'usage-exhaust', 920))
    expect(exhausted).toMatchObject({ status: 'applied', seq: ++seq, revision: 1 })
    expect(exhausted.goal.ref).toEqual(ref)
    expect(exhausted.goal.usedTokens).toBe(1000)
    expect(exhausted.budget).toEqual({
      budgetTokens: 1000,
      usedTokens: 1000,
      remainingTokens: 0,
      exhausted: true,
      overBy: 0,
    })
    expect(exhausted.rounds?.canAdmit).toBe(false)

    await expect(store.apply(admitCmd(ref, 'admit-over-budget'))).rejects.toMatchObject({
      code: 'GOAL_V3_COMMAND_REJECTED',
      reason: 'budget-exhausted',
    })
    expect((await store.state()).seq).toBe(seq)

    const raised = await store.apply(editCmd(ref, { commandId: 'edit-budget', budgetTokens: 2000 }))
    expect(raised).toMatchObject({ status: 'applied', seq: ++seq, revision: 2 })
    expect(raised.goal).toMatchObject({ status: 'active', budgetTokens: 2000, usedTokens: 1000 })
    expect(raised.budget).toEqual({
      budgetTokens: 2000,
      usedTokens: 1000,
      remainingTokens: 1000,
      exhausted: false,
      overBy: 0,
    })
    expect(raised.rounds?.canAdmit).toBe(true)
  })

  it('finalizes the round cap only through an explicit host command id and blocks idempotently', async () => {
    const f = await fixture()
    const store = f.open()
    const created = await store.apply(createCmd({ maxGoalRounds: 2, budgetTokens: 1000 }))
    const ref = created.goal.ref
    let seq = 1
    for (const round of [1, 2]) {
      expect((await store.apply(admitCmd(ref, `admit-${round}`))).seq).toBe(++seq)
      if (round === 1) {
        expect((await store.apply(closeCmd(ref, `close-${round}`))).seq).toBe(++seq)
        continue
      }
      const open = await store.state()
      expect(open.goal).toMatchObject({ status: 'active', openRound: 2, roundsStarted: 2, roundsClosed: 1 })
      expect(open.rounds).toEqual({
        roundsStarted: 2,
        roundsClosed: 1,
        openRound: 2,
        maxGoalRounds: 2,
        remaining: 0,
        limitReached: true,
        canAdmit: false,
      })
      expect(goalRoundLimitBlockV3(open.goal, 'limit-1')).toBeUndefined()
      expect(await store.finalizeRoundLimit('limit-1')).toBeNull()
      expect((await store.state()).seq).toBe(seq)
    }
    expect((await store.apply(closeCmd(ref, 'close-2'))).seq).toBe(++seq)
    const due = await store.state()
    expect(due.goal).toMatchObject({ status: 'active', openRound: null, roundsStarted: 2, roundsClosed: 2 })
    expect(goalRoundLimitBlockV3(due.goal, 'limit-1')).toEqual({
      type: 'blocked',
      commandId: 'limit-1',
      actor: 'host',
      expected: ref,
      reason: { code: 'round-limit', message: 'Goal reached its configured limit of 2 rounds.' },
    })

    const blocked = await store.finalizeRoundLimit('limit-1')
    expect(blocked).toMatchObject({ status: 'applied', commandId: 'limit-1', seq: ++seq, revision: 2 })
    expect(blocked.event.command).toEqual(goalRoundLimitBlockV3(due.goal, 'limit-1'))
    expect(blocked.goal).toMatchObject({
      ref: { sessionId: SESSION, id: 'goal-1', revision: 2 },
      status: 'blocked',
      blockedReason: {
        code: 'round-limit',
        message: 'Goal reached its configured limit of 2 rounds.',
      },
    })
    expect(blocked.rounds).toEqual({
      roundsStarted: 2,
      roundsClosed: 2,
      openRound: null,
      maxGoalRounds: 2,
      remaining: 0,
      limitReached: true,
      canAdmit: false,
    })

    const retried = await store.finalizeRoundLimit('limit-1')
    expect(retried).toEqual({ ...blocked, status: 'duplicate' })
    expect(await store.finalizeRoundLimit('limit-2')).toBeNull()
    expect((await store.state()).seq).toBe(seq)

    await expect(store.apply(resumeCmd(blocked.goal.ref, { commandId: 'resume-limit' }))).rejects.toMatchObject({
      code: 'GOAL_V3_COMMAND_REJECTED',
      reason: 'round-limit',
    })
    expect((await store.state()).seq).toBe(seq)

    const edited = await store.apply(editCmd(blocked.goal.ref, { commandId: 'edit-cap', maxGoalRounds: 3 }))
    expect(edited).toMatchObject({ status: 'applied', seq: ++seq, revision: 3 })
    expect(edited.goal).toMatchObject({ status: 'blocked', maxGoalRounds: 3 })
    expect(edited.rounds?.canAdmit).toBe(false)

    const resumed = await store.apply(resumeCmd(edited.goal.ref, { commandId: 'resume-cap' }))
    expect(resumed).toMatchObject({ status: 'applied', seq: ++seq, revision: 4 })
    expect(resumed.goal).toMatchObject({ status: 'active', maxGoalRounds: 3 })
    expect(resumed.goal).not.toHaveProperty('blockedReason')
    expect(resumed.rounds).toMatchObject({ remaining: 1, canAdmit: true })

    const third = await store.apply(admitCmd(resumed.goal.ref, 'admit-3'))
    expect(third).toMatchObject({ status: 'applied', seq: ++seq, revision: 4 })
    expect(third.goal).toMatchObject({ roundsStarted: 3, roundsClosed: 2, openRound: 3 })
  })

  it('returns original results for duplicates, normalizes content, and rejects identifier conflicts', async () => {
    const f = await fixture()
    const store = f.open()
    const created = await store.apply(createCmd())
    const retried = await store.apply(createCmd({ objective: '  Ship the v3 goal store  ' }))
    expect(retried).toEqual({ ...created, status: 'duplicate' })
    expect((await store.state()).seq).toBe(1)

    const edited = await store.apply(editCmd(created.goal.ref, { objective: 'Edited goal' }))
    expect(edited.seq).toBe(2)
    const lateRetry = await store.apply(createCmd())
    expect(lateRetry).toEqual({ ...created, status: 'duplicate' })
    expect(await store.read()).toEqual(edited.goal)
    expect((await store.state()).seq).toBe(2)

    await expect(
      store.apply(createCmd({ objective: 'Different objective' })),
    ).rejects.toMatchObject({ code: 'GOAL_V3_COMMAND_REJECTED', reason: 'command-conflict' })
    await expect(
      store.apply(createCmd({ budgetTokens: 2000 })),
    ).rejects.toMatchObject({ code: 'GOAL_V3_COMMAND_REJECTED', reason: 'command-conflict' })
    await expect(store.apply(createCmd({ actor: 'host' }))).rejects.toMatchObject({
      code: 'GOAL_V3_COMMAND_REJECTED',
      reason: 'invalid-command',
    })
    expect((await store.state()).seq).toBe(2)
    expect(await store.lookup('goal-1')).toEqual(created.event.command)

    const first = await store.command('edit-2', (view, lookup) =>
      lookup('edit-2') ?? editCmd(view.goal.ref, { commandId: 'edit-2', objective: 'Builder edit' }),
    )
    expect(first).toMatchObject({ status: 'applied', seq: 3, revision: 3 })
    const second = await store.command('edit-2', (view, lookup) =>
      lookup('edit-2') ?? editCmd(view.goal.ref, { commandId: 'edit-2', objective: 'Builder edit' }),
    )
    expect(second).toEqual({ ...first, status: 'duplicate' })
    expect(await store.command('no-op', () => undefined)).toBeNull()
    expect((await store.state()).seq).toBe(3)

    await expect(store.command('edit-3', () => editCmd(first.goal.ref, { commandId: 'other' }))).rejects.toMatchObject({
      code: 'INVALID_GOAL_COMMAND',
    })
    await expect(store.command('  ', () => createCmd())).rejects.toMatchObject({
      code: 'INVALID_GOAL_COMMAND',
    })
    await expect(store.apply({})).rejects.toMatchObject({ code: 'INVALID_GOAL_COMMAND' })
    await expect(store.apply(null)).rejects.toMatchObject({ code: 'INVALID_GOAL_COMMAND' })
    expect((await store.state()).seq).toBe(3)
  })

  it('reopens a clear receipt at its own sequence without reactivating the cleared goal', async () => {
    const { open } = await fixture()
    const store = open()
    const empty = { sessionId: SESSION, goal: null, seq: 0, budget: null, rounds: null }
    expect(await store.state()).toEqual(empty)
    const created = await store.apply(createCmd())
    const ref = created.goal.ref
    await store.apply(usageCmd(ref, 'tokens', 83))
    await store.apply(admitCmd(ref, 'running'))
    const clear = { type: 'clear', actor: 'user', commandId: 'remove', expected: ref }
    const result = await store.apply(clear)
    expect(result).toMatchObject({ status: 'applied', seq: 4, revision: 2, goal: null, budget: null, rounds: null })
    expect(await open().state()).toEqual({ ...empty, seq: 4 })
    expect(await open().lookup(clear.commandId)).toEqual(clear)
    expect(await open().read()).toBeNull()
    expect(await open().usage(ref.id)).toMatchObject({ knownTokens: 83 })
    expect(await open().apply(createCmd())).toMatchObject({ status: 'duplicate', seq: 1 })
    expect(await open().state()).toEqual({ ...empty, seq: 4 })
    const next = await open().apply(createCmd({ commandId: 'new' }))
    expect(next).toMatchObject({ seq: 5, revision: 1, goal: { ref: { id: 'new' }, usedTokens: 0, openRound: null } })
    expect(await open().apply(clear)).toEqual({ ...result, status: 'duplicate' })
    for (const stale of [resumeCmd(ref), closeCmd(ref, 'late-close'), usageCmd(ref, 'late-usage', 5)])
      await expect(open().apply(stale)).rejects.toMatchObject({ reason: 'stale-ref' })
    await expect(open().apply({ ...clear, expected: next.goal.ref })).rejects.toMatchObject({ reason: 'command-conflict' })
    expect(await open().state()).toMatchObject({ seq: 5, goal: next.goal })
  })

  it('persists one replacement event and replays each model change against its original goal', async () => {
    const { open } = await fixture()
    const store = open()
    const { ref } = (await store.apply(createCmd())).goal
    await store.apply(admitCmd(ref, 'running-A'))
    await store.apply(usageCmd(ref, 'paid-A', 83))
    const paused = await store.apply(pauseCmd(ref))
    const edit = editCmd(paused.goal.ref, { actor: 'model', objective: 'Refine the review' })
    const edited = await store.apply(edit)
    expect(edited.goal).toEqual({
      ...paused.goal, objective: edit.objective, ref: { ...ref, revision: 3 },
    })
    const replace = { type: 'replace', actor: 'model', commandId: 'B', expected: edited.goal.ref, objective: 'New task' }
    const results = await Promise.all([store.apply(replace), open().apply({ ...replace, objective: ' New task ' })])
    expect(results.map(row => row.status).sort()).toEqual(['applied', 'duplicate'])
    const added = results.find(row => row.status === 'applied')
    expect(added).toMatchObject({
      seq: 6, revision: 1, event: { command: replace },
      goal: { ref: { id: 'B', revision: 1 }, status: 'paused', usedTokens: 0, budgetTokens: 917, maxGoalRounds: 3, openRound: null },
    })
    expect(await open().lookup('B')).toEqual(replace)
    expect(await open().usage(ref.id)).toMatchObject({ knownTokens: 83 })
    await expect(open().apply({ ...replace, objective: 'Changed' })).rejects.toMatchObject({ reason: 'command-conflict' })
    await expect(open().apply({ ...replace, commandId: 'late' })).rejects.toMatchObject({ reason: 'stale-ref' })
    await open().apply(usageCmd(added.goal.ref, 'paid-B', 7))
    const clear = { type: 'clear', actor: 'model', commandId: 'clear-B', expected: added.goal.ref }
    const cleared = await open().apply(clear)
    expect(cleared).toMatchObject({ seq: 8, revision: 2, goal: null })
    const current = await open().apply(createCmd({ commandId: 'C' }))
    for (const prior of [edited, added, cleared])
      expect(await open().apply(prior.event.command)).toEqual({ ...prior, status: 'duplicate' })
    expect(await open().state()).toMatchObject({ seq: 9, goal: current.goal })
    expect(await open().usage(ref.id)).toMatchObject({ knownTokens: 83 })
    expect(await open().usage('B')).toMatchObject({ knownTokens: 7 })
    expect(await open().usage('C')).toMatchObject({ knownTokens: 0 })
  })

  it('serializes identical concurrent writers and deduplicates their create', async () => {
    const f = await fixture()
    const a = f.open()
    const b = f.open()
    const [first, second] = await Promise.all([a.apply(createCmd()), b.apply(createCmd())])
    expect([first.status, second.status].sort()).toEqual(['applied', 'duplicate'])
    expect(first.commandId).toBe('goal-1')
    expect(second.commandId).toBe('goal-1')
    expect(first.event).toEqual(second.event)
    expect(first.goal).toEqual(second.goal)
    expect(first.budget).toEqual(second.budget)
    expect(first.rounds).toEqual(second.rounds)
    expect((await f.open().state()).seq).toBe(1)
  })

  it('keeps stale and invalid transitions from appending and lets only one concurrent CAS winner apply', async () => {
    const f = await fixture()
    const store = f.open()
    const created = await store.apply(createCmd())
    const ref = created.goal.ref
    const edited = await store.apply(editCmd(ref, { objective: 'First edit' }))
    expect(edited).toMatchObject({ status: 'applied', seq: 2, revision: 2 })

    await expect(store.apply(editCmd(ref, { commandId: 'edit-stale', objective: 'Stale' }))).rejects.toMatchObject({
      code: 'GOAL_V3_COMMAND_REJECTED',
      reason: 'stale-ref',
    })
    await expect(store.apply(pauseCmd({ ...edited.goal.ref, id: 'wrong-goal' }, { commandId: 'pause-wrong' }))).rejects.toMatchObject({
      code: 'GOAL_V3_COMMAND_REJECTED',
      reason: 'stale-ref',
    })
    await expect(store.apply(closeCmd(edited.goal.ref, 'close-none'))).rejects.toMatchObject({
      code: 'GOAL_V3_COMMAND_REJECTED',
      reason: 'no-open-round',
    })
    await expect(store.apply({ ...admitCmd(edited.goal.ref, 'admit-bad-actor'), actor: 'user' })).rejects.toMatchObject({
      code: 'GOAL_V3_COMMAND_REJECTED',
      reason: 'invalid-command',
    })
    await expect(store.apply({ ...usageCmd(edited.goal.ref, 'usage-bad-actor', 5), actor: 'user' })).rejects.toMatchObject({
      code: 'GOAL_V3_COMMAND_REJECTED',
      reason: 'invalid-command',
    })
    await expect(
      store.apply({
        type: 'blocked',
        actor: 'model',
        commandId: 'block-bad-code',
        expected: edited.goal.ref,
        reason: { code: 'round-limit', message: 'Not allowed for a model' },
      }),
    ).rejects.toMatchObject({ code: 'GOAL_V3_COMMAND_REJECTED', reason: 'invalid-command' })
    expect((await store.state()).seq).toBe(2)

    const left = f.open()
    const right = f.open()
    const settled = await Promise.allSettled([
      left.apply(editCmd(edited.goal.ref, { commandId: 'race-edit', objective: 'Race edit' })),
      right.apply(pauseCmd(edited.goal.ref, { commandId: 'race-pause' })),
    ])
    const fulfilled = settled.filter((entry) => entry.status === 'fulfilled')
    const rejected = settled.filter((entry) => entry.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toMatchObject({ code: 'GOAL_V3_COMMAND_REJECTED', reason: 'stale-ref' })
    const winner = fulfilled[0].value
    expect(winner).toMatchObject({ status: 'applied', seq: 3, revision: 3 })
    const final = await f.open().state()
    expect(final.seq).toBe(3)
    expect(final.goal).toEqual(winner.goal)
    expect(final.goal.ref.revision).toBe(3)
    expect(final.budget).toEqual(winner.budget)
    expect(final.rounds).toEqual(winner.rounds)
  })

  it('reopens persisted state, isolates sessions, and binds the header to session and birth', async () => {
    const f = await fixture()
    const store = f.open()
    const created = await store.apply(createCmd())
    const edited = await store.apply(editCmd(created.goal.ref, { objective: 'Persisted edit' }))
    await store.apply(usageCmd(edited.goal.ref, 'usage-1', 25))
    const admitted = await store.apply(admitCmd(edited.goal.ref, 'admit-1'))
    const expected = await store.state()
    expect(expected.seq).toBe(4)
    expect(expected.goal).toEqual(admitted.goal)

    const reopened = f.open()
    expect(await reopened.read()).toEqual(expected.goal)
    expect(await reopened.state()).toEqual(expected)
    expect(await reopened.lookup('edit-1')).toEqual(edited.event.command)
    expect(await reopened.lookup('missing')).toBeNull()
    expect(await f.open({ birth: 'c'.repeat(64) }).read()).toBeNull()

    const other = f.open({ sessionId: 'other-session', birth: 'd'.repeat(64) })
    expect(await other.read()).toBeNull()
    const otherCreated = await other.apply(
      createCmd({ commandId: 'other-goal', objective: 'Other session goal', maxGoalRounds: 2, budgetTokens: 50 }),
    )
    expect(otherCreated.goal.ref).toMatchObject({ sessionId: 'other-session', id: 'other-goal', revision: 1 })
    expect(await store.state()).toEqual(expected)
    expect(await other.read()).toEqual(otherCreated.goal)
    expect((await f.open().state()).goal).toEqual(expected.goal)

    await expect(f.open({ sessionId: 'other-session' }).read()).rejects.toMatchObject({
      code: 'FEATURE_JOURNAL_INVALID',
    })
    await expect(
      f.open({ sessionId: 'other-session' }).apply(
        createCmd({ commandId: 'wrong-header', objective: 'Wrong header' }),
      ),
    ).rejects.toMatchObject({ code: 'FEATURE_JOURNAL_INVALID' })
    expect(await store.state()).toEqual(expected)
  })

  it('keeps legacy and v3 goals in separate journals without migration or collision', async () => {
    const f = await fixture()
    let workspaceChecks = 0
    const assertWorkspace = async () => {
      workspaceChecks++
    }
    const legacy = sessionGoal(neoCommitLog, f.legacyRoot, SESSION, BIRTH, assertWorkspace)
    const v3 = sessionGoalV3(neoCommitLog, f.root, SESSION, BIRTH, assertWorkspace)
    const legacyCreated = await legacy.edit({
      type: 'create',
      actor: 'user',
      commandId: 'legacy-goal',
      expected: null,
      objective: 'Legacy goal',
    })
    expect(legacyCreated.ref.id).toBe('legacy-goal')
    expect(await v3.read()).toBeNull()

    const created = await v3.apply(createCmd({ objective: 'V3 goal' }))
    expect(created.goal.ref.id).toBe('goal-1')
    expect(await legacy.read()).toEqual(legacyCreated)

    const legacyPaused = await legacy.edit({
      type: 'pause',
      actor: 'user',
      commandId: 'legacy-pause',
      expected: legacyCreated.ref,
    })
    expect(legacyPaused.status).toBe('paused')
    expect(await v3.read()).toEqual(created.goal)
    expect((await v3.state()).seq).toBe(1)

    // Even pointed at the other format's root, each reader fails closed on the header.
    await expect(sessionGoal(neoCommitLog, f.root, SESSION, BIRTH, assertWorkspace).read()).rejects.toMatchObject({
      code: 'FEATURE_JOURNAL_INVALID',
    })
    await expect(sessionGoalV3(neoCommitLog, f.legacyRoot, SESSION, BIRTH, assertWorkspace).read()).rejects.toMatchObject({
      code: 'FEATURE_JOURNAL_INVALID',
    })
    await expect(
      sessionGoalV3(neoCommitLog, f.legacyRoot, SESSION, BIRTH, assertWorkspace).apply(
        createCmd({ commandId: 'v3-wrong-root', objective: 'Must not overwrite legacy' }),
      ),
    ).rejects.toMatchObject({ code: 'FEATURE_JOURNAL_INVALID' })
    expect(await legacy.read()).toEqual(legacyPaused)
    expect(await v3.read()).toEqual(created.goal)
    expect(workspaceChecks).toBeGreaterThan(0)
  })

  it('fails closed on corrupt, legacy-mixed, duplicated, or non-canonical persisted rows', async () => {
    const legacyEvent = transitionSessionGoal(replaySessionGoal(SESSION), {
      type: 'create',
      actor: 'user',
      commandId: 'legacy-row',
      expected: null,
      objective: 'Legacy row',
    })
    expect(legacyEvent.kind).toBe('applied')
    const cases = [
      ['legacy v1 event', () => legacyEvent.event],
      ['null row', () => null],
      ['array row', () => []],
      ['string row', () => 'not-an-event'],
      ['duplicated exact event', (_created, edit) => edit.event],
      ['extra top-level field', (_created, edit) => ({ ...edit.event, extra: true })],
      ['extra command field', (_created, edit) => ({
        ...edit.event,
        command: { ...edit.event.command, extra: true },
      })],
      ['conflicting command id', (_created, edit) => ({
        ...edit.event,
        seq: 3,
        command: { ...edit.event.command, objective: 'Conflicting reuse' },
      })],
      ['wrong session', (_created, edit) => ({ ...edit.event, seq: 3, sessionId: 'other-session' })],
      ['stale command at next seq', (created, edit) => ({
        ...edit.event,
        seq: 3,
        command: {
          ...edit.event.command,
          commandId: 'stale-row',
          expected: created.goal.ref,
          objective: 'Stale row',
        },
      })],
    ]
    for (const [name, corrupt] of cases) {
      const f = await fixture()
      const store = f.open()
      const created = await store.apply(createCmd())
      const edit = await store.apply(editCmd(created.goal.ref, { objective: 'Valid edit' }))
      const raw = featureJournal(neoCommitLog, f.root, BIRTH, header())
      await raw.append(2, corrupt(created, edit))
      await expect(store.read(), name).rejects.toMatchObject({ code: 'GOAL_V3_JOURNAL_INVALID' })
      await expect(store.state(), name).rejects.toMatchObject({ code: 'GOAL_V3_JOURNAL_INVALID' })
      await expect(store.lookup('edit-1'), name).rejects.toMatchObject({ code: 'GOAL_V3_JOURNAL_INVALID' })
      await expect(
        store.apply(pauseCmd(edit.goal.ref, { commandId: 'pause-corrupt' })),
        name,
      ).rejects.toMatchObject({ code: 'GOAL_V3_JOURNAL_INVALID' })
      expect(await raw.read((rows) => rows.length), name).toBe(3)
      await expect(f.open().read(), name).rejects.toMatchObject({ code: 'GOAL_V3_JOURNAL_INVALID' })
    }
  })

  it('asserts workspace before reads and writes and never calls the builder unauthorized', async () => {
    const f = await fixture()
    const store = f.open()
    f.healthy.value = false
    await expect(store.read()).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
    await expect(store.state()).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
    await expect(store.lookup('goal-1')).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
    await expect(store.apply(createCmd())).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
    let built = false
    await expect(
      store.command('goal-1', () => {
        built = true
        return createCmd()
      }),
    ).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
    await expect(store.finalizeRoundLimit('limit-1')).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
    expect(built).toBe(false)
    expect(await readdir(f.directory)).toEqual([])

    f.healthy.value = true
    const created = await store.apply(createCmd({ maxGoalRounds: 1, budgetTokens: 1000 }))
    expect(created.status).toBe('applied')
    f.healthy.value = false
    await expect(store.read()).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
    await expect(store.state()).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
    await expect(store.lookup('goal-1')).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
    await expect(store.apply(pauseCmd(created.goal.ref))).rejects.toMatchObject({
      code: 'WORKSPACE_CHANGED',
    })
    await expect(store.finalizeRoundLimit('limit-1')).rejects.toMatchObject({
      code: 'WORKSPACE_CHANGED',
    })
    f.healthy.value = true
    const after = await store.state()
    expect(after.seq).toBe(1)
    expect(after.goal).toEqual(created.goal)
  })

  it('returns original results after a lost acknowledgement without appending twice', async () => {
    const faulty = faultyStorage()
    const f = await fixture({ storage: faulty })
    const store = f.open()
    faulty.loseNext()
    await expect(store.apply(createCmd())).rejects.toThrow('synthetic lost acknowledgement')
    const afterCreate = await store.state()
    expect(afterCreate.seq).toBe(1)
    expect(afterCreate.goal).toMatchObject({ ref: { id: 'goal-1', revision: 1 } })
    const retriedCreate = await store.apply(createCmd())
    expect(retriedCreate).toEqual({
      status: 'duplicate',
      commandId: 'goal-1',
      seq: 1,
      revision: 1,
      event: {
        version: 3,
        sessionId: SESSION,
        seq: 1,
        command: {
          type: 'create',
          commandId: 'goal-1',
          actor: 'user',
          expected: null,
          objective: 'Ship the v3 goal store',
          maxGoalRounds: 4,
          budgetTokens: 1000,
        },
      },
      goal: afterCreate.goal,
      budget: afterCreate.budget,
      rounds: afterCreate.rounds,
    })
    expect((await store.state()).seq).toBe(1)

    faulty.loseNext()
    const edit = editCmd(afterCreate.goal.ref, { commandId: 'edit-lost', objective: 'Edited before lost ack' })
    await expect(store.apply(edit)).rejects.toThrow('synthetic lost acknowledgement')
    const reopened = f.open()
    const afterEdit = await reopened.state()
    expect(afterEdit.seq).toBe(2)
    expect(afterEdit.goal).toMatchObject({
      ref: { id: 'goal-1', revision: 2 },
      objective: 'Edited before lost ack',
    })
    const retriedEdit = await reopened.apply(edit)
    expect(retriedEdit).toEqual({
      status: 'duplicate',
      commandId: 'edit-lost',
      seq: 2,
      revision: 2,
      event: afterEdit.goal && expect.objectContaining({ seq: 2, command: expect.objectContaining({ commandId: 'edit-lost' }) }),
      goal: afterEdit.goal,
      budget: afterEdit.budget,
      rounds: afterEdit.rounds,
    })
    const viaCommand = await reopened.command('edit-lost', (view, lookup) =>
      lookup('edit-lost') ?? editCmd(view.goal.ref, { commandId: 'edit-lost', objective: 'Different' }),
    )
    expect(viaCommand).toEqual(retriedEdit)
    expect((await reopened.state()).seq).toBe(2)
  })
})
