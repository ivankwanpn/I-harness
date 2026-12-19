import { expect, it } from 'vitest'
import { openTextSession } from '@ih-neo/core'
import { lastApprovalOf } from '../src/host.mjs'
import { loggedApproval, rememberedPolicy, savedApproval } from '../src/workspace-preferences.mjs'

const snapshot = (facts) => {
  const entries = facts.map(({ at, ...fact }, index) => ({
    record: { revision: index + 1, fact },
    ...(at === undefined ? {} : { at }),
  }))
  return { headRevision: entries.length, entryAt: (revision) => entries[revision - 1] }
}
const logSnapshot = (records) => ({
  headRevision: records.length,
  entryAt: (revision) => records[revision - 1] && { record: records[revision - 1], at: records[revision - 1].at },
})

it('reads the saved approval choice, including older bare policy strings', () => {
  expect(savedApproval(null)).toBeUndefined()
  expect(savedApproval('ask-all')).toEqual({ policy: 'ask-all', at: 0 })
  expect(savedApproval('full-access')).toEqual({ policy: 'full-access', at: 0 })
  expect(savedApproval('not-a-policy')).toBeUndefined()
  expect(savedApproval('{broken')).toBeUndefined()
  expect(savedApproval(JSON.stringify({ policy: 'full-access', at: 123 }))).toEqual({
    policy: 'full-access',
    at: 123,
  })
  expect(savedApproval(JSON.stringify({ policy: 'bogus', at: 123 }))).toBeUndefined()
  expect(savedApproval(JSON.stringify({ policy: 'ask-all', at: 'now' }))).toBeUndefined()
})

it('reads the session log choice with the commit time when present', () => {
  const at = '2026-12-15T09:00:00.000Z'
  expect(loggedApproval({ policy: 'delegate', at })).toEqual({ policy: 'delegate', at: Date.parse(at) })
  expect(loggedApproval({ policy: 'ask-all' })).toEqual({ policy: 'ask-all', at: 0 })
  expect(loggedApproval({ policy: 'bogus', at })).toBeUndefined()
  expect(loggedApproval(undefined)).toBeUndefined()
})

it('restores the newest choice and falls back to the conversation default', () => {
  expect(rememberedPolicy(undefined, undefined, true)).toBe('ask-changes')
  expect(rememberedPolicy(undefined, undefined, false)).toBe('scoped')
  expect(rememberedPolicy(undefined, { policy: 'delegate', at: 10 }, true)).toBe('delegate')
  expect(rememberedPolicy({ policy: 'ask-all', at: 0 }, undefined, true)).toBe('ask-all')
  expect(rememberedPolicy({ policy: 'ask-all', at: 20 }, { policy: 'full-access', at: 10 }, true)).toBe('ask-all')
  expect(rememberedPolicy({ policy: 'ask-all', at: 10 }, { policy: 'full-access', at: 20 }, true)).toBe('full-access')
  expect(rememberedPolicy({ policy: 'ask-all', at: 10 }, { policy: 'full-access', at: 10 }, true)).toBe('ask-all')
})

it('restores the newest live policy or scoped admission instead of an older full-access turn', () => {
  const at = (second) => `2026-12-15T09:00:0${second}.000Z`
  expect(
    lastApprovalOf(
      snapshot([
        { type: 'input/admitted', inputId: 'old', approval: 'full-access', at: at(1) },
        { type: 'turn/start', inputId: 'old', at: at(2) },
        { type: 'turn/end', inputId: 'old', start: 2, answer: 'done', at: at(3) },
        { type: 'input/admitted', inputId: 'next', at: at(4) },
      ]),
    ),
  ).toEqual({ policy: 'scoped', at: at(4) })
  expect(
    lastApprovalOf(
      snapshot([
        { type: 'input/admitted', inputId: 'old', approval: 'full-access', at: at(1) },
        { type: 'turn/start', inputId: 'old', at: at(2) },
        {
          type: 'turn/approval-policy',
          inputId: 'old',
          start: 2,
          previousRevision: 2,
          policy: 'ask-all',
          at: at(3),
        },
      ]),
    ),
  ).toEqual({ policy: 'ask-all', at: at(3) })
})

