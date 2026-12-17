import assert from 'node:assert/strict'
import { test } from 'vitest'
import { decideInputGap, normalizeInputGap } from '../src/index.ts'

test('normalizes omitted fields to DSH defaults and keeps partial overrides', () => {
  assert.deepEqual(normalizeInputGap(), { quietForMs: 500, maxWaitMs: 2000, events: 'keyboard' })
  assert.equal(normalizeInputGap('off'), 'off')
  assert.deepEqual(normalizeInputGap({ quietForMs: 120 }), { quietForMs: 120, maxWaitMs: 2000, events: 'keyboard' })
  assert.deepEqual(normalizeInputGap({ events: 'all' }), { quietForMs: 500, maxWaitMs: 2000, events: 'all' })
  assert.throws(() => normalizeInputGap({ quietForMs: 0 }), TypeError)
  assert.throws(() => normalizeInputGap({ maxWaitMs: 1.5 }), TypeError)
  assert.throws(() => normalizeInputGap({ events: 'pointer' }), TypeError)
  assert.throws(() => normalizeInputGap('sometimes'), TypeError)
})

const policy = normalizeInputGap({ quietForMs: 500, maxWaitMs: 2000, events: 'keyboard' })

test('proceeds when disabled, without activity, or after the quiet interval', () => {
  assert.deepEqual(
    decideInputGap({ policy: 'off', startedAt: 0, now: 10, activity: { keyboardAt: 9 } }),
    { decision: 'proceed' },
  )
  assert.deepEqual(
    decideInputGap({ policy, startedAt: 0, now: 10, activity: {} }),
    { decision: 'proceed' },
  )
  assert.deepEqual(
    decideInputGap({ policy, startedAt: 0, now: 1500, activity: { keyboardAt: 900 } }),
    { decision: 'proceed' },
  )
})

test('waits until the quiet interval ends while keyboard input is recent', () => {
  assert.deepEqual(
    decideInputGap({ policy, startedAt: 1000, now: 1100, activity: { keyboardAt: 1050 } }),
    { decision: 'wait', until: 1550 },
  )
  assert.deepEqual(
    decideInputGap({ policy, startedAt: 1000, now: 1550, activity: { keyboardAt: 1050 } }),
    { decision: 'proceed' },
  )
})

test('the keyboard policy ignores pointer-only activity, and the all policy does not', () => {
  assert.deepEqual(
    decideInputGap({ policy, startedAt: 0, now: 100, activity: { pointerAt: 99 } }),
    { decision: 'proceed' },
  )
  const all = normalizeInputGap({ events: 'all' })
  assert.deepEqual(
    decideInputGap({ policy: all, startedAt: 0, now: 100, activity: { pointerAt: 99 } }),
    { decision: 'wait', until: 599 },
  )
  assert.deepEqual(
    decideInputGap({ policy: all, startedAt: 0, now: 100, activity: { keyboardAt: 50, pointerAt: 99 } }),
    { decision: 'wait', until: 599 },
  )
})

test('waits at most until the deadline and refuses USER_ACTIVE when input is still recent', () => {
  const tight = normalizeInputGap({ quietForMs: 500, maxWaitMs: 100 })
  // quietUntil is 590, deadline is 100: the wait is capped at the deadline.
  assert.deepEqual(
    decideInputGap({ policy: tight, startedAt: 0, now: 50, activity: { keyboardAt: 90 } }),
    { decision: 'wait', until: 100 },
  )
  assert.deepEqual(
    decideInputGap({ policy: tight, startedAt: 0, now: 100, activity: { keyboardAt: 90 } }),
    { decision: 'refuse', code: 'USER_ACTIVE' },
  )
  assert.deepEqual(
    decideInputGap({ policy: tight, startedAt: 0, now: 120, activity: { keyboardAt: 90 } }),
    { decision: 'refuse', code: 'USER_ACTIVE' },
  )
})

test('an unreadable activity sample waits, then refuses INPUT_GAP_TIMEOUT at the deadline', () => {
  assert.deepEqual(
    decideInputGap({ policy, startedAt: 0, now: 10, activity: null }),
    { decision: 'wait', until: 2000 },
  )
  assert.deepEqual(
    decideInputGap({ policy, startedAt: 0, now: 2000, activity: null }),
    { decision: 'refuse', code: 'INPUT_GAP_TIMEOUT' },
  )
})

test('rejects non-finite timestamps', () => {
  assert.throws(() => decideInputGap({ policy, startedAt: Number.NaN, now: 0, activity: {} }), TypeError)
  assert.throws(() => decideInputGap({ policy, startedAt: 0, now: Infinity, activity: {} }), TypeError)
})
