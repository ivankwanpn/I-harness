import { expect, it } from 'vitest'
import { createUsageBreakdown, createUsageSummary, readUsageReceipt } from '@ih-neo/model-usage'

const receipt = (sessionId, step, route, ...attempts) => ({
  version: 1,
  sessionId,
  inputId: 'question',
  start: 1,
  step,
  purpose: 'turn',
  outcome: 'end',
  ...route,
  attempts,
})
const usage = (inputTokens, cacheReadTokens, outputTokens) => ({
  inputTokenSemantics: 'includes-cache',
  inputTokens,
  cacheReadTokens,
  outputTokens,
})

function summary(...receipts) {
  const meter = createUsageSummary()
  for (const row of receipts) meter.add(row)
  return meter.snapshot()
}

function counts(...receipts) {
  const { models, ...totals } = summary(...receipts)
  return totals
}

it('keeps a session across routes and days, grouping same-name models by the full route', () => {
  const route = { profile: 'east', protocol: 'chat', model: 'shared' }
  const first = receipt('one', 1, route, usage(100, 80, 5))
  const moved = receipt('one', 2, { ...route, profile: 'west' }, usage(200, 70, 4))
  const switched = receipt('one', 3, { ...route, protocol: 'responses' }, usage(300, 60, 3))
  const otherRoute = { ...route, model: 'other' }
  const other = receipt('two', 1, otherRoute, {
    inputTokenSemantics: 'excludes-cache',
    inputTokens: 850,
    cacheCreationTokens: 50,
    cacheReadTokens: 0,
    outputTokens: 2,
  })
  const meter = createUsageBreakdown()
  meter.add(first, '2026-06-02')
  meter.add(moved, '2026-06-01')
  meter.add(other, '2026-06-01')
  meter.add(switched, '2026-06-02')

  const result = meter.snapshot()
  expect(result).toStrictEqual({
    usage: summary(first, moved, other, switched),
    sessions: [
      { sessionId: 'one', usage: summary(first, moved, switched) },
      { sessionId: 'two', usage: summary(other) },
    ],
    providers: [
      { profile: 'east', protocol: 'chat', usage: counts(first, other) },
      { profile: 'west', protocol: 'chat', usage: counts(moved) },
      { profile: 'east', protocol: 'responses', usage: counts(switched) },
    ],
    days: [
      { day: '2026-06-02', usage: counts(first, switched) },
      { day: '2026-06-01', usage: counts(moved, other) },
    ],
  })
  expect(result.sessions[0].usage.models).toHaveLength(3)
  expect(result.providers[0].usage.cacheHitRate).toBe(80 / 1000)
  expect(result.usage.cacheHitRate).toBe(210 / 1500)
})

it('retains unknown days, combines missing and null profiles, and distinguishes zero from no report', () => {
  const meter = createUsageBreakdown()
  const missing = receipt('missing', 1, {}, {})
  const zero = receipt('zero', 1, { profile: null }, usage(20, 0, 0))
  meter.add(missing, null)
  meter.add(zero, '2026-06-01')
  const result = meter.snapshot()
  expect(result.providers).toStrictEqual([{ profile: null, protocol: null, usage: counts(missing, zero) }])
  expect(result.days).toMatchObject([
    {
      day: null,
      usage: { reportedAttempts: 0, cacheReadTokens: null, outputTokens: null, cacheHitRate: null },
    },
    {
      day: '2026-06-01',
      usage: { reportedAttempts: 1, cacheReadTokens: 0, outputTokens: 0, cacheHitRate: 0 },
    },
  ])
  expect(result.usage).toMatchObject({ attempts: 2, comparableAttempts: 1, totalTokens: 20 })
})

