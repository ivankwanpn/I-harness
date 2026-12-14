import { describe, expect, it } from 'vitest'
import { GoalUsageAttributionError, goalUsageAttribution } from '../src/goal-usage.ts'

const turn = { sessionId: 'session-a', inputId: 'input-a', start: 10, step: 11, purpose: 'turn' }
const review = { ...turn, step: 13, purpose: 'review' }
const usage = (inputTokens, outputTokens) => ({
  inputTokens,
  outputTokens,
  inputTokenSemantics: 'includes-cache',
})
const receipt = (coordinate, attempts = [usage(4, 2)], outcome = 'end') => ({
  version: 1,
  ...coordinate,
  outcome,
  attempts,
})

describe('goalUsageAttribution', () => {
  it('matches every coordinate field and skips conflicting receipts outside the expected set', () => {
    const unrelated = [
      { ...turn, sessionId: 'session-b' },
      { ...turn, inputId: 'previous-input' },
      { ...turn, start: 9 },
      { ...turn, step: 10 },
      { ...turn, step: 12 },
      { ...turn, purpose: 'aside' },
      { ...turn, purpose: 'summary' },
    ]
    expect(
      goalUsageAttribution(
        [turn, review],
        [
          ...unrelated.map((coordinate) => receipt(coordinate, [usage(100, 1)])),
          receipt(unrelated[0], [usage(250, 1)]),
          { ...receipt(unrelated[1]), version: 2 },
          receipt(turn),
          receipt(review, [usage(1, 1)]),
        ],
      ),
    ).toMatchObject({
      tokens: 8,
      knownTokens: 8,
      attempts: 2,
      expectedSteps: 2,
      complete: true,
      missing: 0,
      duplicates: 0,
      partialAttempts: 0,
    })
  })

  it('counts retries and usage reported for failed and stopped requests', () => {
    const summary = { ...review, purpose: 'summary' }
    const result = goalUsageAttribution(
      [turn, review, summary],
      [
        receipt(turn, [usage(2, 1), usage(2, 1)], 'tools'),
        receipt(review, [usage(5, 1)], 'failed'),
        receipt(summary, [usage(7, 2)], 'stopped'),
      ],
    )
    expect(result).toMatchObject({ tokens: 21, knownTokens: 21, attempts: 4, complete: true })
  })

  it('includes cached input once for both provider conventions', () => {
    const result = goalUsageAttribution(
      [turn, review],
      [
        receipt(turn, [{ ...usage(15, 2), cacheReadTokens: 8, cacheCreationTokens: 3 }]),
        receipt(review, [
          {
            ...usage(4, 2),
            inputTokenSemantics: 'excludes-cache',
            cacheReadTokens: 8,
            cacheCreationTokens: 3,
          },
        ]),
      ],
    )
    expect(result).toMatchObject({ tokens: 34, knownTokens: 34, complete: true })
  })

  it('reports gaps and sums independently known counters without assuming zeros', () => {
    const result = goalUsageAttribution(
      [turn, review],
      [
        receipt(
          turn,
          [
            usage(1, 1),
            { ...usage(5, undefined) },
            { outputTokens: 3 },
            { ...usage(1, 2), inputTokenSemantics: 'excludes-cache', cacheCreationTokens: 0 },
            { ...usage(1, 2), inputTokenSemantics: 'excludes-cache', cacheReadTokens: 0 },
            { inputTokens: 7 },
            { ...usage(10, 99), measurementValidity: 'invalid' },
            {},
          ],
          'stopped',
        ),
      ],
    )
    expect(result).toMatchObject({
      tokens: null,
      knownTokens: 14,
      complete: false,
      attempts: 8,
      missing: 1,
      partialAttempts: 7,
    })
  })

  it('leaves contradictory input unknown and rejects attempts with malformed counters', () => {
    const result = goalUsageAttribution(
      [turn],
      [receipt(turn, [{ ...usage(5, 2), cacheReadTokens: 4, cacheCreationTokens: 2 }, usage(9, -1)])],
    )
    expect(result).toMatchObject({ tokens: null, knownTokens: 2, complete: false, partialAttempts: 2 })
  })

  it('distinguishes an explicit empty set, reported zeros, and wholly missing usage', () => {
    const measuredZero = {
      ...usage(0, 0),
      inputTokenSemantics: 'excludes-cache',
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    }
    expect(goalUsageAttribution([], [receipt(turn)])).toMatchObject({
      tokens: 0,
      knownTokens: 0,
      complete: true,
      expectedSteps: 0,
      attempts: 0,
      missing: 0,
      partialAttempts: 0,
    })
    expect(goalUsageAttribution([turn], [receipt(turn, [measuredZero])])).toMatchObject({
      tokens: 0,
      knownTokens: 0,
      complete: true,
      attempts: 1,
    })
    expect(goalUsageAttribution([turn], [receipt(turn, [{}], 'failed')])).toMatchObject({
      tokens: null,
      knownTokens: 0,
      complete: false,
      attempts: 1,
      missing: 0,
      partialAttempts: 1,
    })
    expect(goalUsageAttribution([turn], [])).toMatchObject({
      tokens: null,
      knownTokens: 0,
      complete: false,
      attempts: 0,
      missing: 1,
      partialAttempts: 0,
    })
  })

  it('deduplicates expected coordinates and structurally identical receipts', () => {
    const reordered = {
      attempts: [{ outputTokens: 2, inputTokenSemantics: 'includes-cache', inputTokens: 4 }],
      outcome: 'end',
      ...turn,
      version: 1,
    }
    const single = goalUsageAttribution([turn], [receipt(turn)])
    const repeated = goalUsageAttribution([turn, { ...turn }], [receipt(turn), reordered, receipt(turn)])
    expect(repeated).toEqual({ ...single, duplicates: 2 })
    expect(repeated).toMatchObject({ tokens: 6, attempts: 1, expectedSteps: 1 })
  })

  it.each([
    ['counters', receipt(turn, [usage(5, 1)])],
    ['outcome', receipt(turn, [usage(4, 2)], 'stopped')],
    ['metadata', { ...receipt(turn), profile: null }],
    ['attempts', receipt(turn, [usage(4, 2), {}])],
  ])('throws a typed conflict for mismatched %s at the same coordinate', (_, conflicting) => {
    expect(() => goalUsageAttribution([turn], [receipt(turn), conflicting])).toThrow(
      GoalUsageAttributionError,
    )
    expect(() => goalUsageAttribution([turn], [receipt(turn), conflicting])).toThrow(
      expect.objectContaining({ code: 'GOAL_USAGE_CONFLICTING_RECEIPT', coordinate: turn }),
    )
  })

  it('binds observation IDs to the expected set and normalized receipts', () => {
    const reviewReceipt = receipt(review, [usage(1, 1), usage(3, 1)])
    const original = goalUsageAttribution([turn, review], [receipt(turn), reviewReceipt]).observationId
    expect(original).toMatch(/^goal-usage:v1:[0-9a-f]{64}$/)
    expect(goalUsageAttribution([review, turn], [reviewReceipt, receipt(turn)]).observationId).toBe(original)
    expect(goalUsageAttribution([turn, review], [receipt(turn)]).observationId).not.toBe(original)
    expect(goalUsageAttribution([turn], [receipt(turn)]).observationId).not.toBe(
      goalUsageAttribution([turn, review], [receipt(turn)]).observationId,
    )
    expect(
      goalUsageAttribution(
        [turn, review],
        [receipt(turn), receipt(review, [...reviewReceipt.attempts].reverse())],
      ).observationId,
    ).not.toBe(original)
  })

  it('rejects invalid expected coordinates and runs the shared reader for matching receipts', () => {
    expect(() => goalUsageAttribution([{ ...turn, step: 9 }], [])).toThrow(
      expect.objectContaining({ code: 'GOAL_USAGE_INVALID_COORDINATE' }),
    )
    expect(() => goalUsageAttribution([turn], [{ ...receipt(turn), attempts: [] }])).toThrow(
      expect.objectContaining({ code: 'MODEL_USAGE_INVALID' }),
    )
  })

  it('accepts the largest safe integer exactly', () => {
    expect(goalUsageAttribution([turn], [receipt(turn, [usage(Number.MAX_SAFE_INTEGER, 0)])])).toMatchObject({
      tokens: Number.MAX_SAFE_INTEGER,
      complete: true,
    })
  })

  it.each([
    ['an attempt total', [receipt(turn, [usage(Number.MAX_SAFE_INTEGER, 1)])]],
    [
      'a partial batch subtotal',
      [receipt(turn, [usage(Number.MAX_SAFE_INTEGER, 0)]), receipt(review, [{ outputTokens: 1 }])],
    ],
    [
      'cache normalization',
      [
        receipt(turn, [
          {
            ...usage(Number.MAX_SAFE_INTEGER, 0),
            inputTokenSemantics: 'excludes-cache',
            cacheCreationTokens: 0,
            cacheReadTokens: 1,
          },
        ]),
      ],
    ],
    [
      'a known cache subtotal',
      [
        receipt(turn, [
          {
            ...usage(Number.MAX_SAFE_INTEGER, 0),
            inputTokenSemantics: 'excludes-cache',
            cacheCreationTokens: 1,
          },
        ]),
      ],
    ],
  ])('throws explicitly when %s exceeds the safe integer limit', (_, receipts) => {
    expect(() => goalUsageAttribution([turn, review], receipts)).toThrow(
      expect.objectContaining({ code: 'GOAL_USAGE_OVERFLOW' }),
    )
  })
})
