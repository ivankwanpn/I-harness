import { expect, it } from 'vitest'
import {
  compareInputBaselines,
  createInputComparisonTracker,
  describeCacheEvidence,
  describeUsageReceipt,
  isInputCoordinateOutOfOrder,
  prepareInputBaseline,
  readInputBaseline,
  readInputComparison,
  readUsageReceipt,
  sameInputCoordinate,
  usageId,
} from '@ih-neo/model-usage'

const original = { inputId: 'question', start: 2, step: 4 }
const retry = { ...original, contextRetry: 1 }
const next = { ...original, step: 5 }
const route = { model: 'fixture', fingerprint: 'same-route' }
const request = (coordinate, ...contents) => ({
  ...coordinate,
  sessionId: 'work',
  signal: new AbortController().signal,
  messages: contents.map((content) => ({ role: 'user', content })),
})
const originalRequest = request(original, 'shared', 'long tail')
const retryRequest = request(retry, 'shared')
const nextRequest = request(next, 'shared', 'later')
const key = new Uint8Array(32).fill(7)
const capture = (selected) => prepareInputBaseline(route, selected).materialize(key, 'workspace')
const persisted = (value) => JSON.parse(JSON.stringify(value))
const receipt = (coordinate, inputComparison) => ({
  version: 1,
  sessionId: 'work',
  ...coordinate,
  purpose: 'turn',
  outcome: 'end',
  attempts: [{}],
  inputComparison,
})

it('advances the memory tracker through two dispatches at one step and uses the retry for the next link', () => {
  const tracker = createInputComparisonTracker()
  const observe = (selected) => tracker.observe('work', route, selected)
  expect(observe(originalRequest)).toStrictEqual({ version: 1, messages: 2, tools: 0 })
  expect(observe(retryRequest)).toMatchObject({ previous: original, previousMessages: 2, commonMessages: 1 })
  const counts = { version: 1, messages: 2, tools: 0 }
  expect(observe(originalRequest)).toStrictEqual(counts)
  expect(observe(retryRequest)).toStrictEqual({ ...counts, messages: 1 })
  expect(observe(nextRequest)).toMatchObject({ previous: retry, previousMessages: 1, commonMessages: 1 })
})

it('reopens keyed witnesses and usage receipts with the exact retry coordinate', () => {
  const before = capture(originalRequest)
  const recovered = capture(retryRequest)
  const reopenedOriginal = readInputBaseline(persisted(before), original)
  const reopenedRetry = readInputBaseline(persisted(recovered), retry)
  expect(reopenedOriginal).toStrictEqual(before)
  expect(reopenedRetry).toStrictEqual(recovered)
  expect(compareInputBaselines(reopenedOriginal, reopenedRetry, 'turn')).toMatchObject({
    comparison: { checkpoint: { state: 'continued' }, previous: original, commonMessages: 1 },
    advance: true,
  })

  const later = compareInputBaselines(reopenedRetry, capture(nextRequest), 'turn')
  expect(later.advance).toBe(true)
  const stored = readUsageReceipt(
    persisted(
      receipt(next, {
        ...later.comparison,
        checkpoint: { state: 'restored', elapsedMs: 20 },
      }),
    ),
  )
  const { previous } = stored.inputComparison
  expect(previous).toStrictEqual(retry)
  expect(usageId({ ...previous, purpose: 'turn' })).toBe(usageId(receipt(retry)))
  expect(usageId({ ...previous, purpose: 'turn' })).not.toBe(usageId(receipt(original)))
  expect(describeCacheEvidence(describeUsageReceipt(stored), stored.inputComparison).local).toStrictEqual({
    prefix: 'append',
    changed: [],
    route: 'same',
    stableEqualParts: 1,
    previousMessages: 1,
    previous: retry,
    checkpoint: { state: 'restored', elapsedMs: 20 },
  })
})

it('keeps the keyed digest format and rejects a witness or receipt for the wrong attempt', () => {
  const before = capture(originalRequest)
  const sameInputRetry = capture({ ...originalRequest, contextRetry: 1 })
  expect(sameInputRetry).toStrictEqual({ ...before, coordinate: retry })
  expect(sameInputCoordinate(original, retry)).toBe(false)
  expect(sameInputCoordinate(retry, persisted(retry))).toBe(true)
  expect(readInputBaseline(persisted(before), retry)).toBeUndefined()
  expect(readInputBaseline(persisted(sameInputRetry), original)).toBeUndefined()
  const current = capture(nextRequest)
  const unverified = readInputBaseline(persisted(before), retry) ?? null
  expect(compareInputBaselines(unverified, current, 'turn')).toStrictEqual({
    comparison: { version: 1, messages: 2, tools: 0, checkpoint: { state: 'unavailable' } },
    advance: false,
  })
  expect(compareInputBaselines(undefined, current, 'turn').comparison.checkpoint.state).toBe('first')

  expect(isInputCoordinateOutOfOrder(original, retry, 'turn')).toBe(false)
  for (const [old, now] of [
    [retry, original],
    [retry, retry],
    [{ ...original, inputId: 'another-input' }, retry],
    [{ ...original, start: 3 }, retry],
  ]) {
    expect(isInputCoordinateOutOfOrder(old, now, 'turn')).toBe(true)
    expect(compareInputBaselines(capture(request(old)), capture(request(now)), 'turn')).toMatchObject({
      comparison: { checkpoint: { state: 'out-of-order' } },
      advance: false,
    })
  }

  const comparison = compareInputBaselines(before, sameInputRetry, 'turn').comparison
  const validRetry = readUsageReceipt(receipt(retry, comparison))
  expect(
    describeCacheEvidence(describeUsageReceipt(validRetry), validRetry.inputComparison).local,
  ).toMatchObject({
    prefix: 'same',
    previous: original,
  })
  const unavailable = { version: 1, messages: 2, tools: 0, checkpoint: { state: 'unavailable' } }
  for (const [coordinate, previous] of [
    [original, retry],
    [retry, retry],
    [{ ...next, purpose: 'aside' }, retry],
  ]) {
    const wrong = { ...comparison, previous }
    const source = { ...receipt(coordinate, wrong), purpose: coordinate.purpose ?? 'turn' }
    expect(readUsageReceipt(source).inputComparison).toStrictEqual(unavailable)
    expect(describeCacheEvidence(describeUsageReceipt(source), wrong).local).toStrictEqual({
      prefix: 'unknown',
      changed: [],
      route: 'unknown',
      checkpoint: { state: 'unavailable' },
    })
  }
})

it('rejects malformed markers on dispatch, keyed witnesses and previous metadata', () => {
  const tracker = createInputComparisonTracker()
  const baseline = capture(originalRequest)
  const comparison = compareInputBaselines(baseline, capture(nextRequest), 'turn').comparison
  for (const contextRetry of [null, 0, 2, '1', true]) {
    const invalid = { ...original, contextRetry }
    expect(prepareInputBaseline(route, request(invalid))).toBeUndefined()
    expect(tracker.observe('work', route, request(invalid))).toBeUndefined()
    expect(readInputBaseline({ ...baseline, coordinate: invalid })).toBeUndefined()
    expect(readInputComparison({ ...comparison, previous: invalid })).toBeUndefined()
  }
  const aside = request({ ...retry, purpose: 'aside' })
  expect(prepareInputBaseline(route, aside)).toBeUndefined()
  expect(tracker.observe('work', route, aside)).toBeUndefined()
})
