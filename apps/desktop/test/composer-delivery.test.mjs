import { it, expect } from 'vitest'
import {
  draftDelivery,
  editDraft,
  messageDraft,
  canRestoreSteer,
  resolveDelivery,
  refusedBeforeAdmission,
  admissionMatches,
  attemptGenerationChanged,
} from '../src/composer-delivery.mjs'

const selection = { profile: 'one', model: 'swift', reasoningEffort: 'low' }

it('preserves literal slash content on a /btw retry and keeps plain side drafts editable', () => {
  const references = [{ name: 'Parent' }]
  expect(messageDraft('What changed?', references)).toEqual({ text: 'What changed?', references })
  for (const text of ['/goal check', '  /目標 說明', '/compact notes', '/btw /goal', '/queue next']) {
    const draft = messageDraft(text, references)
    expect(draft.references).toBe(references)
    const retry = editDraft({ ...draft, references: [] }, text + ' again')
    expect(draftDelivery(retry)).toBe('queue')
    expect(resolveDelivery(retry, false, 'steer')).toMatchObject({
      typed: false, control: false, needsTurn: false, text: text + ' again',
    })
  }
})

it('retains literal slash text in editable forks without requiring side references', () => {
  for (const text of ['/goal literal', '  /compact report', '/btw notes', '/queue /steer file']) {
    const draft = messageDraft(text)
    expect(draft).toEqual({ text, delivery: 'queue' })
    const edited = editDraft(draft, text + ' amended')
    expect(resolveDelivery(edited, false, 'steer')).toMatchObject({
      typed: false, control: false, needsTurn: false, text: text + ' amended',
    })
  }
})

it('requires an empty composer even for an image-only steer and preserves whitespace', () => {
  const empty = { birth: 'a', ready: true, draft: { text: '' } }
  expect(canRestoreSteer(empty)).toBe(true)
  for (const draft of [
    { text: 'unsent text' },
    { text: ' \t\n' },
    { text: '', references: [{ name: 'file' }] },
    { text: '', delivery: 'queue' },
  ])
    expect(canRestoreSteer({ ...empty, draft })).toBe(false)
  for (const blocked of [{ hasMedia: true }, { missingAttachments: true }, { ready: false }, { birth: undefined }])
    expect(canRestoreSteer({ ...empty, ...blocked })).toBe(false)
})

it('rechecks the same empty draft and session when steer images return', () => {
  const started = { birth: 'a', ready: true, draft: { text: '' } }
  const edited = editDraft(started.draft, 'new text')
  expect(canRestoreSteer({ ...started }, started)).toBe(true)
  for (const change of [
    { draft: edited },
    { draft: editDraft(edited, '') },
    { birth: 'b' },
    { ready: false },
    { hasMedia: true },
    { missingAttachments: true },
  ])
    expect(canRestoreSteer({ ...started, ...change }, started)).toBe(false)
})

it('keeps an explicit delivery choice with the edited text', () => {
  for (const delivery of ['queue', 'aside', 'steer']) {
    const draft = editDraft({ text: '', delivery }, '  保留首尾空白  ')
    expect(draft).toEqual({ text: '  保留首尾空白  ', delivery })
    expect(draftDelivery(draft)).toBe(delivery)
    expect(resolveDelivery(draft, true, 'steer')).toMatchObject({
      kind: delivery,
      text: draft.text,
      typed: false,
      hint: delivery,
    })
  }
  expect(editDraft({ text: 'same' }, 'same')).toEqual({ text: 'same' })
  expect(draftDelivery({ text: 'plain' })).toBeUndefined()
  expect(editDraft({ text: 'plain' }, 'next')).toEqual({ text: 'next' })
})

it.each([
  ['aside', 'btw', '送出旁問'],
  ['steer', 'steer', '引導目前回合'],
  ['queue', 'queue', '加入下一回合佇列'],
])('routes /%s with its text and label', (delivery, slash, label) => {
  expect(resolveDelivery({ text: '/' + slash + ' one\ntwo' }, true, 'queue')).toMatchObject({
    label,
    kind: delivery,
    text: 'one\ntwo',
    typed: true,
  })
})

