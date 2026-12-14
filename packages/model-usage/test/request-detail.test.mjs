import { expect, it } from 'vitest'
import { describeUsageReceipt } from '@ih-neo/model-usage'

const receipt = (attempts, metadata = {}) => ({
  version: 1,
  sessionId: 'session',
  inputId: 'input',
  start: 2,
  step: 4,
  purpose: 'turn',
  outcome: 'end',
  attempts,
  ...metadata,
})

const unknown = { input: null, cacheRead: null, cacheMiss: null, cacheWrite: null, output: null, total: null }
const zeroCoverage = { input: 0, cacheRead: 0, cacheMiss: 0, cacheWrite: 0, output: 0, total: 0 }

it('keeps measured zeros and returns the public receipt shape', () => {
  const zeros = { ...zeroCoverage }
  expect(
    describeUsageReceipt(
      receipt(
        [
          {
            inputTokenSemantics: 'includes-cache',
            inputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
          },
        ],
        { model: 'model-a', profile: 'work', protocol: 'test' },
      ),
    ),
  ).toEqual({
    inputId: 'input',
    start: 2,
    step: 4,
    purpose: 'turn',
    outcome: 'end',
    model: 'model-a',
    profile: 'work',
    protocol: 'test',
    totals: zeros,
    coverage: { input: 1, cacheRead: 1, cacheMiss: 1, cacheWrite: 1, output: 1, total: 1 },
    attempts: [{ attempt: 1, ...zeros, state: 'complete' }],
  })
})

it('counts an end without usage as one attempt of unknown size', () => {
  expect(describeUsageReceipt(receipt([{}]))).toMatchObject({
    outcome: 'end',
    model: null,
    profile: null,
    protocol: null,
    totals: unknown,
    coverage: zeroCoverage,
    attempts: [{ attempt: 1, ...unknown, state: 'missing' }],
  })
})

it('distinguishes partial counters from an attempt with no token measurements', () => {
  const detail = describeUsageReceipt(
    receipt([
      { inputTokens: 9, cacheReadTokens: 0 },
      { inputTokens: 5 },
      { inputTokenSemantics: 'includes-cache' },
      { inputTokenSemantics: 'excludes-cache', inputTokens: 10, cacheCreationTokens: 2 },
    ]),
  )
  expect(detail.attempts).toEqual([
    { attempt: 1, ...unknown, cacheRead: 0, state: 'partial' },
    { attempt: 2, ...unknown, state: 'partial' },
    { attempt: 3, ...unknown, state: 'missing' },
    { attempt: 4, ...unknown, cacheMiss: 12, cacheWrite: 2, state: 'partial' },
  ])
  expect(detail.totals).toEqual({ ...unknown, cacheRead: 0, cacheMiss: 12, cacheWrite: 2 })
  expect(detail.coverage).toEqual({ ...zeroCoverage, cacheRead: 1, cacheMiss: 1, cacheWrite: 1 })
})

it('normalizes both cache conventions and counts writes once', () => {
  const shared = { cacheReadTokens: 30, cacheCreationTokens: 20, outputTokens: 5 }
  const detail = describeUsageReceipt(
    receipt([
      { ...shared, inputTokenSemantics: 'includes-cache', inputTokens: 100 },
      { ...shared, inputTokenSemantics: 'excludes-cache', inputTokens: 50 },
    ]),
  )
  const metrics = { input: 100, cacheRead: 30, cacheMiss: 70, cacheWrite: 20, output: 5, total: 105 }
  expect(detail.attempts).toEqual([
    { attempt: 1, ...metrics, state: 'complete' },
    { attempt: 2, ...metrics, state: 'complete' },
  ])
  expect(detail.totals).toEqual({
    input: 200,
    cacheRead: 60,
    cacheMiss: 140,
    cacheWrite: 40,
    output: 10,
    total: 210,
  })
  expect(detail.coverage).toEqual({
    input: 2,
    cacheRead: 2,
    cacheMiss: 2,
    cacheWrite: 2,
    output: 2,
    total: 2,
  })
})

