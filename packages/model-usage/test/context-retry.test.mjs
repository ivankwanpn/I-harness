import { expect, it, vi } from 'vitest'
import {
  createUsageSummary,
  describeUsageReceipt,
  goalUsageAttribution,
  meteredModel,
  readUsageReceipt,
  usageId,
} from '@ih-neo/model-usage'

const request = {
  sessionId: 'work',
  inputId: 'question',
  start: 2,
  step: 4,
  messages: [],
  signal: new AbortController().signal,
}
const coordinate = { sessionId: 'work', inputId: 'question', start: 2, step: 4, purpose: 'turn' }
const recovery = { ...coordinate, contextRetry: 1 }
const usage = (inputTokens, outputTokens, cacheReadTokens) => ({
  inputTokenSemantics: 'includes-cache',
  inputTokens,
  outputTokens,
  cacheReadTokens,
})
const receipt = (coordinate, outcome, ...attempts) => ({ version: 1, ...coordinate, outcome, attempts })
const emit = () => {}

it.each(['generate', 'prepare'])(
  'records independent initial and recovery requests through %s',
  async (mode) => {
    const overflow = Object.assign(Error('Input rejected before output'), {
      code: 'MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT',
    })
    const received = []
    const saved = []
    const recordError = vi.fn()
    const generate = vi.fn(async (selected) => {
      received.push(selected)
      if (selected.contextRetry === undefined) throw overflow
      selected.onUsage({ attempt: 1 })
      selected.onUsage({ attempt: 2, usage: usage(40, 3, 10) })
      return { type: 'end' }
    })
    const model = meteredModel(
      {
        generate,
        async prepare(selected) {
          return { measurement: { coverage: 'unknown' }, generate: () => generate(selected) }
        },
      },
      { record: (row) => saved.push(row), recordError },
    )

    const issue = async (selected) => {
      if (mode === 'generate') return model.generate(selected, emit)
      const prior = saved.length
      const prepared = await model.prepare(selected)
      expect(saved).toHaveLength(prior)
      return prepared.generate(emit)
    }
    await expect(issue(request)).rejects.toBe(overflow)
    await expect(issue({ ...request, contextRetry: 1 })).resolves.toEqual({ type: 'end' })
    expect(received[0]).not.toHaveProperty('contextRetry')
    expect(received[1]).toHaveProperty('contextRetry', 1)
    expect(generate).toHaveBeenCalledTimes(2)
    expect(recordError).not.toHaveBeenCalled()

    const rows = saved.map((row) => readUsageReceipt(JSON.parse(JSON.stringify(row))))
    expect(rows).toStrictEqual([
      receipt(coordinate, 'failed', {}),
      receipt(recovery, 'end', {}, usage(40, 3, 10)),
    ])
    expect(rows.map(usageId)).toEqual(['["question",2,4,"turn"]', '["question",2,4,"turn",1]'])
    const [rejected, retried] = rows.map(describeUsageReceipt)
    expect(rejected).not.toHaveProperty('contextRetry')
    expect(rejected).toMatchObject({
      totals: { input: null, output: null, total: null },
      coverage: { input: 0, output: 0, total: 0 },
      attempts: [{ attempt: 1, state: 'missing' }],
    })
    expect(retried).toMatchObject({
      contextRetry: 1,
      attempts: [
        { attempt: 1, state: 'missing' },
        { attempt: 2, state: 'complete', total: 43 },
      ],
    })
    const summary = createUsageSummary()
    for (const row of rows) summary.add(row)
    expect(summary.snapshot()).toMatchObject({
      steps: 2,
      attempts: 3,
      reportedAttempts: 1,
      totalTokens: 43,
      totalReports: 1,
    })
    expect(goalUsageAttribution([coordinate, recovery], rows)).toMatchObject({
      tokens: null,
      knownTokens: 43,
      expectedSteps: 2,
      missing: 0,
      partialAttempts: 2,
      attempts: 3,
    })
  },
)