it('does not promote an explicit side question or steer when the active turn ends', () => {
  for (const d of [{ delivery: 'aside' }, { delivery: 'steer' }]) {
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

it('keeps control-looking text inside an existing delivery choice', () => {
  const q = { text: '/steer a', delivery: 'queue' }
  expect(resolveDelivery(q, true, 'steer')).toMatchObject({ kind: 'queue', typed: false, text: q.text })
  const s = { text: '/queue x', delivery: 'aside' }
  expect(resolveDelivery(s, true, 'queue')).toMatchObject({ kind: 'aside', typed: false, text: s.text })
  expect(editDraft(s, s.text)).toBe(s)
  const edited = editDraft(s, '/steer hidden')
  expect(edited).toEqual({ text: '/steer hidden', delivery: 'aside' })
  expect(resolveDelivery(edited, true, 'queue').kind).toBe('aside')
})

it('returns to editing only for a structured refusal before admission', () => {
  for (const reply of [
    { ok: true },
    { ok: false, error: { code: 'JOURNAL_UNCONFIRMED' } },
    { ok: false, error: { message: 'MODEL_NOT_CONFIGURED' } },
    { ok: false },
    undefined,
  ])
    expect(refusedBeforeAdmission('submit', reply)).toBe(false)
  expect(
    refusedBeforeAdmission('submit', { ok: false, error: { code: 'REASONING_EFFORT_UNAVAILABLE' } }),
  ).toBe(true)
  expect(refusedBeforeAdmission('steer', { ok: false, error: { code: 'INVALID_STEER' } })).toBe(true)
  expect(refusedBeforeAdmission('aside', { ok: false, error: { code: 'INVALID_STEER' } })).toBe(false)
  for (const kind of ['submit', 'steer', 'aside'])
    expect(
      refusedBeforeAdmission(kind, { ok: false, error: { code: 'DRAFT_SESSION_CHANGED' } }),
    ).toBe(true)
  expect(
    refusedBeforeAdmission('submit', { ok: false, error: { code: 'VIEW_REPLACED' } }),
  ).toBe(false)
})

it('detects a pending attempt bound to a different session generation', () => {
  const oldBirth = 'a'.repeat(64)
  const newBirth = 'b'.repeat(64)
  for (const kind of ['submit', 'steer', 'aside']) {
    const attempt = { kind, id: 'identity', payload: { text: 'original', attemptBirth: oldBirth } }
    expect(attemptGenerationChanged(attempt, oldBirth)).toBe(false)
    expect(attemptGenerationChanged(attempt, newBirth)).toBe(true)
    expect(attemptGenerationChanged(attempt, undefined)).toBe(true)
  }
  // Attempts submitted before the session had a generation carry no binding, as
  // the retry payload itself omits attemptBirth in that case.
  expect(attemptGenerationChanged({ payload: { text: 'original' } }, newBirth)).toBe(false)
  expect(attemptGenerationChanged({ payload: { text: 'original' } }, undefined)).toBe(false)
  expect(attemptGenerationChanged(null, newBirth)).toBe(false)
  expect(attemptGenerationChanged(undefined, undefined)).toBe(false)
})

it('matches admission including original model, effort and approval', () => {
  const attempt = { kind: 'submit', id: 'q', payload: { text: 'check', approval: 'scoped', selection } }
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
    { images: [{ sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 1 }] },
  ])
    expect(admissionMatches(attempt, { ...accepted, ...diff })).toBe(false)
  expect(admissionMatches(attempt, undefined)).toBe(false)
})

it.each(['steer', 'aside'])('matches a %s receipt with its start and admission', (kind) => {
  const field = kind === 'steer' ? 'steerId' : 'asideId'
  const attempt = { kind, id: 's', payload: { text: 'append', ifStartedAt: 4 } }
  const accepted = { [field]: 's', inputId: 'one', text: 'append', start: 4 }
  expect(admissionMatches(attempt, accepted)).toBe(true)
  expect(admissionMatches(attempt, { ...accepted, [field]: 'other' })).toBe(false)
  expect(admissionMatches(attempt, { ...accepted, text: 'other' })).toBe(false)
  expect(admissionMatches(attempt, { ...accepted, start: 7 })).toBe(false)
  expect(admissionMatches(attempt, { ...accepted, inputId: undefined })).toBe(false)
})

it.each(['', 'look at these'])('keeps pictures on the chosen route and checks their ordered receipt for %j', text => {
  for (const [primary, other] of [['steer', 'queue'], ['queue', 'steer']]) {
    const draft = { text }
    expect(resolveDelivery(draft, true, primary, false, 2)).toMatchObject({ kind: primary, alternate: other })
    expect(resolveDelivery(draft, false, primary, false, 2)).toMatchObject({ kind: 'queue', needsTurn: false })
    expect(resolveDelivery({ text: '/' + primary + ' ' + text }, true, other, false, 2))
      .toMatchObject({ kind: primary, typed: true, alternate: undefined })
    for (const [content, video] of [[{ text, references: [{ name: 'file' }] }, false], [draft, true]])
      expect(resolveDelivery(content, true, primary, video, 2)).toMatchObject({ kind: 'queue', alternate: undefined })
  }
  const refs = ['a', 'b'].map(id => ({ sha256: id.repeat(64), mediaType: 'image/png', bytes: 9, width: 1, height: 2 }))
  const payload = { steerId: 's', text, images: refs, ifStartedAt: 3 }
  const item = { kind: 'steer', id: 's', payload }
  const reply = { inputId: 'turn', steerId: 's', start: 3, text, images: refs }
  expect(admissionMatches(item, reply)).toBe(true)
  for (const images of [undefined, refs.slice(1), [...refs].reverse()])
    expect(admissionMatches(item, { ...reply, images })).toBe(false)
  expect(refusedBeforeAdmission('steer', { ok: false, error: { code: 'IMAGE_INPUT_UNSUPPORTED' } })).toBe(true)
  expect(refusedBeforeAdmission('steer', { ok: false, error: { code: 'STEER_ID_CONFLICT' } })).toBe(false)
})
