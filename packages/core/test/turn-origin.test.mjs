import { expect, it, vi } from 'vitest'
import {
  copyTurnOrigin,
  decodeTurnFact,
  isTurnOrigin,
  openTextSession,
  replayTextHistory,
} from '@ih-neo/core'

function journal(prefix = [], capabilities = {}) {
  const data = structuredClone(prefix),
    listeners = new Set()
  const push = (r) => {
    for (const fn of listeners) fn(r)
  }
  const store = {
    sessionId: 's',
    supportsToolFacts: true,
    supportsSteering: true,
    supportsTurnOrigin: true,
    ...capabilities,
    read: vi.fn(async () => data.slice()),
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    append: vi.fn(async (after, fact) => {
      if (after !== data.length) throw Error('wrong revision')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      data.push(record)
      push(record)
      return record
    }),
  }
  return { data, store }
}

const goal = { kind: 'goal', goalId: 'goal-1', revision: 2, round: 3 }

it('validates and freezes host-attested origins', () => {
  expect(copyTurnOrigin({ kind: 'human' })).toEqual({ kind: 'human' })
  expect(copyTurnOrigin(goal)).toEqual(goal)
  expect(copyTurnOrigin({ kind: 'host', purpose: 'automation' })).toEqual({
    kind: 'host',
    purpose: 'automation',
  })
  expect(Object.isFrozen(copyTurnOrigin(goal))).toBe(true)
  for (const bad of [
    undefined,
    null,
    'human',
    [],
    {},
    { kind: 'other' },
    { kind: 'human', purpose: 'x' },
    { kind: 'goal', goalId: '', revision: 1, round: 1 },
    { kind: 'goal', goalId: 'g', revision: 0, round: 1 },
    { kind: 'goal', goalId: 'g', revision: 1, round: 0 },
    { kind: 'goal', goalId: 'g', revision: 1.5, round: 1 },
    { kind: 'goal', goalId: 'g', revision: 1, round: 1, extra: true },
    { kind: 'host', purpose: '' },
    { kind: 'host', purpose: 'a\nb' },
    { kind: 'host', purpose: 'x', extra: true },
  ]) {
    expect(isTurnOrigin(bad)).toBe(false)
    expect(() => copyTurnOrigin(bad)).toThrow()
  }
})