it('adds both reported totals and deduplicates goal receipts only within the same request identity', () => {
  const original = receipt(coordinate, 'failed', usage(90, 0, 20))
  const retried = receipt(recovery, 'end', usage(40, 3, 10))
  const summary = createUsageSummary()
  summary.add(original)
  summary.add(retried)
  const totals = {
    steps: 2,
    attempts: 2,
    knownInputTokens: 130,
    outputTokens: 3,
    cacheReadTokens: 30,
    totalTokens: 133,
    totalReports: 2,
  }
  expect(summary.snapshot()).toMatchObject({ ...totals, models: [totals] })

  const attribution = goalUsageAttribution([coordinate, recovery], [original, retried])
  expect(attribution).toMatchObject({
    tokens: 133,
    knownTokens: 133,
    expectedSteps: 2,
    missing: 0,
    attempts: 2,
    complete: true,
  })
  expect(goalUsageAttribution([recovery, coordinate], [retried, original, retried])).toStrictEqual({
    ...attribution,
    duplicates: 1,
  })
  expect(goalUsageAttribution([coordinate, recovery], [retried])).toMatchObject({
    tokens: null,
    knownTokens: 43,
    missing: 1,
  })
  expect(goalUsageAttribution([coordinate], [retried])).toMatchObject({ tokens: null, missing: 1 })
  expect(goalUsageAttribution([recovery], [original])).toMatchObject({ tokens: null, missing: 1 })
  const legacyId = 'goal-usage:v1:a946f6699cae062222c7b0dc1ba6acd833a34604ddab30e841f1f1badc2302bd'
  expect(goalUsageAttribution([coordinate], [original]).observationId).toBe(legacyId)
  expect(attribution.observationId).not.toBe(legacyId)
  expect(() => goalUsageAttribution([recovery], [retried, { ...retried, outcome: 'failed' }])).toThrow(
    expect.objectContaining({ code: 'GOAL_USAGE_CONFLICTING_RECEIPT', coordinate: recovery }),
  )
})

it.each([
  [0],
  [2],
  [-1],
  [1.5],
  [NaN],
  ['1'],
  [true],
  [null],
  [1, 'aside'],
  [1, 'review'],
  [1, 'summary'],
  [1, 'unknown'],
  [1, null],
])('rejects an invalid recovery marker (%s, %s) at public boundaries', async (contextRetry, purpose) => {
  const invalidCoordinate = { ...coordinate, contextRetry, purpose: purpose === undefined ? 'turn' : purpose }
  const invalidReceipt = receipt(invalidCoordinate, 'failed', {})
  const invalidRequest = { ...request, contextRetry, ...(purpose !== undefined && { purpose }) }
  const invalidUsage = expect.objectContaining({ code: 'MODEL_USAGE_INVALID' })
  const invalidGoal = expect.objectContaining({ code: 'GOAL_USAGE_INVALID_COORDINATE' })
  const target = { generate: vi.fn(), prepare: vi.fn() }
  const options = { record: vi.fn(), recordError: vi.fn() }
  const model = meteredModel(target, options)

  await expect(model.generate(invalidRequest, emit)).rejects.toThrow(invalidUsage)
  await expect(model.prepare(invalidRequest)).rejects.toThrow(invalidUsage)
  expect(target.generate).not.toHaveBeenCalled()
  expect(target.prepare).not.toHaveBeenCalled()
  expect(options.record).not.toHaveBeenCalled()
  expect(options.recordError).not.toHaveBeenCalled()
  expect(() => usageId(invalidCoordinate)).toThrow(invalidUsage)
  expect(() => readUsageReceipt(invalidReceipt)).toThrow(invalidUsage)
  expect(() => describeUsageReceipt(invalidReceipt)).toThrow(invalidUsage)
  expect(() => createUsageSummary().add(invalidReceipt)).toThrow(invalidUsage)
  expect(() => goalUsageAttribution([invalidCoordinate], [])).toThrow(invalidGoal)
  expect(() => goalUsageAttribution([coordinate], [invalidReceipt])).toThrow(invalidUsage)
})
