import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import * as storage from '@ih-neo/session-commit-log'
import { meteredModel } from '@ih-neo/model-usage'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { goalV3RoundInputId } from '../src/goal-v3-coordinator.mjs'
import { sessionGoalV3 } from '../src/session-goal-v3.mjs'
import { goalV3Meter, readGoalV3TurnUsage, withGoalV3Receipts } from '../src/goal-v3-usage.mjs'
import { modelUsageStore } from '../src/usage-store.mjs'

const sessionId = 'billing'
const birth = 'a'.repeat(64)
const authorize = async () => {}
const create = (commandId, expected = null) => ({
  type: 'create', commandId, expected, actor: 'user', objective: 'Review this change', budgetTokens: 100000,
})
const attempt = inputTokens => ({ inputTokens, outputTokens: 0, inputTokenSemantics: 'includes-cache' })

async function fixture() {
  const temp = await mkdtempDisposable(join(tmpdir(), 'neo-goal-meter-'))
  onTestFinished(() => temp.remove())
  const root = join(temp.path, 'goals')
  const raw = modelUsageStore(storage, join(temp.path, 'usage'), sessionId, birth, authorize)
  onTestFinished(() => raw.close())
  const meter = goalV3Meter(storage, root, sessionId, birth, authorize)
  const readUsage = inputId => readGoalV3TurnUsage(meter, raw, sessionId, inputId)
  const open = (read = readUsage) => sessionGoalV3(storage, root, sessionId, birth, authorize, { readUsage: read })
  const store = open()
  const goal = (await store.apply(create('A'))).goal
  await store.apply({ type: 'admit-round', commandId: 'admit-A', actor: 'host', expected: goal.ref })
  const ticket = { goalId: 'A', round: 1, revision: 1 }
  const inputId = goalV3RoundInputId({ sessionId, birth, ...ticket })
  const issue = { ...ticket, inputId }
  const coordinate = step => ({ sessionId, inputId, start: 2, step, purpose: 'turn' })
  const reserve = step => meter.reserve(issue, { ...coordinate(step), attempt: 1 })
  const receipt = (step, tokens) => ({
    version: 1, ...coordinate(step), outcome: step === 6 ? 'end' : 'tools', attempts: [attempt(tokens)],
  })
  const measure = () => readUsage(inputId)
  const received = withGoalV3Receipts(raw, open(), id => id === inputId &&
    { origin: { ...ticket, kind: 'goal' }, inputId, start: 2, status: 'completed' })
  return { store, open, raw, meter, received, coordinate, ticket: issue, reserve, receipt, measure }
}

