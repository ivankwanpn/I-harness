import { expect, it, onTestFinished, vi } from 'vitest'
import { completedTextTurns, decodeTurnFact, openTextSession, replayTextHistory } from '@ih-neo/core'

const human = { kind: 'human' }
const host = { kind: 'host', purpose: 'automation' }
const goal = { kind: 'goal', goalId: 'g', revision: 1, round: 1 }
const image = { sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 69, width: 1, height: 1, name: 'a.png' }
const other = { ...image, sha256: 'b'.repeat(64), name: 'b.png' }
const photo = { origin: human, images: [image] }
const steer = { type: 'steer/admitted', inputId: 'run', start: 2, steerId: 'photo', text: '' }
const admission = { ...steer, ...photo }
const end = { type: 'end' }

function journal(capabilities = {}) {
  const records = []
  let notify
  return {
    sessionId: 'image-steering',
    supportsToolFacts: true,
    supportsSteering: true,
    supportsTurnOrigin: true,
    ...capabilities,
    async read() { return structuredClone(records) },
    subscribe(listener) {
      notify = listener
      return () => { notify = undefined }
    },
    async append(after, fact) {
      if (after !== records.length) throw Error('Unexpected revision')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      records.push(record)
      notify?.(record)
      return record
    },
  }
}

it('owns ordered image steers at ingress and replays them under the target input, once', async () => {
  const store = journal(), entered = Promise.withResolvers(), release = Promise.withResolvers()
  const seen = []
  const model = {
    async generate(request, emit) {
      seen.push(request)
      if (seen.length === 1) {
        entered.resolve()
        await release.promise
        emit('first answer')
      } else emit('done')
      return end
    },
  }
  const session = await openTextSession(store, model)
  const mixed = { origin: human, images: [other, image] }
  try {
    await session.submit('run', 'initial')
    await entered.promise
    const supplied = structuredClone(photo)
    const first = session.steer('photo', '', supplied)
    supplied.images[0].name = 'mutated.png'
    supplied.images.push(other)
    supplied.origin.kind = 'host'
    const duplicate = session.steer('photo', '', structuredClone(photo))
    const pending = await first
    expect(await duplicate).toEqual(pending)
    expect(pending).toMatchObject({ inputId: 'run', start: 2, admitted: 3, status: 'pending', ...photo })
    expect(Object.isFrozen(pending.images)).toBe(true)
    expect(Object.isFrozen(pending.images[0])).toBe(true)
    expect(session.eventsAfter(2)).toEqual([{ revision: 3, fact: admission }])
    await session.steer('skip', 'omit', { origin: human, images: [other] })
    expect(await session.cancelSteer('skip')).toMatchObject({ status: 'cancelled', images: [other] })
    await session.steer('mixed', 'compare', mixed)
    for (const images of [[image, other], [image], [other, { ...image, name: 'rename.png' }], undefined]) {
      await expect(session.steer('mixed', 'compare', { origin: human, images }))
        .rejects.toMatchObject({ code: 'STEER_ID_CONFLICT', inputId: 'run' })
    }
    expect(session.snapshot().messages).toEqual([])
    release.resolve()
    expect(await session.settled('run')).toMatchObject({ status: 'completed' })
    expect(seen).toHaveLength(2)
    expect(seen[1].messages).toEqual([
      { role: 'user', content: 'initial' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: '', images: [image], imageInputId: 'run' },
      { role: 'user', content: 'compare', images: [other, image], imageInputId: 'run' },
    ])
    const records = await store.read()
    expect(records.at(-2).fact).toEqual({
      type: 'steer/applied', inputId: 'run', start: 2, after: 2, steerIds: ['photo', 'mixed'], priorAnswer: 'first answer',
    })
    expect(replayTextHistory(records)).toEqual(session.snapshot())
    const [turn] = completedTextTurns(records)
    expect(turn.revisions).toEqual([1, 7, 3, 6, 8])
    expect(turn.messages).toEqual([...seen[1].messages, { role: 'assistant', content: 'done' }])
    const [rendered] = completedTextTurns(records, {
      inputText: source => source.steerId === 'mixed' ? 'short' : undefined,
    })
    expect(rendered.messages[3]).toEqual({ ...seen[1].messages[3], content: 'short' })
  } finally {
    release.resolve()
    await session.close()
  }
  const reopened = await openTextSession(store, model)
  onTestFinished(() => reopened.close())
  expect(await reopened.steer('mixed', 'compare', structuredClone(mixed))).toMatchObject({ status: 'applied', ...mixed })
  expect(await reopened.controlReceipt('steer', 'skip')).toMatchObject({ status: 'cancelled', images: [other] })
  await expect(reopened.steer('photo', '', { origin: human, images: [other] }))
    .rejects.toMatchObject({ code: 'STEER_ID_CONFLICT' })
  expect(await store.read()).toHaveLength(8)
  await reopened.submit('next', 'follow-up')
  await reopened.settled('next')
  expect(seen[2].messages.slice(0, 4)).toEqual(seen[1].messages)
})

