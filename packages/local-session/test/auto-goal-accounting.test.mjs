import { expect, it, vi } from 'vitest'
import { reserveGoalJob, guardGoalModel } from '../src/goal-run-model.mjs'
import { hasOriginalJobDispatch } from '../src/goal-run-store.mjs'
const input = 'goal-round:' + '7'.repeat(64),
  signal = new AbortController().signal
const job = {
  id: 'a'.repeat(64),
  sessionId: 's',
  birth: 'b'.repeat(64),
  kind: 'summary',
  trigger: 'automatic-summary',
  autoTurn: { inputId: input, admitted: 1, start: 2, end: 6 },
}
it.each(['pending', 'charged'])(
  'rechecks a %s background reservation inside the foreground budget write',
  async (mode) => {
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers()
    const binding = { model: 'book', profile: 'local', fingerprint: 'd'.repeat(64) }
    const state = {
      current: input,
      phase: 'reserved',
      sessionId: 's',
      goalId: 'g',
      controlRevision: 4,
      objective: 'Verify',
      anchor: { selection: binding, fingerprint: binding.fingerprint },
    }
    const facts = []
    let total = { knownTokens: 40, complete: true, partial: 0, missing: 0 }
    const owner = {
      closed: false,
      permit: { inputId: input, signal },
      data: { state, roundsByGoal: new Map(), dispatches: new Map() },
      totals: () => total,
      write: async (fn) => {
        const e = fn(owner.data)
        if (e) facts.push(e.type)
        if (e?.type === 'aux-dispatch')
          total =
            mode === 'pending' ? { ...total, complete: false, missing: 1 } : { ...total, knownTokens: 50 }
      },
    }
    const store = { local: () => owner }
    const goal = { ref: { id: 'g' }, objective: 'Verify', status: 'active', usedTokens: 40, budgetTokens: 50 }
    const domain = {
      state: async () => ({ goal, controlRevision: 4 }),
      account: async () => {},
      read: async () => {
        entered.resolve()
        await release.promise
        return goal
      },
    }
    const generate = vi.fn(async () => ({ type: 'end' }))
    const model = guardGoalModel({ generate }, { store, sessionId: 's', birth: job.birth, binding, domain })
    const pending = model.generate({ inputId: input, step: 2, start: 2, signal }, vi.fn())
    await entered.promise
    await reserveGoalJob(store, (_id, _b, read) => read(domain), job, signal)
    release.resolve()
    await expect(pending).rejects.toMatchObject({
      code: mode === 'pending' ? 'GOAL_USAGE_UNCONFIRMED' : 'GOAL_BUDGET_EXHAUSTED',
    })
    expect(facts).toEqual(['aux-dispatch'])
    expect(generate).not.toHaveBeenCalled()
  },
)
it('does not use an automatic summary to bypass the original goal ownership or its exhausted budget', async () => {
  const read = vi.fn()
  await expect(reserveGoalJob({ local: () => undefined }, read, job, signal)).rejects.toMatchObject({
    code: 'GOAL_OWNER_NOT_ATTACHED',
  })
  expect(read).not.toHaveBeenCalled()
  const owner = {
    closed: false,
    permit: { inputId: input, signal },
    data: { state: { current: input, phase: 'reserved', goalId: 'g', controlRevision: 4 } },
    totals: () => ({ knownTokens: 50, complete: true }),
    write: (fn) => fn(owner.data),
  }
  const domain = {
    account: async () => {},
    state: () => ({ controlRevision: 4, goal: { ref: { id: 'g' }, status: 'active', budgetTokens: 50 } }),
  }
  await expect(
    reserveGoalJob({ local: () => owner }, (_id, _b, fn) => fn(domain), job, signal),
  ).rejects.toMatchObject({ code: 'GOAL_BUDGET_EXHAUSTED' })
  expect(
    hasOriginalJobDispatch(
      { state: { sessionId: 's', birth: job.birth }, rounds: new Map(), dispatches: new Map() },
      job,
      { purpose: 'summary', sessionId: 's', inputId: job.id },
    ),
  ).toBe(false)
})
