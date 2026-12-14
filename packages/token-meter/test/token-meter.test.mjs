import assert from 'node:assert/strict'
const { test } =
  process.env.VITEST === 'true' && process.env.VITEST_WORKER_ID !== undefined
    ? await import('vitest')
    : await import('node:test')
import { compareEstimate, projectNextInput, sanitizeInputBreakdown } from '@ih-neo/token-meter'

const names = [
  'system',
  'toolSchemas',
  'visibleText',
  'toolArguments',
  'toolResults',
  'replayedReasoning',
  'opaqueContinuation',
  'images',
  'otherInput',
  'framing',
]
const max = Number.MAX_SAFE_INTEGER

function native(counts = {}, coverage = 'complete') {
  return {
    coverage,
    components: Object.fromEntries(
      names.map((name) => [name, { heuristicTokens: Object.hasOwn(counts, name) ? counts[name] : 0 }]),
    ),
  }
}

test('keeps all ten components and explicit zeroes without retaining native text or metadata', () => {
  const counts = { system: 4, toolSchemas: 5, visibleText: 9, toolArguments: 1, toolResults: 3, framing: 2 }
  const raw = native(counts)
  raw.components.visibleText.text = '你好，世界 🌿 日本語 한글'
  raw.components.toolResults.provider = { payload: '供應商私有內容' }
  raw.components['其他'] = { heuristicTokens: 500 }
  raw.components.opaqueContinuation.ciphertext = 'private replay'
  raw.request = { secret: 'private request' }
  const result = sanitizeInputBreakdown(raw)
  raw.components.visibleText.heuristicTokens = 100
  assert.deepEqual(result, {
    coverage: 'complete',
    components: Object.fromEntries(names.map((name) => [name, counts[name] ?? 0])),
    knownSubtotal: 24,
    missing: [],
    total: 24,
  })
  assert.equal(sanitizeInputBreakdown(native()).total, 0)
})

test('keeps a partial subtotal even when coverage or component evidence is missing', () => {
  const counts = { visibleText: 3, toolArguments: -1, toolResults: '7', framing: 1.5, images: undefined }
  const raw = native(counts)
  delete raw.components.system
  raw.components.otherInput.heuristicTokens = max + 1
  raw.components.replayedReasoning.heuristicTokens = Infinity
  raw.components.toolSchemas.heuristicTokens = NaN
  raw.components.opaqueContinuation.heuristicTokens = -0
  assert.deepEqual(sanitizeInputBreakdown(raw), {
    coverage: 'complete',
    components: { visibleText: 3, opaqueContinuation: 0 },
    knownSubtotal: 3,
    missing: [
      'system',
      'toolSchemas',
      'toolArguments',
      'toolResults',
      'replayedReasoning',
      'images',
      'otherInput',
      'framing',
    ],
  })
  for (const coverage of ['incomplete', 'neutral-only', 'unknown', '保密']) {
    const result = sanitizeInputBreakdown(native({ system: 1 }, coverage))
    assert.equal(result.coverage, coverage === '保密' ? 'unknown' : coverage)
    assert.equal(result.knownSubtotal, 1)
    assert.deepEqual(result.missing, [])
    assert.equal(Object.hasOwn(result, 'total'), false)
  }
  assert.deepEqual(sanitizeInputBreakdown(null), {
    coverage: 'unknown',
    components: {},
    missing: names,
    knownSubtotal: 0,
  })
})

test('ignores inherited fields and accessors and handles unreadable fields', () => {
  const raw = native()
  let read = false
  Object.defineProperty(raw.components.system, 'heuristicTokens', {
    get() {
      read = true
      return 3
    },
  })
  raw.components.images = Object.create({ heuristicTokens: 0 })
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  raw.components.framing = proxy
  Object.defineProperty(raw.components.otherInput, 'unrelated', {
    get() {
      read = true
      return '原文'
    },
  })
  assert.deepEqual(sanitizeInputBreakdown(raw).missing, ['system', 'images', 'framing'])
  assert.equal(sanitizeInputBreakdown(Object.create(raw)).coverage, 'unknown')
  assert.equal(read, false)
})