it.each(['same', 'other'])('validates the first reservation created during a passive meter read (%s root)', async target => {
  const temp = await mkdtempDisposable(join(tmpdir(), 'neo-meter-read-'))
  onTestFinished(() => temp.remove())
  const root = join(temp.path, 'goals'), stateRoot = join(temp.path, 'state')
  const writer = goalV3Meter(storage, root, sessionId, birth, authorize, { stateRoot })
  const ticket = { goalId: 'A', round: 1, revision: 1 }
  const inputId = goalV3RoundInputId({ sessionId, birth, ...ticket })
  const request = { sessionId, inputId, start: 2, step: 2, purpose: 'turn', attempt: 1 }
  let reservations = 0
  const reader = goalV3Meter({
    ...storage,
    async openCommitLog(options, mode) {
      expect(mode).toBe('read')
      // First use creates the state binding and the first receipt before
      // this read takes its snapshot. A stale unbound header must not win.
      if (!reservations) {
        await writer.reserve({ ...ticket, inputId }, request)
        reservations++
      }
      return storage.openCommitLog(options, mode)
    },
  }, root, sessionId, birth, authorize, {
    stateRoot: target === 'same' ? stateRoot : join(temp.path, 'other'),
  })
  expect((await writer.read()).size).toBe(0)
  if (target === 'same') {
    const current = await reader.read()
    expect([...current.get(inputId).attempts.values()]).toEqual([request])
  } else {
    await expect(reader.read()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
  }
  expect(reservations).toBe(1)
  expect((await writer.read()).get(inputId).attempts.size).toBe(1)
})

it.each(['current', 'replaced', 'replaced-before-close'])(
  'attributes late receipts once without changing a successor goal (%s)', async mode => {
    const { store, open, raw, ticket, reserve, receipt, measure, received } = await fixture()
    for (const step of [2, 4, 6]) await reserve(step)
    await raw.record(receipt(2, 35000))
    await raw.record(receipt(6, 40000))
    const partial = await measure()
    expect(partial).toMatchObject({ knownTokens: 75000, complete: false, missing: 1, attempts: 2 })
    const a = (await store.apply({
      type: 'complete', actor: 'user', expected: (await store.read()).ref,
      commandId: 'done-A', evidence: ['Validated fixture output'],
    })).goal
    if (mode !== 'replaced-before-close') {
      await store.accountUsage(ticket, partial)
      expect((await store.state()).usagePending).toBe(true)
      await store.apply({ type: 'close-round', actor: 'host', expected: a.ref, commandId: 'close-A' })
    }
    if (mode !== 'current') await store.apply(create('B', a.ref))
    const before = await open().state()
    if (mode !== 'current') {
      expect(before.goal).toMatchObject({ ref: { id: 'B', revision: 1 }, usedTokens: 0, roundsStarted: 0 })
      await expect(store.apply({ type: 'record-usage', actor: 'host', expected: a.ref, tokens: 30000,
        commandId: 'wrong-lifecycle' })).rejects.toMatchObject({ reason: 'stale-ref' })
    }
    await received.record(receipt(4, 30000))
    const settled = await open().usage('A')
    expect(settled).toMatchObject({
      knownTokens: 105000, complete: true, pending: 0, budget: { exhausted: true, overBy: 5000 },
    })
    const after = await open().state()
    if (mode === 'current') {
      expect(after.goal).toEqual({ ...before.goal, usedTokens: 105000 })
      expect(after.goal).toMatchObject({ status: 'complete', roundsClosed: 1, openRound: null })
      expect(after.usagePending).toBeFalsy()
    } else expect(after).toEqual(before)
    await received.record(receipt(4, 30000))
    expect(await open().reconcileUsage('A')).toEqual(settled)
    expect(await open().usage('A')).toEqual(settled)
    expect(await open().state()).toEqual(after)
  }, 20000,
)

it.each(['paid', 'paid and pending', 'partly charged', 'already charged', 'no receipt'])(
  'accounts for a tool response received before clear while awaiting approval (%s)', async mode => {
    const { store, open, raw, meter, ticket, reserve, receipt, measure } = await fixture()
    const incoming = withGoalV3Receipts(raw, store, id => id === ticket.inputId &&
      { inputId: id, start: 2, origin: { ...ticket, kind: 'goal' }, status: 'started' })
    const missing = mode === 'no receipt'
    const partial = mode === 'paid and pending' || mode === 'partly charged'
    await reserve(2)
    if (!missing) await incoming.record(receipt(2, 12))
    if (partial) await reserve(6)
    if (mode.endsWith('charged')) await store.accountUsage(ticket, await measure())
    const before = await store.read()
    expect(before.usedTokens).toBe(mode.endsWith('charged') ? 12 : 0)
    const clear = { type: 'clear', actor: 'user', commandId: 'remove-A', expected: before.ref }
    await store.apply(clear)
    const observed = (await meter.read()).get(ticket.inputId).usage
    if (missing) expect(observed).toBeUndefined()
    else expect(observed).toMatchObject({ knownTokens: 12, complete: !partial })
    expect(await open().usage('A')).toMatchObject({
      knownTokens: missing ? null : 12, pending: missing || partial ? 1 : 0, complete: !missing && !partial,
    })
    await open().apply(create('B'))
    const successor = await open().state()
    if (partial) await incoming.record(receipt(6, 5))
    await incoming.record(receipt(2, 12))
    expect(await open().apply(clear)).toMatchObject({ status: 'duplicate', goal: null })
    const expected = { knownTokens: partial ? 17 : 12, pending: 0, complete: true, conflicts: 0 }
    expect(await open().usage('A')).toMatchObject(expected)
    expect(await open().reconcileUsage('A')).toMatchObject(expected)
    expect(await open().state()).toEqual(successor)
    expect(await open().usage('B')).toMatchObject({ knownTokens: 0 })
  },
)

it('passive reads repair the view without writing when post-clear receipt access failed', async () => {
  const { open, store, raw, meter, reserve, receipt, ticket } = await fixture()
  await reserve(2)
  await raw.record(receipt(2, 27))
  const unavailable = open(async () => { throw Error('Temporary receipt failure') })
  const clear = { type: 'clear', actor: 'user', commandId: 'clear-A', expected: (await store.read()).ref }
  expect(await unavailable.apply(clear)).toMatchObject({ status: 'applied', goal: null })
  expect(await unavailable.usage('A')).toMatchObject({ complete: false, knownTokens: null })
  await store.apply(create('B'))
  const before = await store.state()
  for (let i = 0; i < 2; i++)
    expect(await open().usage('A')).toMatchObject({ knownTokens: 27, complete: true, pending: 0 })
  expect((await meter.read()).get(ticket.inputId).usage).toBeUndefined()
  expect(await open().state()).toEqual(before)
})

it.each(['late receipt', 'clear'])('keeps the full measurement when %s settles first', async first => {
  const { open, store, raw, meter, reserve, receipt, ticket, measure } = await fixture()
  await reserve(2)
  await reserve(6)
  await raw.record(receipt(2, 12))
  const held = Promise.withResolvers(), release = Promise.withResolvers()
  const clearing = open(async () => {
    const partial = await measure()
    held.resolve()
    await release.promise
    return partial
  }).apply({ type: 'clear', actor: 'user', commandId: 'clear-A', expected: (await store.read()).ref })
  await held.promise
  // The clear must already have released the lifecycle lease.
  await store.apply(create('B'))
  await raw.record(receipt(6, 5))
  const ready = Promise.withResolvers(), finish = Promise.withResolvers()
  const late = open(async () => {
    const full = await measure()
    ready.resolve()
    await finish.promise
    return full
  }).reconcileUsage('A')
  await ready.promise
  if (first === 'clear') { release.resolve(); await clearing }
  else { finish.resolve(); await late }
  finish.resolve()
  release.resolve()
  await Promise.all([late, clearing])
  const saved = (await meter.read()).get(ticket.inputId)
  expect(saved.usage).toMatchObject({ complete: true, knownTokens: 17 })
  expect(saved.conflict).toBeUndefined()
  expect(await open().usage('A')).toMatchObject({ complete: true, knownTokens: 17, pending: 0 })
  expect(await open().state()).toMatchObject({ seq: 4, goal: { ref: { id: 'B' }, usedTokens: 0 } })
}, 15000)

it.each([false, true])('keeps late receipts on a cleared open goal after replacement=%s', async replace => {
  const { open, store, reserve, receipt, received, ticket } = await fixture()
  await reserve(2)
  await reserve(6)
  const current = await store.read()
  expect(current.openRound).toBe(1)
  const clear = { type: 'clear', actor: 'user', commandId: 'remove-A', expected: current.ref }
  expect((await store.apply(clear)).goal).toBeNull()
  if (replace) await store.apply(create('B'))
  const before = await open().state()
  expect(await open().usage('A')).toMatchObject({ knownTokens: null, complete: false, pending: 1 })
  await received.record(receipt(2, 12))
  expect(await open().usage('A')).toMatchObject({ knownTokens: 12, complete: false, pending: 1 })
  await received.record(receipt(6, 5))
  await received.record(receipt(6, 5))
  expect(await open().reconcileUsage('A')).toMatchObject({ knownTokens: 17, complete: true, pending: 0 })
  expect(await open().apply(clear)).toMatchObject({ status: 'duplicate', goal: null })
  expect(await open().state()).toEqual(before)
  if (replace) expect(await open().usage('B')).toMatchObject({ knownTokens: 0, complete: true })
  await expect(open().accountUsage({ ...ticket, revision: 2 }, { knownTokens: 99, complete: true }))
    .rejects.toMatchObject({ code: 'GOAL_USAGE_INVALID' })
})

it('keeps a conflicting observation pending without overwriting a confirmed charge', async () => {
  const { store, open, ticket, reserve, receipt, raw, measure, received } = await fixture()
  await reserve(2)
  await raw.record(receipt(2, 35000))
  await store.accountUsage(ticket, await measure())
  await expect(received.record(receipt(2, 35001))).rejects.toMatchObject({ code: 'MODEL_USAGE_CONFLICT' })
  expect(await open().usage('A')).toMatchObject({ knownTokens: 35000, complete: false, conflicts: 1 })
  expect(await open().state()).toMatchObject({ goal: { usedTokens: 35000 }, usagePending: true })
  await expect(open().accountUsage({ ...ticket, round: 2 }, await measure())).rejects.toMatchObject({
    code: 'GOAL_USAGE_INVALID',
  })
})

it('does not report an empty attempt as zero and detects the missing original before a context retry', async () => {
  const { store, meter, ticket, reserve, receipt, raw, measure } = await fixture()
  await reserve(2)
  await raw.record({ ...receipt(2, 0), attempts: [{}] })
  expect(await measure()).toMatchObject({ complete: false, knownTokens: null, partialAttempts: 1 })
  await reserve(4)
  const retry = { ...receipt(4, 80), contextRetry: 1 }
  await meter.reserve(ticket, { ...retry, attempt: 1 })
  await raw.record(retry)
  expect(await measure()).toMatchObject({ complete: false, knownTokens: 80, missing: 1, partialAttempts: 1 })
  await store.accountUsage(ticket, await measure())
  expect(await store.state()).toMatchObject({ usagePending: true, usage: { complete: false, knownTokens: 80 } })
})

it('releases only a reservation cancelled before handoff and retains an uncertain attempt', async () => {
  const { meter, ticket, coordinate, measure } = await fixture()
  const controller = new AbortController()
  let issued = 0
  const model = meteredModel({ generate() { issued++; return { type: 'end' } } }, {
    async reserveAttempt(request) {
      const release = await meter.reserve(ticket, request)
      if (request.step === 2) controller.abort()
      return release
    },
    record() { throw new Error('Receipt unavailable') },
    recordError() {},
  })
  await expect(model.generate({ ...coordinate(2), signal: controller.signal })).rejects.toHaveProperty('name', 'AbortError')
  expect(issued).toBe(0)
  expect(await measure()).toMatchObject({ complete: true, knownTokens: 0, attempts: 0, missing: 0 })
  await model.generate({ ...coordinate(4), signal: new AbortController().signal })
  expect(issued).toBe(1)
  expect(await measure()).toMatchObject({ complete: false, knownTokens: null, missing: 1 })
})

it('records individual retry attempts and keeps pending evidence until the final receipt', async () => {
  const { meter, raw, ticket, coordinate, measure } = await fixture()
  let issued = 0
  const model = meteredModel({
    async generate(request) {
      issued++
      request.onUsage({ attempt: 1, usage: attempt(7) })
      await request.onRetryWait(1)
      expect(await measure()).toMatchObject({ complete: false, knownTokens: 7, missing: 1 })
      await request.beforeRetry(2)
      issued++
      request.onUsage({ attempt: 2, usage: attempt(8) })
      return { type: 'end' }
    },
  }, {
    reserveAttempt: row => meter.reserve(ticket, row), recordRetry: raw.recordRetry, record: raw.record,
    recordError(error) { throw error },
  })
  await model.generate({ ...coordinate(2), signal: new AbortController().signal })
  expect(issued).toBe(2)
  expect((await meter.read()).get(ticket.inputId).attempts.size).toBe(2)
  expect(await measure()).toMatchObject({ complete: true, knownTokens: 15, attempts: 2, missing: 0 })
}, 15000)

it('posts a real late turn receipt to A after B has replaced it, without a second dispatch',
  () => lateTurn('complete'), 30000)

it.each(['clear', 'clear then create'])('preserves a real in-flight receipt across %s and two cold reads',
  lateTurn, 30000)

async function lateTurn(change) {
  const temp = await mkdtempDisposable(join(tmpdir(), 'neo-goal-turn-usage-'))
  onTestFinished(() => temp.remove())
  const workspace = join(temp.path, 'project')
  await mkdir(workspace)
  const open = () => localWorkspace(workspace, { home: join(temp.path, 'state') })
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let calls = 0, dispatches = 0, owner, successor
  await withResource(await open(), async ws => {
    const loc = ws.location(sessionId, { workspaceEdits: true })
    await withResource(await loc.writer(false), async log => {
      owner = log.records()[0].digest
      const store = await ws.goalV3(sessionId, owner)
      await store.apply(create('A'))
      let actor
      const host = {
        captureAnchor: () => null, captureControlAnchor: () => ({ anchor: {} }),
        async submit(dispatch) { dispatches++; await actor.submit(dispatch.inputId, dispatch.text) },
        turn: id => actor.session.input(id) ?? { status: 'absent' },
        idle: () => true, pendingHuman: () => false, cancel: () => {},
      }
      const model = {
        async generate(request, emit) {
          calls++
          entered.resolve(request.inputId)
          await release.promise
          request.onUsage({ attempt: 1, usage: attempt(105000) })
          emit('Delivered')
          return { type: 'end' }
        },
      }
      const coordinator = await ws.goalV3Coordinator(sessionId, owner, { host })
      actor = await loc.execute(log, model, { goalV3Coordinator: coordinator })
      try {
        expect(await coordinator.armFromControl({
          sessionId, action: 'create', commandId: 'A', goalId: 'A', revision: 1,
        })).toBe(true)
        await coordinator.wake()
        expect(dispatches).toBe(1)
        const input = await entered.promise
        const current = await store.read()
        expect(current.openRound).toBe(1)
        if (change === 'complete') {
          const completed = await store.apply({
            type: 'complete', actor: 'user', commandId: 'done-A', expected: current.ref,
            evidence: ['Verified by operator'],
          })
          expect(completed.goal.openRound).toBe(1)
          await store.apply(create('B', completed.goal.ref))
        } else {
          await store.apply({ type: 'clear', actor: 'user', commandId: 'remove-A', expected: current.ref })
          expect(await store.state()).toEqual({ sessionId, goal: null, seq: 3, rounds: null, budget: null })
          if (change === 'clear then create') await store.apply(create('B'))
          await coordinator.wake()
          expect(await coordinator.armFromControl({
            sessionId, action: 'create', commandId: 'A', goalId: 'A', revision: 1,
          })).toBe(false)
          expect(await store.lookup('done-A')).toBeNull()
        }
        successor = await store.state()
        expect(await store.usage('A')).toMatchObject({ complete: false, knownTokens: null })
        release.resolve()
        expect((await actor.session.settled(input)).status).toBe('completed')
        expect(await ws.goalV3TurnUsage(sessionId, owner, input)).toMatchObject({ complete: true, knownTokens: 105000 })
        expect(await store.usage('A')).toMatchObject({ complete: true, knownTokens: 105000 })
        expect(await store.state()).toEqual(successor)
      } finally {
        release.resolve()
        await coordinator.close()
        await actor.close()
      }
    })
  })
  for (let i = 0; i < 2; i++) await withResource(await open(), async ws => {
    const store = await ws.goalV3(sessionId, owner)
    expect(await store.usage('A')).toMatchObject({ knownTokens: 105000, budget: { overBy: 5000 } })
    expect(await store.state()).toEqual(successor)
  })
  expect({ calls, dispatches }).toEqual({ calls: 1, dispatches: 1 })
}
