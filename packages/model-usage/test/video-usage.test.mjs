import { expect, it } from 'vitest'
import {
  createUsageSummary,
  describeUsageReceipt,
  goalUsageAttribution,
  meteredModel,
  usageId,
  videoUsage,
} from '@ih-neo/model-usage'

const review = { sessionId: 'session', inputId: 'review-job', start: 1, purpose: 'review' }
const receipt = (response) => ({
  version: 1,
  ...review,
  step: 1,
  outcome: 'end',
  attempts: [videoUsage(response)],
})

it('keeps inclusive input and reports cache reads and writes without traversing media', () => {
  const row = receipt({
    get output() {
      throw Error('unexpected media access')
    },
    usage: {
      input_tokens: 100,
      input_tokens_details: {
        cached_tokens: 60,
        cache_write_tokens: 20,
        cache_write_tokens_details: { ttl_30m_tokens: 5, ttl_12h_tokens: 15 },
      },
      output_tokens: 12,
      output_tokens_details: { reasoning_tokens: 8 },
      total_tokens: 112,
    },
  })
  expect(row.attempts[0]).toStrictEqual({
    inputTokens: 100,
    inputTokenSemantics: 'includes-cache',
    cacheReadTokens: 60,
    cacheCreationTokens: 20,
    outputTokens: 12,
  })
  expect(describeUsageReceipt(row).totals).toEqual({
    input: 100, cacheRead: 60, cacheMiss: 40, cacheWrite: 20, output: 12, total: 112,
  })
})

it('distinguishes measured zero, partial counters and a response with no usage', () => {
  const zero = receipt({
    usage: { input_tokens: 0, output_tokens: 0, input_tokens_details: { cached_tokens: 0 } },
  })
  expect(describeUsageReceipt(zero).totals).toEqual({
    input: 0, cacheRead: 0, cacheMiss: 0, cacheWrite: null, output: 0, total: 0,
  })
  expect(videoUsage({ status: 'incomplete', usage: { input_tokens: 7, total_tokens: 12 } })).toStrictEqual({
    inputTokens: 7,
    inputTokenSemantics: 'includes-cache',
  })
  const partial = {
    output_tokens: 0,
    input_tokens_details: { cached_tokens: 3, cache_write_tokens_details: { ttl_30m_tokens: 2 } },
  }
  expect(videoUsage({ usage: partial })).toStrictEqual({ cacheReadTokens: 3, outputTokens: 0 })

  const reads = [{ type: 'video_read_call_output', frames: [{ timestamp_seconds: 1 }] }]
  for (const response of [{ output: reads }, { usage: null }, { usage: {} }, { usage: { total_tokens: 7 } }]) {
    const missing = receipt(response)
    expect(missing.attempts).toStrictEqual([{}])
    expect(describeUsageReceipt(missing).attempts).toMatchObject([{ state: 'missing', total: null }])
  }
})

it('uses only own Responses counters and leaves missing cache coverage unknown', () => {
  const details = Object.create({ cached_tokens: 20 })
  details.cache_write_tokens = 0
  const row = receipt({
    usage: { input_tokens: 20, output_tokens: 1, input_tokens_details: details, cached_tokens: 20 },
    tool_usage: { input_tokens: 300 },
  })
  expect(row.attempts[0]).toStrictEqual({
    inputTokens: 20,
    inputTokenSemantics: 'includes-cache',
    outputTokens: 1,
    cacheCreationTokens: 0,
  })
  const summary = createUsageSummary()
  summary.add(row)
  expect(summary.snapshot()).toMatchObject({
    totalTokens: 21,
    cacheReadReports: 0,
    cacheHitRate: null,
    cacheMissTokens: null,
  })
})

const totals = { input_tokens: 8, output_tokens: 2, total_tokens: 10 }
it.each([
  ['negative cache read', { ...totals, input_tokens_details: { cached_tokens: -1 } }, totals],
  ['invalid counters only', { output_tokens: '2' }, {}],
  ['malformed usage', [], {}],
])('keeps the same invalid measurement after error redaction (%s)', (_, original, usage) => {
  const error = Object.assign(new Error('INVALID_RESPONSE'), { usage, invalidUsage: true })
  const row = receipt(error)
  expect(row.attempts[0]).toStrictEqual(videoUsage({ usage: original }))
  expect(row.attempts[0].measurementValidity).toBe('invalid')
  expect(describeUsageReceipt(row).attempts).toMatchObject([{ state: 'invalid', total: null }])
  expect(goalUsageAttribution([row], [row])).toMatchObject({ knownTokens: 0, tokens: null, partialAttempts: 1 })
})