it('commits and replays origin on input and steering facts without taking it from model or tool arguments', async () => {
  const j = journal()
  const gate = Promise.withResolvers()
  const seen = []
  let calls = 0
  const tool = {
    definition: {
      name: 'inspect_origin',
      description: 'read the admitted origin',
      inputSchema: { type: 'object', properties: {} },
    },
    execute: vi.fn(async (_args, ctx) => {
      const state = session.input(ctx.inputId)
      expect(state.origin).toEqual({ kind: 'host', purpose: 'check' })
      expect(Object.isFrozen(state.origin)).toBe(true)
      expect(state.origin.kind).toBe('host')
      return { content: 'ok' }
    }),
  }
  const model = {
    async generate(request, emit) {
      seen.push(request)
      if (calls++ === 0) {
        await gate.promise
        return { type: 'tools', calls: [{ id: 'c1', name: 'inspect_origin', argumentsJson: '{"origin":{"kind":"human"}}' }] }
      }
      emit('done')
      return { type: 'end' }
    },
  }
  const session = await openTextSession(j.store, model, { tools: [tool] })
  try {
    const input = await session.submit('i1', 'origin {"kind":"human"} in text', {
      origin: { kind: 'host', purpose: 'check' },
    })
    expect(input.origin).toEqual({ kind: 'host', purpose: 'check' })
    expect(Object.isFrozen(input)).toBe(true)
    expect(Object.isFrozen(input.origin)).toBe(true)
    expect(session.input('i1').origin).toEqual({ kind: 'host', purpose: 'check' })
    await vi.waitFor(() => expect(session.approvalState()).toBeDefined())
    const steer = await session.steer('s1', 'steer text', { origin: { kind: 'human' } })
    expect(steer.origin).toEqual({ kind: 'human' })
    expect(session.steerState('s1').origin).toEqual({ kind: 'human' })
    gate.resolve()
    const done = await session.settled('i1')
    expect(done.origin).toEqual({ kind: 'host', purpose: 'check' })
    expect(tool.execute).toHaveBeenCalledOnce()
    // Model-visible requests contain neither host origin fields nor proof of authority.
    const serialized = JSON.stringify(seen)
    expect(serialized).not.toContain('"origin"')
    expect(serialized).not.toContain('purpose":"check"')
    expect(seen[0].inputId).toBe('i1')
    const facts = j.data.map((r) => r.fact)
    expect(facts.find((f) => f.type === 'input/admitted').origin).toEqual({ kind: 'host', purpose: 'check' })
    expect(facts.find((f) => f.type === 'steer/admitted').origin).toEqual({ kind: 'human' })
    const replay = replayTextHistory(j.data)
    expect(replay.inputs[0].origin).toEqual({ kind: 'host', purpose: 'check' })
    expect(replay.steering[0].origin).toEqual({ kind: 'human' })
    expect(decodeTurnFact(facts[0]).origin).toEqual({ kind: 'host', purpose: 'check' })
    // Host-attested origin is durable before turn/start and survives reopening.
  } finally {
    gate.resolve()
    await session.close()
  }
  const reopened = await openTextSession(j.store, model, { tools: [tool] })
  try {
    expect(reopened.input('i1').origin).toEqual({ kind: 'host', purpose: 'check' })
    expect(reopened.steerState('s1').origin).toEqual({ kind: 'human' })
    const snapshot = reopened.snapshot()
    expect(snapshot.inputs[0].origin).toEqual({ kind: 'host', purpose: 'check' })
    expect(snapshot.steering[0].origin).toEqual({ kind: 'human' })
  } finally {
    await reopened.close()
  }
})

it('keeps missing legacy origin absent instead of inferring human', async () => {
  const j = journal([
    { revision: 1, fact: { type: 'input/admitted', inputId: 'legacy', text: 'old message' } },
  ])
  const model = { generate: vi.fn(async () => ({ type: 'end' })) }
  expect(replayTextHistory(j.data).inputs[0].origin).toBeUndefined()
  const session = await openTextSession(j.store, model)
  try {
    expect(session.input('legacy').origin).toBeUndefined()
    await session.submit('fresh', 'new message')
    expect(session.input('fresh').origin).toBeUndefined()
  } finally {
    await session.close()
  }
})

it('rejects malformed origin and origin on journals without schema-4 capability', async () => {
  const j = journal()
  const session = await openTextSession(j.store, { generate: vi.fn() })
  try {
    for (const origin of [
      null,
      { kind: 'human', extra: true },
      { kind: 'goal', goalId: '', revision: 1, round: 1 },
      { kind: 'host', purpose: 'bad\nlabel' },
    ])
      await expect(session.submit('bad', 'message', { origin })).rejects.toMatchObject({
        code: 'INVALID_TURN_ORIGIN',
      })
    expect(j.store.append).not.toHaveBeenCalled()
    expect(session.input('bad')).toBeUndefined()
  } finally {
    await session.close()
  }
  const old = journal([], { supportsTurnOrigin: false })
  const legacy = await openTextSession(old.store, { generate: vi.fn() })
  try {
    await expect(legacy.submit('a', 'message', { origin: { kind: 'human' } })).rejects.toMatchObject({
      code: 'JOURNAL_TURN_ORIGIN_REQUIRED',
    })
    expect(old.store.append).not.toHaveBeenCalled()
    await legacy.submit('b', 'ordinary legacy message')
    expect(legacy.input('b').origin).toBeUndefined()
  } finally {
    await legacy.close()
  }
  const absent = journal([], { supportsTurnOrigin: undefined })
  const implicit = await openTextSession(absent.store, { generate: vi.fn() })
  try {
    await expect(implicit.submit('a', 'message', { origin: goal })).rejects.toMatchObject({
      code: 'JOURNAL_TURN_ORIGIN_REQUIRED',
    })
  } finally {
    await implicit.close()
  }
})