it('preserves invalid attempts and safe-integer limits independently in each group', () => {
  const meter = createUsageBreakdown()
  const large = receipt('one', 1, {}, usage(Number.MAX_SAFE_INTEGER, 1, 0))
  const small = receipt('one', 2, {}, usage(1, 2, 3), usage(1, 1, 0))
  meter.add(large, null)
  meter.add(small, '2026-06-02')
  const result = meter.snapshot()
  const totals = counts(large, small)
  expect(totals).toMatchObject({
    steps: 2,
    attempts: 3,
    invalidAttempts: 1,
    totalReports: 2,
    knownInputTokens: null,
    totalTokens: null,
    cacheReadTokens: 2,
    cacheHitRate: null,
  })
  expect(result.usage).toStrictEqual(summary(large, small))
  expect(result.sessions[0].usage).toStrictEqual(result.usage)
  expect(result.providers[0].usage).toStrictEqual(totals)
  expect(result.days[0].usage.totalTokens).toBe(Number.MAX_SAFE_INTEGER)
  expect(result.days[1].usage).toMatchObject({ invalidAttempts: 1, totalTokens: 1, cacheHitRate: 1 })
})

it('rejects malformed receipts before creating groups and reads each source observation once', () => {
  const meter = createUsageBreakdown()
  expect(() => meter.add(receipt('bad', 1, {}), null)).toThrow(
    expect.objectContaining({ code: 'MODEL_USAGE_INVALID' }),
  )
  expect(meter.snapshot()).toStrictEqual({ usage: summary(), sessions: [], providers: [], days: [] })
  let receiptReads = 0
  let attemptReads = 0
  const row = receipt(
    'valid',
    1,
    {},
    {
      get outputTokens() {
        attemptReads++
        return 7
      },
    },
  )
  meter.add(
    {
      ...row,
      get version() {
        receiptReads++
        return 1
      },
    },
    null,
  )
  const first = meter.snapshot()
  meter.add(receipt('valid', 2, {}, { outputTokens: 5 }), null)
  expect(meter.snapshot().days[0].usage.outputTokens).toBe(12)
  expect(first.days[0].usage.outputTokens).toBe(7)
  expect(receiptReads).toBe(1)
  expect(attemptReads).toBe(1)
})

it.each([
  ['createUsageSummary', createUsageSummary],
  ['createUsageBreakdown', createUsageBreakdown],
])('%s rejects sparse attempts before counting and accepts a corrected receipt once', (_, create) => {
  const meter = create()
  const first = receipt('work', 1, { model: 'first' }, usage(5, 0, 1))
  const a = usage(30, 10, 2)
  const corrected = receipt('work', 2, { model: 'second' }, a, {}, a)
  const sparse = { ...corrected, attempts: [a, , a] }
  const day = '2026-06-02'
  meter.add(first, null)
  const before = meter.snapshot()
  const invalid = expect.objectContaining({ code: 'MODEL_USAGE_INVALID' })
  expect(() => meter.add(sparse, day)).toThrow(invalid)
  expect(() => meter.add({ ...first, attempts: sparse.attempts }, null)).toThrow(invalid)
  expect(meter.snapshot()).toStrictEqual(before)
  meter.add(corrected, day)
  const result = meter.snapshot()
  expect(result.usage ?? result).toStrictEqual(summary(first, corrected))
  expect(result.usage ?? result).toMatchObject({
    steps: 2,
    attempts: 4,
    reportedAttempts: 3,
    totalTokens: 70,
  })
  if (result.days) expect(result.days[1]).toStrictEqual({ day, usage: counts(corrected) })
})

it('requires each attempt to be present on the array itself', () => {
  const attempts = [{}, , {}]
  Object.setPrototypeOf(attempts, [{}, {}, {}])
  expect(() => readUsageReceipt({ ...receipt('work', 1, {}), attempts })).toThrow(
    expect.objectContaining({ code: 'MODEL_USAGE_INVALID' }),
  )
})