it('reads only an own boolean invalidUsage marker without invoking accessors', () => {
  const expected = videoUsage({ usage: totals })
  const inherited = Object.assign(Object.create({ invalidUsage: true }), { usage: totals })
  expect(videoUsage(inherited)).toStrictEqual(expected)
  expect(videoUsage({ usage: totals, invalidUsage: 'true' })).toStrictEqual(expected)
  expect(videoUsage({ usage: { ...totals, invalidUsage: true } })).toStrictEqual(expected)
  expect(videoUsage({
    usage: totals,
    get invalidUsage() { throw Error('unexpected accessor') },
  })).toStrictEqual(expected)
})

it.each([
  ['malformed usage', []],
  ['malformed details', { input_tokens_details: 'unknown' }],
  ['negative input', { input_tokens: -1 }],
  ['unsafe output', { output_tokens: Number.MAX_SAFE_INTEGER + 1 }],
  ['fractional cache', { input_tokens_details: { cached_tokens: 0.5 } }],
  ['string cache', { input_tokens_details: { cached_tokens: '0' } }],
  ['cache exceeds input', { input_tokens: 0, input_tokens_details: { cached_tokens: 1 } }],
  ['cache overlap', { input_tokens: 7, input_tokens_details: { cached_tokens: 5, cache_write_tokens: 3 } }],
  [
    'inconsistent writes',
    {
      input_tokens_details: {
        cache_write_tokens: 8,
        cache_write_tokens_details: { ttl_30m_tokens: 3, ttl_12h_tokens: 4 },
      },
    },
  ],
  ['reasoning exceeds output', { output_tokens: 2, output_tokens_details: { reasoning_tokens: 3 } }],
  ['inconsistent total', { input_tokens: 7, output_tokens: 2, total_tokens: 10 }],
  ['impossible partial total', { output_tokens: 3, total_tokens: 2 }],
])('excludes contradictory measurements from the review totals (%s)', (_, usage) => {
  const row = receipt({ usage })
  expect(row.attempts[0].measurementValidity).toBe('invalid')
  expect(describeUsageReceipt(row).attempts).toMatchObject([{ state: 'invalid', total: null }])
  expect(goalUsageAttribution([row], [row])).toMatchObject({ knownTokens: 0, tokens: null, partialAttempts: 1 })
})

it('meters a tool-only response with repeated reads and the follow-up as two distinct review steps', async () => {
  const route = { protocol: 'openai-responses', model: 'video-model', profile: 'test' }
  const reads = [
    { type: 'video_read_call', call_id: 'a', start_seconds: 0, end_seconds: 2 },
    { type: 'video_read_call', call_id: 'b', start_seconds: 0, end_seconds: 2 },
  ]
  const responses = [
    { output: reads, usage: { input_tokens: 40, output_tokens: 7, input_tokens_details: { cached_tokens: 0 } } },
    {
      output: [{ type: 'message' }],
      usage: { input_tokens: 120, output_tokens: 3, input_tokens_details: { cached_tokens: 30 } },
    },
  ]
  const rows = []
  const model = meteredModel(
    {
      async generate({ step, onUsage }) {
        onUsage({ attempt: 1, usage: videoUsage(responses[step - 1]) })
        if (step === 2) return { type: 'end' }
        const calls = reads.map(({ call_id }) => ({ id: call_id, name: 'video_read', argumentsJson: '{}' }))
        return { type: 'tools', calls }
      },
    },
    {
      ...route,
      record: (row) => rows.push(row),
      recordError(error) {
        throw error
      },
    },
  )
  const summary = createUsageSummary()
  const expected = [{ ...review, step: 1 }, { ...review, step: 2 }]
  for (const coordinate of expected) {
    await model.generate({ ...coordinate, messages: [], signal: new AbortController().signal }, () => {})
    const row = rows[coordinate.step - 1]
    expect(row).toMatchObject({ version: 1, ...route, ...coordinate })
    summary.add(row)
    expect(summary.snapshot().totalTokens).toBe(coordinate.step === 1 ? 47 : 170)
  }
  expect(rows.map((row) => row.outcome)).toEqual(['tools', 'end'])
  expect(usageId(rows[0])).not.toBe(usageId(rows[1]))
  expect(summary.snapshot()).toMatchObject({
    steps: 2,
    attempts: 2,
    knownInputTokens: 160,
    outputTokens: 10,
    cacheReadReports: 2,
    cacheReadTokens: 30,
    cacheMissTokens: 130,
    cacheHitRate: 30 / 160,
  })
  expect(goalUsageAttribution(expected, rows)).toMatchObject({ complete: true, tokens: 170, expectedSteps: 2 })
})
