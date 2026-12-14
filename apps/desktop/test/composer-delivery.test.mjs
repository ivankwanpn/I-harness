import { it, expect } from 'vitest'
import { editDraft, freshDraft, pendingSubmission, resolveDelivery } from '../src/composer-delivery.mjs'
import { composerDrafts } from '../src/composer-drafts.mjs'
import { preferenceKey } from '../src/workspace-preferences.mjs'

function fixture() {
  const data = new Map()
  let fail = false
  const store = composerDrafts({
    getItem: (key) => data.get(key) ?? null,
    setItem(key, value) {
      if (fail) throw Error('quota')
      data.set(key, value)
    },
  })
  return {
    data,
    store,
    quota(value) {
      fail = value
    },
  }
}
const a = preferenceKey('one', 'draft', 'main'),
  b = preferenceKey('two', 'draft', 'main')
it('keeps explicit queue after refusal and editing under a live steer preference', () => {
  const { store } = fixture()
  const typed = { text: 'queued', delivery: 'queue' }
  const bound = { inputId: 'refused', text: typed.text, attemptBirth: 'saved' }
  store.write(a, pendingSubmission(typed, bound))
  expect(bound).not.toHaveProperty('delivery')
  for (const next of [editDraft(store.read(a), 'corrected'), freshDraft(store.read(a))]) {
    expect(next).not.toHaveProperty('inputId')
    expect(resolveDelivery(next, true, 'steer')).toMatchObject({ kind: 'queue', hint: 'queue' })
  }
  const ordinary = editDraft(pendingSubmission({ text: 'regular' }, bound), 'changed')
  expect(resolveDelivery(ordinary, true, 'steer').kind).toBe('steer')
})
it.each([
  ['aside', 'btw', '送出旁問'],
  ['steer', 'steer', '引導目前回合'],
  ['queue', 'queue', '加入下一回合佇列'],
])('keeps the selected %s route with its text through persistence', (delivery, slash, label) => {
  const { store } = fixture()
  const draft = editDraft({ text: '', delivery }, '  保留首尾空白  ')
  store.write(a, draft)
  store.write(b, { text: 'other' })
  expect(resolveDelivery(store.read(a), true, 'steer')).toMatchObject({
    label,
    kind: delivery,
    text: draft.text,
    typed: false,
  })
  expect(resolveDelivery(store.read(b), true, 'queue')).toMatchObject({ kind: 'queue', text: 'other' })
  expect(resolveDelivery({ text: '/' + slash + ' one\ntwo' }, true, 'queue')).toMatchObject({
    label,
    kind: delivery,
    text: 'one\ntwo',
    typed: true,
  })
})
it('does not promote an explicit side question or steer when the active turn ends', () => {
  for (const d of [
    { delivery: 'aside' },
    { delivery: 'steer' },
    { asideId: 'saved' },
    { steerId: 'saved' },
  ]) {
    expect(resolveDelivery({ ...d, text: 'keep' }, false, 'queue')).toMatchObject({
      control: true,
      needsTurn: true,
    })
  }
  expect(resolveDelivery({ text: 'draft' }, false, 'steer')).toMatchObject({
    kind: 'queue',
    needsTurn: false,
  })
  expect(resolveDelivery({ text: '/btw draft' }, false, 'queue')).toMatchObject({
    kind: 'aside',
    needsTurn: true,
    typed: true,
  })
  expect(resolveDelivery({ text: 'draft' }, true, 'steer').kind).toBe('steer')
})
it('keeps control-looking text inside an existing delivery choice or a retry', () => {
  const q = { text: '/steer a', inputId: 'committed' }
  expect(resolveDelivery(q, true, 'steer')).toMatchObject({ kind: 'queue', typed: false, text: q.text })
  const s = { text: '/queue x', asideId: 'before' }
  expect(resolveDelivery(s, true, 'queue')).toMatchObject({ kind: 'aside', typed: false, text: s.text })
  expect(editDraft(s, s.text)).toBe(s)
  const edited = editDraft(s, '/steer hidden')
  expect(edited).toEqual({ delivery: 'aside', text: '/steer hidden' })
  expect(resolveDelivery(edited, true, 'queue').kind).toBe('aside')
})
it.each(['inputId', 'steerId', 'asideId'])('only consumes the same acknowledged %s', (field) => {
  const { store } = fixture()
  const original = { text: 'draft', [field]: 'event-1', attemptBirth: 'a' }
  for (const patch of [
    { text: 'next' },
    { attemptBirth: 'b' },
    { [field]: 'event-2' },
    { selection: { model: 'other' } },
    { approval: 'ask' },
    { imageIds: ['fresh'] },
  ]) {
    const current = { ...original, ...patch }
    store.write(a, current)
    store.acknowledge(a, original)
    expect(store.read(a)).toEqual(current)
  }
  store.write(a, original)
  store.acknowledge(a, structuredClone(original))
  expect(store.read(a)).toEqual({ text: '' })
  store.write(a, { text: 'draft' })
  store.acknowledge(a, original)
  expect(store.read(a)).toEqual({ text: 'draft' })
})
it('keeps a failed write separate from persisted drafts until the store recovers', () => {
  const { store, data, quota } = fixture()
  const sent = { text: 'sent', inputId: 'id' },
    draft = { text: 'still editing', delivery: 'aside' }
  store.write(a, sent)
  store.write(b, { text: 'another' })
  quota(true)
  expect(store.write(a, draft)).toBe(false)
  store.acknowledge(a, sent)
  expect(store.isUnsaved(a)).toBe(true)
  expect(store.read(a)).toEqual(draft)
  expect(store.read(b)).toEqual({ text: 'another' })
  quota(false)
  expect(store.write(a, draft)).toBe(true)
  expect(store.isUnsaved(a)).toBe(false)
  expect(JSON.parse(data.get(a))).toEqual(draft)
})
it('never rewrites malformed data on a passive open', () => {
  const { data, store } = fixture()
  for (const value of ['{', 'null', '12', '{"text":false}']) {
    data.set(a, value)
    expect(store.read(a)).toEqual({ text: '' })
    expect(data.get(a)).toBe(value)
  }
})