it('blocks reentrant writes during filtering and releases the guard after a thrown callback', () => {
  const meter = createUsageBreakdown()
  const first = receipt('work', 1, {}, usage(10, 1, 2))
  const next = receipt('next', 1, {}, usage(20, 3, 4))
  meter.add(first, null)
  const before = meter.snapshot()
  const blocked = expect.objectContaining({ code: 'MODEL_USAGE_REENTRANT_WRITE' })
  let visits = 0
  expect(() =>
    meter.snapshot(() => {
      visits++
      meter.add(next, null)
      return true
    }),
  ).toThrow(blocked)
  expect(visits).toBe(1)
  expect(meter.snapshot()).toStrictEqual(before)
  const selected = meter.snapshot(() => {
    expect(meter.snapshot(() => true)).toStrictEqual(before)
    expect(() => meter.add(first, null)).toThrow(blocked)
    return true
  })
  expect(selected).toStrictEqual(before)
  meter.add(next, null)
  expect(meter.snapshot().usage).toStrictEqual(summary(first, next))
})

it('reselects across days, routes and sessions without combining incomplete attempts', () => {
  const meter = createUsageBreakdown()
  const route = { profile: 'east', protocol: 'chat', model: 'shared' }
  const first = receipt('work', 1, route, usage(1000, 750, 5))
  const partial = receipt('work', 2, route, {}, { outputTokens: 8 }, { cacheReadTokens: 10 })
  const other = receipt('other', 1, route, usage(50, 40, 1))
  const retry = receipt('work', 3, route, usage(1, 2, 3), {
    inputTokenSemantics: 'excludes-cache',
    inputTokens: 75,
    cacheCreationTokens: 25,
    cacheReadTokens: 0,
    outputTokens: 0,
  })
  const unknown = receipt('work', 7, {}, {})
  const earlier = '2026-06-01'
  const later = '2026-06-02'
  meter.add(first, earlier)
  meter.add(partial, later)
  meter.add(other, later)
  meter.add(retry, later)
  meter.add(receipt('work', 4, { ...route, profile: 'west' }, usage(7, 1, 1)), later)
  meter.add(receipt('work', 5, { ...route, protocol: 'responses' }, usage(8, 2, 1)), later)
  meter.add(receipt('work', 6, { ...route, model: 'second' }, usage(9, 3, 1)), later)
  meter.add(unknown, null)

  const all = meter.snapshot()
  const sameRoute = ({ profile, protocol, model }) =>
    profile === route.profile && protocol === route.protocol && model === route.model
  const selected = meter.snapshot(sameRoute)
  expect(selected).toStrictEqual({
    usage: summary(first, partial, other, retry),
    sessions: [
      { sessionId: 'work', usage: summary(first, partial, retry) },
      { sessionId: 'other', usage: summary(other) },
    ],
    providers: [{ profile: 'east', protocol: 'chat', usage: counts(first, partial, other, retry) }],
    days: [
      { day: earlier, usage: counts(first) },
      { day: later, usage: counts(partial, other, retry) },
    ],
  })
  expect(selected.usage.cacheHitRate).toBe(790 / 1150)
  const narrow = meter.snapshot((b) => sameRoute(b) && b.day === later && b.sessionId === 'work')
  expect(narrow.usage).toStrictEqual(summary(partial, retry))
  expect(narrow.usage).toMatchObject({
    steps: 2,
    attempts: 5,
    invalidAttempts: 1,
    cacheReadTokens: 10,
    cacheHitRate: 0,
    totalReports: 1,
    totalTokens: 100,
    outputTokens: 8,
  })
  expect(meter.snapshot((b) => b.day === null).usage).toStrictEqual(summary(unknown))
  expect(meter.snapshot(() => false)).toStrictEqual({
    usage: summary(),
    sessions: [],
    providers: [],
    days: [],
  })
  expect(meter.snapshot()).toStrictEqual(all)
})