it('keeps the original tool continuation and exposes the admission revision to the active window', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), token = {}
  const requests = [], prepare = vi.fn()
  const definition = name => ({ name, description: 'fixture', inputSchema: { type: 'object' } })
  const call = { id: 'read-1', name: 'read', argumentsJson: '{}' }
  const model = {
    activeContextReset: 'stateless',
    async prepare(request) {
      return {
        measurement: { coverage: 'complete', bodyBytes: 100, estimatedInputTokens: 100, inputCeilingTokens: 10 },
        generate: emit => model.generate(request, emit),
      }
    },
    async generate(request, emit) {
      requests.push(request)
      if (requests.length === 1) return { type: 'tools', calls: [call], continuation: token }
      emit('done')
      return end
    },
  }
  const session = await openTextSession(journal(), model, {
    tools: [{
      definition: definition('read'), effect: 'read',
      async execute() {
        entered.resolve()
        await release.promise
        return { content: 'result' }
      },
    }],
    openActiveTurnWindow: () => ({
      reader: { definition: definition('read_turn_evidence'), execute: async () => ({ content: 'unused' }) },
      prepare,
    }),
  })
  try {
    await session.submit('run', 'read')
    await entered.promise
    const { admitted } = await session.steer('photo', '', photo)
    release.resolve()
    expect(await session.settled('run')).toMatchObject({ status: 'completed' })
    const message = { role: 'user', content: '', imageInputId: 'run', images: [image] }
    expect(requests[1].continuation).toBe(token)
    expect(requests[1].messages.slice(-2)).toEqual([{ role: 'tool', callId: 'read-1', content: 'result' }, message])
    expect(prepare).toHaveBeenCalledOnce()
    expect(prepare.mock.calls[0][0].entries.at(-1)).toEqual({ revision: admitted, message })
    expect(session.eventsAfter(0).filter(r => r.fact.images)).toEqual([{ revision: admitted, fact: admission }])
  } finally {
    release.resolve()
    await session.close()
  }
})

it('does not retarget an image steer queued behind the original turn’s final commit', async () => {
  const store = journal(), closing = Promise.withResolvers(), commit = Promise.withResolvers()
  const append = store.append
  store.append = async (after, fact) => {
    if (fact.inputId === 'run' && fact.type === 'turn/end') {
      closing.resolve()
      await commit.promise
    }
    return append(after, fact)
  }
  const session = await openTextSession(store, { generate: async () => end })
  try {
    await session.submit('run', 'initial')
    await closing.promise
    const next = session.submit('next', 'another question')
    const rejected = expect(session.steer('late', '', photo))
      .rejects.toMatchObject({ code: 'STEER_TARGET_CLOSED', inputId: 'run' })
    commit.resolve()
    await Promise.all([next, rejected])
    await session.settled('next')
    expect(session.steerState('late')).toBeUndefined()
    expect(session.snapshot().messages.some(m => m.images)).toBe(false)
  } finally {
    commit.resolve()
    await session.close()
  }
})

it('rejects malformed metadata and unattested image steers on admission and decoding', async () => {
  const store = journal()
  const session = await openTextSession(store, { generate: vi.fn() })
  onTestFinished(() => session.close())
  for (const images of [[], null, [{ ...image, dataBase64: 'synthetic' }], [{ ...image, bytes: 0 }], Array(11).fill(image)]) {
    await expect(session.steer('bad', 'text', { origin: human, images }))
      .rejects.toMatchObject({ code: 'INVALID_IMAGE_REFERENCE' })
    expect(() => decodeTurnFact({ ...admission, text: 'text', images })).toThrow()
  }
  for (const origin of [undefined, host, goal]) {
    await expect(session.steer('bad', 'text', { origin, images: [image] }))
      .rejects.toMatchObject({ code: 'INVALID_TURN_ORIGIN' })
    expect(() => decodeTurnFact({ ...steer, text: 'text', images: [image], ...(origin && { origin }) })).toThrow()
  }
  await expect(session.steer('empty', '  ')).rejects.toMatchObject({ code: 'INVALID_STEER' })
  expect(await store.read()).toEqual([])
})

it.each([
  [{ supportsToolFacts: false }, 'JOURNAL_IMAGE_SUPPORT_REQUIRED'],
  [{ supportsToolFacts: undefined }, 'JOURNAL_IMAGE_SUPPORT_REQUIRED'],
  [{ supportsSteering: false }, 'JOURNAL_STEERING_UNAVAILABLE'],
  [{ supportsTurnOrigin: false }, 'JOURNAL_TURN_ORIGIN_REQUIRED'],
])('refuses image steering before writing to an incapable journal (%o)', async (caps, code) => {
  const store = journal(caps)
  const session = await openTextSession(store, { generate: vi.fn() })
  onTestFinished(() => session.close())
  await expect(session.steer('bad', '', photo)).rejects.toMatchObject({ code })
  expect(await store.read()).toEqual([])
})

it('detects changed duplicate receipts and keeps unapplied images and legacy text out of later turns', () => {
  const prefix = [
    { revision: 1, fact: { type: 'input/admitted', inputId: 'run', text: 'task' } },
    { revision: 2, fact: { type: 'turn/start', inputId: 'run' } },
    { revision: 3, fact: admission },
  ]
  expect(() => replayTextHistory([...prefix, { revision: 3, fact: { ...admission, images: [other] } }])).toThrow()
  const legacy = { type: 'steer/admitted', inputId: 'run', start: 2, steerId: 'old', text: 'legacy' }
  const snapshot = replayTextHistory([
    ...prefix, structuredClone(prefix[2]), { revision: 4, fact: legacy },
    { revision: 5, fact: { type: 'turn/interrupted', inputId: 'run', start: 2 } },
  ])
  expect(snapshot.steering[0]).toMatchObject({ ...photo, status: 'unapplied', resolved: 5 })
  expect(snapshot.steering[1]).not.toHaveProperty('images')
  expect(snapshot.messages).toEqual([])
})