test('retains safe individual counts when the subtotal overflows', () => {
  assert.equal(sanitizeInputBreakdown(native({ system: max })).total, max)
  const result = sanitizeInputBreakdown(native({ system: max, visibleText: 1, framing: 4 }))
  assert.equal(result.components.system, max)
  assert.equal(result.components.framing, 4)
  assert.deepEqual(result.missing, [])
  assert.equal(Object.hasOwn(result, 'knownSubtotal'), false)
  assert.equal(Object.hasOwn(result, 'total'), false)
})

test('compares signed errors without replacing original counts or dividing by zero', () => {
  assert.deepEqual(compareEstimate(30, 40), {
    estimated: 30,
    reported: 40,
    errorTokens: -10,
    relativeError: -0.25,
  })
  assert.deepEqual(compareEstimate(12, 8), { estimated: 12, reported: 8, errorTokens: 4, relativeError: 0.5 })
  assert.deepEqual(compareEstimate(0, 8), { estimated: 0, reported: 8, errorTokens: -8, relativeError: -1 })
  assert.deepEqual(compareEstimate(10, 0), { estimated: 10, reported: 0, errorTokens: 10 })
  assert.deepEqual(compareEstimate(0, 0), { estimated: 0, reported: 0, errorTokens: 0 })
  assert.deepEqual(compareEstimate(undefined, 0), { reported: 0 })
  assert.deepEqual(compareEstimate(0, null), { estimated: 0 })
  assert.deepEqual(compareEstimate(-1, max + 1), {})
  assert.deepEqual(compareEstimate('2', NaN), {})
})

function example() {
  const request = {
    routeKey: '有效路由一',
    estimatorVersion: 'native-v1',
    sessionBirth: 'birth-1',
    sequence: 8,
    attemptId: 'attempt-a',
    breakdown: sanitizeInputBreakdown(native({ visibleText: 10 })),
    hasImages: false,
    hasOpaqueContinuation: false,
  }
  const current = {
    ...request,
    sequence: 9,
    attemptId: 'attempt-b',
    breakdown: sanitizeInputBreakdown(native({ visibleText: 17, toolResults: 3 })),
  }
  const anchor = { request, report: { attemptId: 'attempt-a', outcome: 'tools', inputTokens: 13 } }
  const continuity = { anchorAttemptId: 'attempt-a', currentAttemptId: 'attempt-b', prefix: 'append-only' }
  return { current, anchor, continuity }
}

test('uses the preceding attempt’s full reported input plus the heuristic increment', () => {
  const { current, anchor, continuity } = example()
  assert.deepEqual(projectNextInput(current, anchor, continuity), {
    kind: 'estimate',
    estimatedInputTokens: 23,
    deltaTokens: 10,
  })
  anchor.report.inputTokens = 4
  assert.deepEqual(projectNextInput(current, anchor, continuity), {
    kind: 'estimate',
    estimatedInputTokens: 14,
    deltaTokens: 10,
  })
})

test('accepts identical inputs and preserves an explicit zero report', () => {
  const { current, anchor, continuity } = example()
  current.breakdown = anchor.request.breakdown = sanitizeInputBreakdown(native())
  anchor.report.inputTokens = 0
  anchor.report.outcome = 'end'
  continuity.prefix = 'identical'
  assert.deepEqual(projectNextInput(current, anchor, continuity), {
    kind: 'estimate',
    estimatedInputTokens: 0,
    deltaTokens: 0,
  })
})

test('rejects mismatched or absent identity, reversed or skipped dispatches and reuse of the attempt', () => {
  for (const change of [
    { routeKey: 'different' },
    { routeKey: '' },
    { estimatorVersion: 'v2' },
    { sessionBirth: 'reopened' },
    { sequence: 7 },
    { sequence: 8 },
    { sequence: 10 },
    { sequence: 9.5 },
    { sequence: max + 1 },
    { attemptId: 'attempt-a' },
  ]) {
    const { current, anchor, continuity } = example()
    assert.deepEqual(
      projectNextInput({ ...current, ...change }, anchor, continuity),
      {
        kind: 'unavailable',
        reason: 'request-mismatch',
      },
      JSON.stringify(change),
    )
  }
  const { current, anchor, continuity } = example()
  current.routeKey = anchor.request.routeKey = undefined
  assert.equal(projectNextInput(current, anchor, continuity).kind, 'unavailable')
  current.routeKey = anchor.request.routeKey = ' '
  assert.equal(projectNextInput(current, anchor, continuity).kind, 'unavailable')
})