it('uses the policy effective at the latest turn start when a queued scoped input predates an older live change', () => {
  const at = (second) => `2026-12-15T09:00:0${second}.000Z`
  const facts = [
    { type: 'input/admitted', inputId: 'a', approval: 'full-access', at: at(1) },
    { type: 'turn/start', inputId: 'a', at: at(2) },
    { type: 'input/admitted', inputId: 'b', at: at(3) },
    {
      type: 'turn/approval-policy',
      inputId: 'a',
      start: 2,
      previousRevision: 2,
      policy: 'ask-all',
      at: at(4),
    },
    { type: 'turn/end', inputId: 'a', start: 2, answer: 'done', at: at(5) },
  ]
  expect(lastApprovalOf(snapshot(facts))).toEqual({ policy: 'ask-all', at: at(4) })
  expect(lastApprovalOf(snapshot([...facts, { type: 'turn/start', inputId: 'b', at: at(6) }]))).toEqual({
    policy: 'scoped',
    at: at(6),
  })
})

it('never takes a teammate delivery or its runtime policy for an operator choice', () => {
  const delivery = [
    { type: 'input/admitted', inputId: 'notice', origin: { kind: 'host', purpose: 'teammate' } },
    { type: 'turn/start', inputId: 'notice' },
    { type: 'turn/approval-policy', inputId: 'notice', policy: 'full-access' },
  ]
  expect(lastApprovalOf(snapshot(delivery))).toBeUndefined()
  const choices = [
    { type: 'input/admitted', inputId: 'ask', origin: { kind: 'human' }, approval: 'ask-changes' },
    { type: 'turn/start', inputId: 'ask', at: '2026-12-19T14:00:00.000Z' },
    { type: 'turn/end', inputId: 'ask', start: 2, answer: 'done' },
  ]
  for (const count of [1, 2, 3]) {
    expect(lastApprovalOf(snapshot([...choices, ...delivery.slice(0, count)]))).toEqual({
      policy: 'ask-changes', at: '2026-12-19T14:00:00.000Z',
    })
  }
  expect(lastApprovalOf(snapshot([...choices, ...delivery,
    { type: 'input/admitted', inputId: 'next', origin: { kind: 'human' } },
  ]))).toEqual({ policy: 'scoped' })
})

it('keeps older logs without a recorded choice on their default and accepts snapshots without commit times', () => {
  expect(lastApprovalOf(undefined)).toBeUndefined()
  expect(lastApprovalOf({ headRevision: 0, entryAt: () => undefined })).toBeUndefined()
  expect(lastApprovalOf(snapshot([{ type: 'turn/start', inputId: 'legacy' }]))).toBeUndefined()
  expect(
    lastApprovalOf({
      headRevision: 1,
      entryAt: () => ({
        record: {
          revision: 1,
          fact: {
            type: 'turn/approval-policy',
            inputId: 'a',
            start: 1,
            previousRevision: 1,
            policy: 'delegate',
          },
        },
      }),
    }),
  ).toEqual({ policy: 'delegate' })
})

it('records full-access then a scoped admission as two distinct facts and restores scoped', async () => {
  const records = []
  const journal = {
    sessionId: 'fixture',
    supportsToolFacts: true,
    async read() {
      return structuredClone(records)
    },
    subscribe() {
      return () => {}
    },
    async append(after, fact) {
      if (after !== records.length) throw Error('revision conflict')
      const record = {
        revision: after + 1,
        fact: structuredClone(fact),
        at: new Date(Date.UTC(2026, 11, 15, 9, 0, 0) + after * 1000).toISOString(),
      }
      records.push(record)
      return structuredClone(record)
    },
  }
  const session = await openTextSession(journal, {
    async generate(_request, emit) {
      emit('done')
      return { type: 'end' }
    },
  })
  try {
    await session.submit('full-turn', 'Use full access.', { approval: 'full-access' })
    await session.settled('full-turn')
    const fullStart = records.find((r) => r.fact.type === 'turn/start' && r.fact.inputId === 'full-turn')
    expect(lastApprovalOf(logSnapshot(records))).toEqual({
      policy: 'full-access',
      at: fullStart.at,
    })
    await session.submit('scoped-turn', 'Use only authorized tools.', { approval: 'scoped' })
    await session.settled('scoped-turn')
  } finally {
    await session.close()
  }
  const admitted = records.filter((r) => r.fact.type === 'input/admitted')
  expect(admitted.map((r) => r.fact.approval)).toEqual(['full-access', undefined])
  const scopedStart = records.find((r) => r.fact.type === 'turn/start' && r.fact.inputId === 'scoped-turn')
  expect(lastApprovalOf(logSnapshot(records))).toEqual({
    policy: 'scoped',
    at: scopedStart.at,
  })
})
