import { it, expect } from 'vitest'
import {
  meteredModel,
  createInputComparisonTracker,
  readUsageReceipt,
  goalUsageAttribution,
} from '@ih-neo/model-usage'
const route = { model: 'test', profile: null, protocol: 'chat', fingerprint: 'confirmed' }
const req = (id, step, msgs, purpose) => ({
  sessionId: 'book',
  inputId: id,
  start: 1,
  step,
  ...(purpose && { purpose }),
  messages: msgs.map((content) => ({ role: 'user', content })),
  tools: [],
  signal: new AbortController().signal,
})
it('compares only the actually issued candidate and cannot turn a diagnostic failure into another call', async () => {
  const track = createInputComparisonTracker(),
    receipts = []
  let issued = 0,
    candidates = 0,
    observed = 0
  const underlying = {
    async prepare(r) {
      candidates++
      return {
        measurement: {},
        generate() {
          issued++
          r.onUsage({
            attempt: 1,
            usage: {
              inputTokenSemantics: 'includes-cache',
              inputTokens: 10,
              cacheReadTokens: 0,
              outputTokens: 1,
            },
          })
          return { type: 'end' }
        },
      }
    },
    async generate() {
      throw Error('unprepared')
    },
  }
  const model = meteredModel(underlying, {
    ...route,
    compareSelectedInput: (r) => {
      observed++
      if (r.inputId === 'broken') throw Error('diagnostic')
      return track.observe('original', route, r)
    },
    record: (r) => receipts.push(r),
    recordError: (e) => {
      throw e
    },
  })
  await model.prepare(req('a', 1, ['never chosen']))
  const first = await model.prepare(req('a', 1, ['chosen']))
  expect(observed).toBe(0)
  await first.generate(() => {})
  await expect(first.generate(() => {})).rejects.toMatchObject({ code: 'MODEL_STEP_ALREADY_USED' })
  await (await model.prepare(req('a', 3, ['chosen', 'new']))).generate(() => {})
  await (await model.prepare(req('broken', 4, ['secret content']))).generate(() => {})
  expect([candidates, issued, observed]).toEqual([4, 3, 3])
  expect(receipts[1].inputComparison).toMatchObject({
    commonMessages: 1,
    previousMessages: 1,
    messages: 2,
    toolsChanged: false,
  })
  expect(receipts[2].inputComparison).toBeUndefined()
  expect(receipts[2].attempts[0].outputTokens).toBe(1)
  expect(JSON.stringify(receipts)).not.toMatch(/never chosen|secret content/)
  const raw = {
    ...receipts[1],
    inputComparison: { ...receipts[1].inputComparison, rawText: 'private', token: 'private' },
  }
  expect(JSON.stringify(readUsageReceipt(raw))).not.toContain('private')
  const old = { ...receipts[1] }
  delete old.inputComparison
  expect(goalUsageAttribution([old], [old, raw])).toMatchObject({
    attempts: 1,
    duplicates: 1,
    knownTokens: 11,
  })
})
it('compares two independent auxiliary jobs in actual dispatch order even when both number their own step one', () => {
  const track = createInputComparisonTracker()
  track.observe('root', route, req('review-1', 1, ['a'], 'review'))
  expect(track.observe('root', route, req('review-2', 1, ['b'], 'review'))).toMatchObject({
    previous: { inputId: 'review-1', step: 1 },
    commonMessages: 0,
  })
  expect(track.observe('root', route, req('summary-1', 1, ['b'], 'summary')).previous).toBeUndefined()
})