test('rejects missing usage, failed settlements and usage from the wrong retry', () => {
  for (const change of [
    { inputTokens: undefined },
    { inputTokens: null },
    { inputTokens: -1 },
    { inputTokens: max + 1 },
    { outcome: 'failed' },
    { outcome: 'stopped' },
    { outcome: undefined },
    { attemptId: 'attempt-retry' },
  ]) {
    const { current, anchor, continuity } = example()
    assert.deepEqual(
      projectNextInput(current, { ...anchor, report: { ...anchor.report, ...change } }, continuity),
      {
        kind: 'unavailable',
        reason: 'unusable-anchor',
      },
      JSON.stringify(change),
    )
  }
  const { current, continuity } = example()
  assert.equal(projectNextInput(current, undefined, continuity).kind, 'unavailable')
})

test('rejects absent, unbound, shortened or rewritten prefix evidence', () => {
  const { current, anchor, continuity } = example()
  for (const evidence of [
    undefined,
    { ...continuity, prefix: 'unknown' },
    { ...continuity, prefix: 'shortened' },
    { ...continuity, prefix: 'rewritten' },
    { ...continuity, currentAttemptId: 'stale-current' },
    { ...continuity, anchorAttemptId: 'stale-anchor' },
    Object.create(continuity),
  ]) {
    assert.deepEqual(projectNextInput(current, anchor, evidence), {
      kind: 'unavailable',
      reason: 'unproven-prefix',
    })
  }
})

test('rejects reductions even with a growing total and rejects contradictory identical inputs', () => {
  const { current, anchor, continuity } = example()
  for (const [counts, prefix] of [
    [{ visibleText: 9 }, 'append-only'],
    [{ visibleText: 9, toolResults: 10 }, 'append-only'],
    [{ visibleText: 9, toolResults: 1 }, 'identical'],
    [{ visibleText: 11 }, 'identical'],
  ]) {
    current.breakdown = sanitizeInputBreakdown(native(counts))
    assert.deepEqual(projectNextInput(current, anchor, { ...continuity, prefix }), {
      kind: 'unavailable',
      reason: 'inconsistent-estimates',
    })
  }
})

test('rejects images and private continuations on either side, including a zero estimate', () => {
  for (const side of ['before', 'after']) {
    for (const [flag, component] of [
      ['hasImages', 'images'],
      ['hasOpaqueContinuation', 'opaqueContinuation'],
    ]) {
      for (const change of [
        { [flag]: true },
        { [flag]: undefined },
        { breakdown: sanitizeInputBreakdown(native({ visibleText: 10, [component]: 1 })) },
      ]) {
        const { current, anchor, continuity } = example()
        Object.assign(side === 'before' ? anchor.request : current, change)
        assert.deepEqual(projectNextInput(current, anchor, continuity), {
          kind: 'unavailable',
          reason: 'unsupported-input',
        })
      }
    }
  }
})

test('rejects unverified totals and an overflowing projection, and accepts the exact upper bound', () => {
  const { current, anchor, continuity } = example()
  const verified = current.breakdown
  for (const breakdown of [
    sanitizeInputBreakdown(native({ visibleText: 20 }, 'neutral-only')),
    sanitizeInputBreakdown(native({ images: undefined })),
    sanitizeInputBreakdown(native({ system: max, visibleText: 2 })),
    { ...verified, total: 999 },
    { ...verified, components: { ...verified.components, visibleText: '17' } },
  ]) {
    assert.deepEqual(projectNextInput({ ...current, breakdown }, anchor, continuity), {
      kind: 'unavailable',
      reason: 'incomplete-estimate',
    })
    assert.deepEqual(
      projectNextInput(current, { ...anchor, request: { ...anchor.request, breakdown } }, continuity),
      {
        kind: 'unavailable',
        reason: 'incomplete-estimate',
      },
    )
  }
  anchor.report.inputTokens = max - 10
  assert.equal(projectNextInput(current, anchor, continuity).estimatedInputTokens, max)
  anchor.report.inputTokens += 1
  assert.deepEqual(projectNextInput(current, anchor, continuity), { kind: 'unavailable', reason: 'overflow' })
})