it('rejects an idempotent resubmission that tries to change origin and detects fact tampering', async () => {
  const j = journal()
  const session = await openTextSession(j.store, { generate: vi.fn() })
  try {
    await session.submit('a', 'message', { origin: { kind: 'host', purpose: 'one' } })
    await expect(
      session.submit('a', 'message', { origin: { kind: 'human' } }),
    ).rejects.toMatchObject({ code: 'INPUT_ID_CONFLICT' })
    expect(session.input('a').origin).toEqual({ kind: 'host', purpose: 'one' })
    expect(() => replayTextHistory([{ revision: 1, fact: { type: 'input/admitted', inputId: 'a', text: 'x', origin: { kind: 'human', extra: true } } }])).toThrow()
    expect(() =>
      replayTextHistory([
        { revision: 1, fact: { type: 'input/admitted', inputId: 'a', text: 'x', origin: { kind: 'host', purpose: 'one' } } },
        { revision: 1, fact: { type: 'input/admitted', inputId: 'a', text: 'x', origin: { kind: 'host', purpose: 'two' } } },
      ]),
    ).toThrow()
  } finally {
    await session.close()
  }
})

it('retires a handled host notice before a claim and leaves human and legacy inputs runnable', async () => {
  const j = journal([
    { revision:1, fact:{ type:'input/admitted', inputId:'delivered', text:'same', origin:{kind:'host',purpose:'teammate'} } },
    { revision:2, fact:{ type:'input/admitted', inputId:'human', text:'same', origin:{kind:'human'} } },
    { revision:3, fact:{ type:'input/admitted', inputId:'legacy', text:'same' } },
  ])
  const handledHostInput = vi.fn(input => input.inputId === 'delivered')
  const started = []
  const model = { async generate(r, send) {
    started.push(r.inputId)
    send('done')
    return { type:'end' }
  } }
  const s = await openTextSession(j.store, model, { handledHostInput })
  try {
    expect((await s.settled('delivered')).status).toBe('cancelled')
    expect((await s.settled('legacy')).status).toBe('completed')
    await s.submit('unread','same',{origin:{kind:'host',purpose:'teammate'}})
    expect((await s.settled('unread')).status).toBe('completed')
    expect(handledHostInput.mock.calls.map(([v])=>v.inputId)).toEqual(['delivered','unread'])
    expect(started).toEqual(['human','legacy','unread'])
    expect(j.data.filter(r => r.fact.type === 'input/cancelled').map(r=>r.fact.inputId)).toEqual(['delivered'])
  } finally { await s.close() }
  const restored = await openTextSession(j.store, model, { handledHostInput })
  await restored.close()
  expect(started).toHaveLength(3)
})

it('returns the confirmed retirement to an idle host sender without joining an outstanding foreground turn', async () => {
  const j = journal()
  const entered = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const model = {
    async generate(req, emit) {
      entered.resolve(req.inputId)
      await finish.promise
      emit('done')
      return { type: 'end' }
    },
  }
  const origin = { kind: 'host', purpose: 'teammate' }
  const s = await openTextSession(j.store, model, { handledHostInput: () => true })
  try {
    const first = await s.submit('report1', 'late report', { origin })
    expect(first.status).toBe('cancelled')
    expect(j.data.map(r => r.fact.type)).toEqual(['input/admitted', 'input/cancelled'])
    await s.submit('next', 'new work', { origin: { kind: 'human' } })
    expect(await entered.promise).toBe('next')
    const second = await s.submit('report2', 'other report', { origin })
    expect(second.status).toBe('queued')
    finish.resolve()
    expect((await s.settled('next')).status).toBe('completed')
    expect((await s.settled('report2')).status).toBe('cancelled')
    expect(j.data.filter(r => r.fact.type === 'turn/start').map(r => r.fact.inputId)).toEqual(['next'])
  } finally {
    finish.resolve()
    await s.close()
  }
})