it('keeps retries separate and totals only paired usage across mixed coverage', () => {
  const usage = [
    { inputTokenSemantics: 'includes-cache', inputTokens: 10 },
    { outputTokens: 7, cacheReadTokens: 3 },
    {},
  ]
  const partial = describeUsageReceipt(receipt(usage, { outcome: 'tools' }))
  expect(partial.totals).toEqual({ ...unknown, input: 10, cacheRead: 3, output: 7 })
  expect(partial.coverage).toEqual({ ...zeroCoverage, input: 1, cacheRead: 1, output: 1 })

  const detail = describeUsageReceipt(
    receipt([...usage, { inputTokenSemantics: 'includes-cache', inputTokens: 2, outputTokens: 0 }], {
      outcome: 'tools',
    }),
  )
  expect(detail.outcome).toBe('tools')
  expect(detail.attempts).toEqual([
    { attempt: 1, ...unknown, input: 10, state: 'partial' },
    { attempt: 2, ...unknown, cacheRead: 3, output: 7, state: 'partial' },
    { attempt: 3, ...unknown, state: 'missing' },
    { attempt: 4, ...unknown, input: 2, output: 0, total: 2, state: 'complete' },
  ])
  expect(detail.totals).toEqual({ ...unknown, input: 12, cacheRead: 3, output: 7, total: 2 })
  expect(detail.coverage).toEqual({ ...zeroCoverage, input: 2, cacheRead: 1, output: 2, total: 1 })
})

it('marks invalid counters, inconsistent cache, and normalization overflow as invalid', () => {
  const detail = describeUsageReceipt(
    receipt([
      { outputTokens: -1, cacheReadTokens: 0 },
      { measurementValidity: 'invalid', outputTokens: 0 },
      { inputTokenSemantics: 'includes-cache', inputTokens: 5, cacheReadTokens: 4, cacheCreationTokens: 2 },
      {
        inputTokenSemantics: 'excludes-cache',
        inputTokens: Number.MAX_SAFE_INTEGER,
        cacheReadTokens: 1,
        cacheCreationTokens: 0,
      },
    ]),
  )
  expect(detail.attempts).toEqual([
    { attempt: 1, ...unknown, state: 'invalid' },
    { attempt: 2, ...unknown, state: 'invalid' },
    { attempt: 3, ...unknown, state: 'invalid' },
    { attempt: 4, ...unknown, state: 'invalid' },
  ])
  expect(detail.totals).toEqual(unknown)
  expect(detail.coverage).toEqual(zeroCoverage)
})

it('preserves valid components when a paired total overflows', () => {
  const max = Number.MAX_SAFE_INTEGER
  const detail = describeUsageReceipt(
    receipt([{ inputTokenSemantics: 'includes-cache', inputTokens: max, outputTokens: 1 }]),
  )
  expect(detail.attempts).toEqual([{ attempt: 1, ...unknown, input: max, output: 1, state: 'invalid' }])
  expect(detail.totals).toEqual({ ...unknown, input: max, output: 1 })
  expect(detail.coverage).toEqual({ ...zeroCoverage, input: 1, output: 1, total: 1 })
})

it('leaves complete attempts intact when their request totals overflow', () => {
  const max = Number.MAX_SAFE_INTEGER
  const detail = describeUsageReceipt(
    receipt([
      { inputTokenSemantics: 'includes-cache', inputTokens: max, outputTokens: 0 },
      { inputTokenSemantics: 'includes-cache', inputTokens: 1, outputTokens: 0 },
    ]),
  )
  expect(detail.attempts).toEqual([
    { attempt: 1, ...unknown, input: max, output: 0, total: max, state: 'complete' },
    { attempt: 2, ...unknown, input: 1, output: 0, total: 1, state: 'complete' },
  ])
  expect(detail.totals).toEqual({ ...unknown, output: 0 })
  expect(detail.coverage).toEqual({ ...zeroCoverage, input: 2, output: 2, total: 2 })
})

it('ignores unrelated metadata at both levels and does not mutate the receipt', () => {
  const usage = Object.freeze({
    outputTokens: 3,
    credentials: 'provider-secret',
    error: { body: 'provider-error' },
  })
  const source = Object.freeze(
    receipt(Object.freeze([usage]), {
      prompt: 'private-prompt',
      total: 999,
    }),
  )
  expect(describeUsageReceipt(source)).toEqual(describeUsageReceipt(receipt([{ outputTokens: 3 }])))
  expect(source).toEqual(
    receipt(
      [
        {
          outputTokens: 3,
          credentials: 'provider-secret',
          error: { body: 'provider-error' },
        },
      ],
      { prompt: 'private-prompt', total: 999 },
    ),
  )
})