it('merges exact counts even when one bucket has already overflowed', () => {
  const meter = createUsageBreakdown()
  const max = Number.MAX_SAFE_INTEGER
  const large = receipt('work', 1, {}, usage(max, max, 0))
  const extra = receipt('work', 2, { profile: null }, usage(1, 1, 0))
  const near = receipt('work', 3, {}, usage(max - 10, max - 12, 3))
  const small = receipt('work', 4, {}, usage(5, 4, 2))
  meter.add(large, null)
  meter.add(extra, null)
  meter.add(near, '2026-06-01')
  meter.add(small, '2026-06-02')
  const overflow = meter.snapshot((b) => b.day !== '2026-06-01')
  expect(overflow.usage).toStrictEqual(summary(large, extra, small))
  expect(overflow.providers[0].usage).toMatchObject({
    totalReports: 3,
    cacheReadReports: 3,
    totalTokens: null,
    cacheReadTokens: null,
    cacheMissTokens: 1,
    outputTokens: 2,
    cacheHitRate: null,
  })
  const exact = meter.snapshot((b) => b.day !== null)
  expect(exact.usage).toStrictEqual(summary(near, small))
  expect(exact.sessions[0].usage.models[0]).toMatchObject({
    totalTokens: max,
    cacheReadTokens: max - 8,
    cacheMissTokens: 3,
    cacheHitRate: (max - 8) / (max - 5),
  })
})

it('exposes only immutable dimensions to the filter and returns detached snapshots', () => {
  const meter = createUsageBreakdown()
  const row = receipt('work', 1, {}, usage(30, 12, 4))
  meter.add(row, null)
  const expected = meter.snapshot()
  row.sessionId = 'changed'
  row.attempts[0].outputTokens = 999
  const result = meter.snapshot((bucket) => {
    expect(bucket).toStrictEqual({ sessionId: 'work', profile: null, protocol: null, model: null, day: null })
    expect(Reflect.set(bucket, 'sessionId', 'changed')).toBe(false)
    return true
  })
  expect(result).toStrictEqual(expected)
  result.usage.models[0].outputTokens = 100
  result.sessions[0].usage.models.length = 0
  result.days[0].usage.steps = 0
  result.providers[0].profile = 'changed'
  expect(meter.snapshot((b) => b.sessionId === 'work')).toStrictEqual(expected)
})

it('evaluates the filter once per distinct bucket across 50,000 receipts', () => {
  const meter = createUsageBreakdown()
  const days = ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04', null]
  for (let i = 0; i < 50_000; i++) {
    const session = String(i % 100)
    const model = Math.floor(i / 100) % 2 ? 'alpha' : 'beta'
    meter.add(receipt(session, i + 1, { model }, usage(10, 2, 1)), days[Math.floor(i / 200) % days.length])
  }
  let visits = 0
  const result = meter.snapshot(({ day }) => {
    visits++
    return day === '2026-06-03'
  })
  expect(visits).toBe(1000)
  expect(result.usage).toMatchObject({ steps: 10_000, totalTokens: 110_000, cacheHitRate: 0.2 })
  expect(result.sessions).toHaveLength(100)
  expect(result.days).toHaveLength(1)
})

it('returns per-receipt miss coverage independently of bucket overflow, unknowns and retries', () => {
  const b = createUsageBreakdown(),
    day = '2026-07-01'
  const add = (...attempts) => b.add(receipt('meter', 2, {}, ...attempts), day)
  expect(add(usage(Number.MAX_SAFE_INTEGER, 0, 0))).toEqual({
    cacheMissTokens: Number.MAX_SAFE_INTEGER,
    cacheMissReports: 1,
  })
  expect(add({}, usage(120, 15, 0), usage(240, 130, 0))).toEqual({
    cacheMissTokens: 215,
    cacheMissReports: 2,
  })
  expect(add({})).toEqual({ cacheMissTokens: null, cacheMissReports: 0 })
  expect(add(usage(20, 20, 2))).toEqual({ cacheMissTokens: 0, cacheMissReports: 1 })
  expect(add(usage(Number.MAX_SAFE_INTEGER, 0, 0), usage(2, 0, 0))).toEqual({
    cacheMissTokens: null,
    cacheMissReports: 2,
    cacheMissExact: '9007199254740993',
  })
  expect(b.snapshot().usage.cacheMissTokens).toBeNull()
})
