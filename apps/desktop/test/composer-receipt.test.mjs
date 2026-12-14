import { expect, it } from 'vitest'
import { admissionMatches, returnedDraft, restoreForEditing } from '../src/composer-receipt.mjs'
import { resolveDelivery } from '../src/composer-delivery.mjs'
const selection = { profile: 'one', model: 'swift', reasoningEffort: 'low' }
const attempt = { text: 'check', inputId: 'q', approval: 'scoped', selection }

it('keeps the original operation through a first-send reload and a change in busy enter preference', () => {
  const retry = restoreForEditing(attempt, 'newly-visible-birth', 'unbound')
  expect(retry).toMatchObject({ retryInputId: 'q', text: attempt.text })
  expect(resolveDelivery(retry, true, 'steer')).toMatchObject({ kind: 'queue', control: false })
  for (const key of ['steerId', 'asideId']) {
    const sent = { text: 'append', [key]: 'original', ifStartedAt: 4 }
    expect(admissionMatches(sent, { ...sent, inputId: 'one', start: 4 })).toBe(true)
    expect(admissionMatches(sent, { ...sent, inputId: 'two', start: 7 })).toBe(false)
    const next = restoreForEditing(sent, 'same', 'no-admission-observed')
    expect(next.ifStartedAt).toBe(4)
    expect(resolveDelivery(next, true, 'queue').kind).toBe(key === 'asideId' ? 'aside' : 'steer')
  }
})

it('returns to the editor only for a structured refusal before admission', () => {
  for (const reply of [
    { ok: true },
    { ok: false, error: { code: 'JOURNAL_UNCONFIRMED' } },
    { ok: false, error: { message: 'MODEL_NOT_CONFIGURED' } },
    undefined,
  ])
    expect(returnedDraft('submit', attempt, reply)).toBeUndefined()
  expect(
    returnedDraft('submit', attempt, { ok: false, error: { code: 'REASONING_EFFORT_UNAVAILABLE' } }),
  ).toEqual({ text: 'check', retryInputId: 'q' })
})

it('matches admission including original model, effort and approval', () => {
  const accepted = { inputId: 'q', text: 'check', binding: selection }
  expect(admissionMatches(attempt, accepted)).toBe(true)
  for (const diff of [
    { text: 'other' },
    { inputId: 'other' },
    { approval: 'ask-all' },
    { binding: undefined },
    { binding: { ...selection, profile: 'two' } },
    { binding: { ...selection, model: 'pro' } },
    { binding: { ...selection, reasoningEffort: 'high' } },
  ])
    expect(admissionMatches(attempt, { ...accepted, ...diff })).toBe(false)
})
