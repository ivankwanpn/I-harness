import { expect, it, vi } from 'vitest'
import {
  assertRetryPrefix,
  createUsageBreakdown,
  extendRetryUsage,
  goalUsageAttribution,
  meteredModel,
  readRetryUsage,
  readUsageReceipt,
} from '@ih-neo/model-usage'

const coordinate = { sessionId: 'session', inputId: 'input', start: 2, step: 4, purpose: 'turn' }
const route = { profile: 'east', protocol: 'responses', model: 'alpha', billingKind: 'subscription' }
const identity = { version: 1, ...coordinate, ...route }
const usage = { inputTokenSemantics: 'includes-cache', inputTokens: 10, cacheReadTokens: 4, outputTokens: 2 }
const current = { inputTokens: 4, inputTokenSemantics: 'includes-cache', outputTokens: 1 }
const first = { ...identity, attempt: 1, usage }
const pending = { ...identity, outcome: 'retry-pending', attempts: [usage] }
const second = { ...identity, attempt: 2, usage: {} }
const terminal = { ...identity, outcome: 'end', attempts: [usage, {}, { outputTokens: 0 }] }
const invalid = expect.objectContaining({ code: 'MODEL_USAGE_INVALID' })
const unconfirmed = expect.objectContaining({ code: 'MODEL_RETRY_UNCONFIRMED' })
const request = Object.freeze({
  sessionId: coordinate.sessionId,
  inputId: coordinate.inputId,
  start: coordinate.start,
  step: coordinate.step,
  messages: [],
  signal: new AbortController().signal,
})
const emit = () => {}

function expectPendingConflict(record, recordError, attempts = [usage], knownTokens = 12) {
  expect(record).not.toHaveBeenCalled()
  expect(recordError).toHaveBeenCalledExactlyOnceWith(unconfirmed, { ...pending, attempts })
  const projection = recordError.mock.calls[0][1]
  expect(projection).not.toHaveProperty('inputComparison')
  expect(goalUsageAttribution([coordinate], [projection])).toMatchObject({
    complete: false,
    missing: 1,
    knownTokens,
    tokens: null,
    attempts: attempts.length,
  })
}

it('checks the exact sealed prefix at dispatch without another append or paid attempt', async () => {
  let active = true
  const recordRetry = vi.fn(),
    beforeRetry = vi.fn(async (row) => {
      expect(row).toEqual(pending)
      expect(Object.isFrozen(row.attempts)).toBe(true)
      if (!active) return false
    }),
    record = vi.fn(),
    recordError = vi.fn()
  const meter = meteredModel(
    {
      async generate(q) {
        q.onUsage({ attempt: 1, usage })
        expect(await q.onRetryWait(1)).toBeUndefined()
        active = false
        if ((await q.beforeRetry(2)) === false) throw Error('revoked')
        throw Error('issued')
      },
    },
    { ...route, recordRetry, beforeRetry, record, recordError },
  )
  const caller = vi.fn()
  await expect(meter.generate({ ...request, beforeRetry: caller }, emit)).rejects.toThrow('revoked')
  expect(caller.mock.calls).toEqual([[2]])
  expect(recordRetry).toHaveBeenCalledExactlyOnceWith(first)
  expect(beforeRetry).toHaveBeenCalledTimes(1)
  expect(record).toHaveBeenCalledExactlyOnceWith({ ...identity, outcome: 'failed', attempts: [usage] })
  expect(recordError).not.toHaveBeenCalled()
})
it('refuses an unsealed or skipped next attempt before evaluating live spending authority', async () => {
  for (const next of [1, 2, 3]) {
    const beforeRetry = vi.fn()
    const meter = meteredModel(
      {
        async generate(q) {
          q.onUsage({ attempt: 1, usage })
          if (next !== 2) await q.onRetryWait(1)
          await q.beforeRetry(next)
          throw Error('issued')
        },
      },
      { ...route, recordRetry: vi.fn(), beforeRetry, record: vi.fn(), recordError: vi.fn() },
    )
    await expect(meter.generate(request, emit)).rejects.toMatchObject({ code: 'MODEL_RETRY_UNCONFIRMED' })
    expect(beforeRetry).not.toHaveBeenCalled()
  }
})
it('projects only dispatch identity and one detached set of counters', () => {
  const comparison = vi.fn(() => ({ version: 1, messages: 2, tools: 1 }))
  const raw = {
    ...first,
    usage: { ...usage, reasoning: 'synthetic reasoning' },
    text: 'synthetic prompt',
    apiKey: 'synthetic key',
    attempts: [{}],
    outcome: 'end',
    get inputComparison() {
      return comparison()
    },
  }
  const row = readRetryUsage(raw)
  raw.usage.inputTokens = 88
  expect(row).toStrictEqual(first)
  expect(Object.isFrozen(row)).toBe(true)
  expect(Object.isFrozen(row.usage)).toBe(true)
  const projected = readUsageReceipt({
    ...pending,
    get inputComparison() {
      return comparison()
    },
  })
  expect(projected).toStrictEqual(pending)
  expect(comparison).not.toHaveBeenCalled()
  expect(readRetryUsage({ ...first, billingKind: undefined })).not.toHaveProperty('billingKind')
})

it('requires a valid v1 identity, one-based ordinal and normalized usage', () => {
  for (const patch of [
    { version: 2 },
    { sessionId: '' },
    { inputId: '' },
    { start: 0 },
    { step: 1 },
    { purpose: 'unknown' },
    { contextRetry: 2 },
    { purpose: 'review', contextRetry: 1 },
    { protocol: null },
    { profile: false },
    { model: {} },
    ...[0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1].map((attempt) => ({ attempt })),
    ...[
      undefined,
      null,
      [],
      42,
      { outputTokens: -1 },
      { inputTokens: NaN },
      { inputTokenSemantics: 'other' },
      { measurementValidity: 'unknown' },
    ].map((usage) => ({ usage })),
  ]) {
    expect(() => readRetryUsage({ ...first, ...patch })).toThrow(invalid)
  }
  expect(readRetryUsage(second)).toStrictEqual(second)
  const marked = { ...second, usage: { measurementValidity: 'invalid', outputTokens: 0 } }
  expect(readRetryUsage(marked)).toStrictEqual(marked)
})

it('folds a contiguous prefix, accepts exact replays and rejects gaps or non-terminal replacements', () => {
  const one = extendRetryUsage(undefined, first)
  const two = extendRetryUsage(one, second)
  expect(one).toStrictEqual(pending)
  expect(two).toStrictEqual({ ...pending, attempts: [usage, {}] })
  expect(extendRetryUsage(JSON.parse(JSON.stringify(two)), second)).toStrictEqual(two)
  for (const outcome of ['failed', 'stopped']) {
    expect(assertRetryPrefix(two, { ...two, outcome })).toBeUndefined()
  }
  for (const outcome of ['end', 'tools']) {
    expect(assertRetryPrefix(two, { ...terminal, outcome })).toBeUndefined()
    expect(() => assertRetryPrefix(two, { ...two, outcome })).toThrow(invalid)
  }
  expect(() => extendRetryUsage(undefined, second)).toThrow(invalid)
  expect(() => extendRetryUsage(one, { ...second, attempt: 3 })).toThrow(invalid)
  expect(() => extendRetryUsage(two, first)).toThrow(invalid)
  expect(() => extendRetryUsage(terminal, { ...second, attempt: 4 })).toThrow(invalid)
  expect(() => assertRetryPrefix(terminal, terminal)).toThrow(invalid)
  expect(() => assertRetryPrefix(one, two)).toThrow(invalid)
  expect(() => assertRetryPrefix(two, { ...pending, outcome: 'failed' })).toThrow(invalid)
  const changed = { ...terminal, attempts: [usage, { outputTokens: 0 }, {}] }
  expect(() => assertRetryPrefix(two, changed)).toThrow(invalid)
})

it('binds both extension and terminal reconciliation to every coordinate, route field and counter', () => {
  for (const patch of [
    { sessionId: 'other' },
    { inputId: 'other' },
    { start: 1 },
    { step: 5 },
    { purpose: 'aside' },
    { contextRetry: 1 },
    { profile: null },
    { model: 'beta' },
    { protocol: 'chat' },
    { billingKind: undefined },
  ]) {
    expect(() => extendRetryUsage(pending, { ...second, ...patch })).toThrow(invalid)
    expect(() => assertRetryPrefix(pending, { ...terminal, ...patch })).toThrow(invalid)
  }
  const two = extendRetryUsage(pending, second)
  for (const patch of [
    { inputTokens: 11 },
    { outputTokens: 1 },
    { cacheReadTokens: 5 },
    { cacheCreationTokens: 0 },
    { inputTokenSemantics: 'excludes-cache' },
    { measurementValidity: 'invalid' },
  ]) {
    const changed = { ...usage, ...patch }
    expect(() => extendRetryUsage(pending, { ...first, usage: changed })).toThrow(invalid)
    expect(() => assertRetryPrefix(two, { ...terminal, attempts: [changed, {}, {}] })).toThrow(invalid)
  }
})

it('never normalizes malformed terminal evidence into the same empty or invalid prefix', () => {
  for (const value of [undefined, [], { measurementValidity: 'other' }]) {
    const empty = { ...pending, attempts: [{}] }
    expect(() => assertRetryPrefix(empty, { ...terminal, attempts: [value, {}] })).toThrow(invalid)
  }
  const invalidCount = { ...pending, attempts: [{ measurementValidity: 'invalid' }] }
  const malformed = { ...terminal, attempts: [{ inputTokens: -1 }, {}] }
  expect(() => assertRetryPrefix(invalidCount, malformed)).toThrow(invalid)
})

it.each([[[]], [null], [undefined], [false], [0], ['']])(
  'rejects malformed attempt %j before a terminal receipt can be normalized',
  (value) => {
    const failed = { ...identity, outcome: 'failed', attempts: [value] }
    expect(() => readUsageReceipt(failed)).toThrow(invalid)
    expect(() => assertRetryPrefix({ ...pending, attempts: [{}] }, failed)).toThrow(invalid)
  },
)

it('keeps a malformed counter marked invalid and distinguishes it from an unreported attempt', () => {
  const failed = { ...identity, outcome: 'failed', attempts: [{ outputTokens: -1, cacheReadTokens: 0 }, {}] }
  expect(readUsageReceipt(failed).attempts).toStrictEqual([
    { measurementValidity: 'invalid', cacheReadTokens: 0 },
    {},
  ])
})

it('counts pending requests once per step across breakdowns and omits the marker on final-only totals', () => {
  const meter = createUsageBreakdown()
  meter.add(terminal, null)
  expect(meter.snapshot().usage).not.toHaveProperty('pendingRetrySteps')
  meter.add({ ...extendRetryUsage(pending, second), step: 5 }, null)
  const { usage: totals, sessions, providers, days } = meter.snapshot()
  for (const summary of [totals, totals.models[0], sessions[0].usage, providers[0].usage, days[0].usage]) {
    expect(summary).toMatchObject({ pendingRetrySteps: 1, steps: 2, attempts: 5 })
  }
})

it('reuses immutable attempt evidence when folding a journal and validates detached snapshots again', () => {
  const one = extendRetryUsage(undefined, first)
  const two = extendRetryUsage(one, second)
  expect(two.attempts[0]).toBe(one.attempts[0])
  expect(extendRetryUsage(two, second)).toBe(two)
  expect(Object.isFrozen(two.attempts)).toBe(true)
  const unsafe = { ...one, attempts: [{ outputTokens: -1 }] }
  expect(() => extendRetryUsage(unsafe, second)).toThrow(invalid)
})

it('records the failed attempt before retrying and writes a single terminal receipt', async () => {
  const record = vi.fn()
  const recordRetry = vi.fn()
  const generate = vi.fn(async (r) => {
    r.onUsage({ attempt: 1, usage })
    await r.onRetryWait?.(1)
    expect(recordRetry).toHaveBeenCalledExactlyOnceWith(first)
    expect(record).not.toHaveBeenCalled()
    r.onUsage({ attempt: 2, usage: { outputTokens: 0 } })
    return { type: 'end' }
  })
  const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError: vi.fn() })
  await expect(model.generate(request, emit)).resolves.toEqual({ type: 'end' })
  expect(record).toHaveBeenCalledExactlyOnceWith({
    ...identity,
    outcome: 'end',
    attempts: [usage, { outputTokens: 0 }],
  })
})

it('keeps the step missing even if every known retry attempt has a complete measurement', () => {
  expect(readUsageReceipt(pending)).toStrictEqual(pending)
  expect(goalUsageAttribution([coordinate], [pending])).toMatchObject({
    complete: false,
    missing: 1,
    attempts: 1,
    tokens: null,
    knownTokens: 12,
    partialAttempts: 0,
  })
  const recovery = { ...terminal, contextRetry: 1, attempts: [usage] }
  expect(goalUsageAttribution([coordinate, recovery], [pending, recovery, pending])).toMatchObject({
    complete: false,
    tokens: null,
    knownTokens: 24,
    duplicates: 1,
    missing: 1,
  })
})

it('stops before the next dispatch if the retry write fails and still records known counts', async () => {
  const record = vi.fn()
  const recordError = vi.fn()
  const recordRetry = vi.fn().mockRejectedValue(Error('write failed'))
  const retry = vi.fn()
  const generate = vi.fn(async (r) => {
    r.onUsage({ attempt: 1, usage })
    await r.onRetryWait?.(1)
    retry()
    return { type: 'end' }
  })
  const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError })
  await expect(model.generate(request, emit)).rejects.toThrow(unconfirmed)
  expect(retry).not.toHaveBeenCalled()
  expect(generate).toHaveBeenCalledTimes(1)
  expect(record).toHaveBeenCalledExactlyOnceWith({ ...identity, outcome: 'failed', attempts: [usage] })
  expect(recordError).not.toHaveBeenCalled()
  expect(goalUsageAttribution([coordinate], [record.mock.calls[0][0]])).toMatchObject({
    complete: true,
    tokens: 12,
    missing: 0,
  })
})

it.each(['recordRetry', 'onRetryWait'])(
  'rejects the wait itself if usage changes during %s',
  async (hook) => {
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const block = () => {
      started.resolve()
      return release.promise
    }
    const record = vi.fn()
    const recordError = vi.fn()
    const recordRetry = vi.fn(hook === 'recordRetry' ? block : undefined)
    const confirm = vi.fn()
    const abandon = vi.fn()
    const beginSelectedInput = () => ({ comparison: { version: 1, messages: 1, tools: 0 }, confirm, abandon })
    const retry = vi.fn()
    const closed = Promise.withResolvers()
    const closing = Promise.withResolvers()
    let update
    const generate = vi.fn(async (r) => {
      update = r.onUsage
      update({ attempt: 1, usage })
      try {
        await Promise.all([r.onRetryWait(1), r.onRetryWait(1)])
        retry()
        return { type: 'end' }
      } finally {
        closing.resolve()
        await closed.promise
      }
    })
    const model = meteredModel(
      { generate },
      { ...route, recordRetry, record, recordError, beginSelectedInput },
    )
    const issued = model.generate(
      { ...request, onRetryWait: hook === 'onRetryWait' ? block : undefined },
      emit,
    )
    await started.promise
    update({ attempt: 1, usage: { outputTokens: 3 } })
    expect(record).not.toHaveBeenCalled()
    expect(recordError).not.toHaveBeenCalled()
    release.resolve()
    await closing.promise
    expect(record).not.toHaveBeenCalled()
    expect(recordError).not.toHaveBeenCalled()
    closed.resolve()
    await expect(issued).rejects.toThrow(unconfirmed)
    expect(retry).not.toHaveBeenCalled()
    expect(generate).toHaveBeenCalledTimes(1)
    expect(recordRetry).toHaveBeenCalledExactlyOnceWith(first)
    const progress = extendRetryUsage(undefined, recordRetry.mock.calls[0][0])
    const visible = record.mock.calls[0]?.[0] ?? progress
    expect(goalUsageAttribution([coordinate], [visible])).toMatchObject({
      knownTokens: 12,
      tokens: null,
      missing: 1,
      complete: false,
    })
    expectPendingConflict(record, recordError)
    expect(confirm).not.toHaveBeenCalled()
    expect(abandon).toHaveBeenCalledTimes(1)
  },
)

it('waits for the outstanding retry write even when the adapter fails during close', async () => {
  const release = Promise.withResolvers()
  const closingError = Error('synthetic close failure')
  const recordRetry = vi.fn(() => release.promise)
  const record = vi.fn()
  const recordError = vi.fn()
  let gate
  const generate = vi.fn(async (r) => {
    r.onUsage({ attempt: 1, usage })
    gate = r.onRetryWait(1)
    r.onUsage({ attempt: 1, usage: { outputTokens: 3 } })
    throw closingError
  })
  const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError })
  const settled = vi.fn()
  const done = model.generate(request, emit).catch(settled)
  await new Promise((resolve) => setImmediate(resolve))
  const early = [settled, record, recordError].map((callback) => callback.mock.calls.length)
  release.resolve()
  await expect(gate).rejects.toThrow(unconfirmed)
  await done
  expect(early).toEqual([0, 0, 0])
  expect(settled).toHaveBeenCalledExactlyOnceWith(closingError)
  expect(generate).toHaveBeenCalledTimes(1)
  expect(recordRetry).toHaveBeenCalledExactlyOnceWith(first)
  expectPendingConflict(record, recordError)
})

it.each(['conflict', 'write'])(
  'keeps a %s rejection observable to a late adapter handler',
  async (reason) => {
    const retry = vi.fn()
    const record = vi.fn()
    const recordError = vi.fn()
    const recordRetry = vi.fn(async () => {
      if (reason === 'write') throw Error('synthetic write failure')
      return false
    })
    const generate = async (r) => {
      r.onUsage({ attempt: 1, usage })
      const wait = r.onRetryWait(1)
      if (reason === 'conflict') r.onUsage({ attempt: 1, usage: { outputTokens: 4 } })
      // Cross an event-loop turn before attaching the handler. Vitest reports unhandled rejections.
      await new Promise((resolve) => setImmediate(resolve))
      await wait
      retry()
      return { type: 'end' }
    }
    const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError })
    await expect(model.generate(request, emit)).rejects.toThrow(unconfirmed)
    expect(retry).not.toHaveBeenCalled()
    if (reason === 'conflict') expectPendingConflict(record, recordError)
    else expect(record).toHaveBeenCalledExactlyOnceWith({ ...identity, outcome: 'failed', attempts: [usage] })
  },
)

it.each(['replay', 'conflict'])('checks a late %s without changing the active attempt', async (mode) => {
  const record = vi.fn()
  let saved, savedAtError
  const recordRetry = vi.fn(async (row) => {
    await Promise.resolve()
    saved = extendRetryUsage(saved, row)
  })
  const recordError = vi.fn(() => {
    savedAtError = saved
  })
  const onRetryWait = vi.fn()
  const onUsage = vi.fn()
  const retry = vi.fn()
  const generate = vi.fn(async (r) => {
    r.onUsage({ attempt: 1, usage })
    await r.onRetryWait(1)
    r.onUsage({ attempt: 2, usage: current })
    r.onUsage({ attempt: 1, usage: { outputTokens: mode === 'conflict' ? 3 : 2 } })
    if (mode === 'conflict') {
      await r.onRetryWait(2)
      retry()
    }
    return { type: 'end' }
  })
  const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError })
  const issued = model.generate({ ...request, onUsage, onRetryWait }, emit)
  if (mode === 'conflict') {
    await expect(issued).rejects.toThrow(unconfirmed)
    expectPendingConflict(record, recordError, [usage, current], 17)
    expect(savedAtError).toStrictEqual({ ...pending, attempts: [usage, current] })
    expect(goalUsageAttribution([coordinate], [savedAtError])).toMatchObject({
      knownTokens: 17,
      tokens: null,
      missing: 1,
      complete: false,
    })
    expect(recordRetry.mock.calls).toStrictEqual([[first], [{ ...second, usage: current }]])
  } else {
    await expect(issued).resolves.toEqual({ type: 'end' })
    expect(record).toHaveBeenCalledExactlyOnceWith({
      ...identity,
      outcome: 'end',
      attempts: [usage, current],
    })
    expect(recordError).not.toHaveBeenCalled()
    expect(recordRetry).toHaveBeenCalledExactlyOnceWith(first)
  }
  expect(retry).not.toHaveBeenCalled()
  expect(generate).toHaveBeenCalledTimes(1)
  expect(onRetryWait).toHaveBeenCalledExactlyOnceWith(1)
  expect(onUsage).toHaveBeenCalledTimes(3)
})

it('appends only observed attempts after the sealed prefix without asking for another retry', async () => {
  const record = vi.fn()
  const recordError = vi.fn()
  const onRetryWait = vi.fn()
  let saved
  const recordRetry = vi.fn(async (row) => {
    saved = extendRetryUsage(saved, row)
    if (row.attempt === 3) return false
  })
  const generate = vi.fn(async (r) => {
    r.onUsage({ attempt: 1, usage })
    await r.onRetryWait(1)
    await r.onRetryWait(2)
    r.onUsage({ attempt: 3 })
    r.onUsage({ attempt: 4, usage: current })
    r.onUsage({ attempt: 1, usage: { outputTokens: 3 } })
    return { type: 'end' }
  })
  const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError })
  await expect(model.generate({ ...request, onRetryWait }, emit)).rejects.toThrow(unconfirmed)
  expect(generate).toHaveBeenCalledTimes(1)
  expect(onRetryWait.mock.calls).toStrictEqual([[1], [2]])
  expect(recordRetry.mock.calls.map(([row]) => row.attempt)).toEqual([1, 2, 3, 4])
  expect(saved).toStrictEqual({ ...pending, attempts: [usage, {}, {}, current] })
  expectPendingConflict(record, recordError, saved.attempts, 17)
})

it.each(['throw', 'reject'])('keeps the conflict pending when the extra write fails by %s', async (mode) => {
  const failure = Error('synthetic progress failure')
  const close = Error('synthetic close failure')
  const record = vi.fn()
  const recordError = vi.fn()
  const onRetryWait = vi.fn()
  const retry = vi.fn()
  const recordRetry = vi.fn((row) => {
    if (row.attempt === 1) return
    if (mode === 'throw') throw failure
    return Promise.reject(failure)
  })
  const generate = vi.fn(async (r) => {
    r.onUsage({ attempt: 1, usage })
    await r.onRetryWait(1)
    r.onUsage({ attempt: 2, usage: current })
    r.onUsage({ attempt: 1, usage: { outputTokens: 3 } })
    if (mode === 'reject') throw close
    await r.onRetryWait(2)
    retry()
    return { type: 'end' }
  })
  const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError })
  const issued = model.generate({ ...request, onRetryWait }, emit)
  if (mode === 'reject') await expect(issued).rejects.toBe(close)
  else await expect(issued).rejects.toThrow(unconfirmed)
  expect(generate).toHaveBeenCalledTimes(1)
  expect(retry).not.toHaveBeenCalled()
  expect(onRetryWait).toHaveBeenCalledExactlyOnceWith(1)
  expect(recordRetry.mock.calls).toStrictEqual([[first], [{ ...second, usage: current }]])
  expectPendingConflict(record, recordError, [usage, current], 17)
  expect(recordError.mock.calls[0][0].cause).toBe(failure)
})

it.each(['failed write', 'invalid counters'])('never appends beyond a gap caused by %s', async (reason) => {
  const record = vi.fn()
  const recordError = vi.fn()
  const recordRetry = vi.fn()
  if (reason === 'failed write') recordRetry.mockRejectedValue(Error('synthetic progress failure'))
  const generate = async (r) => {
    r.onUsage({ attempt: 1, usage })
    const wait = r.onRetryWait(1)
    // An adapter can still deliver queued frames before the pending wait settles.
    r.onUsage({ attempt: 2, usage: current })
    if (reason === 'invalid counters') r.onUsage({ attempt: 2, usage: { outputTokens: 0 } })
    r.onUsage({ attempt: 3, usage: { outputTokens: 1 } })
    r.onUsage({ attempt: 1, usage: { outputTokens: 3 } })
    await wait
    return { type: 'end' }
  }
  const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError })
  await expect(model.generate(request, emit)).rejects.toThrow(unconfirmed)
  expect(recordRetry).toHaveBeenCalledExactlyOnceWith(first)
  expect(record).not.toHaveBeenCalled()
  expect(recordError).toHaveBeenCalledExactlyOnceWith(
    unconfirmed,
    expect.objectContaining({ outcome: 'retry-pending' }),
  )
})

it('retains both sealed attempts when a late conflict blocks the second wait', async () => {
  const written = Promise.withResolvers()
  const release = Promise.withResolvers()
  const record = vi.fn()
  const recordError = vi.fn()
  const recordRetry = vi.fn((row) => {
    if (row.attempt === 2) {
      written.resolve()
      return release.promise
    }
  })
  const retry = vi.fn()
  let update, gate
  const generate = async (r) => {
    update = r.onUsage
    update({ attempt: 1, usage })
    await r.onRetryWait(1)
    update({ attempt: 2, usage: current })
    gate = r.onRetryWait(2)
    await gate
    retry()
    return { type: 'end' }
  }
  const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError })
  const issued = model.generate(request, emit)
  await written.promise
  update({ attempt: 1, usage: { outputTokens: 3 } })
  release.resolve()
  await expect(gate).rejects.toThrow(unconfirmed)
  await expect(issued).rejects.toThrow(unconfirmed)
  expect(retry).not.toHaveBeenCalled()
  expect(recordRetry.mock.calls).toStrictEqual([[first], [{ ...second, usage: current }]])
  expectPendingConflict(record, recordError, [usage, current], 17)
})

it.each(['sync', 'async', 'request'])('keeps a %s veto across all duplicate waits', async (mode) => {
  const veto = Error('synthetic adapter stopped')
  const record = vi.fn()
  const recordError = vi.fn()
  let wait, nested
  const recordRetry = vi.fn(() => {
    nested = wait(1)
    if (mode === 'async') return Promise.resolve(false)
    if (mode === 'sync') return false
  })
  const onRetryWait = vi.fn(() => (mode === 'request' ? false : undefined))
  const decisions = []
  const generate = async (r) => {
    r.onUsage({ attempt: 1, usage })
    wait = r.onRetryWait
    const original = wait(1)
    decisions.push(...(await Promise.all([original, nested, wait(1)])))
    r.onUsage({ attempt: 1, usage })
    decisions.push(await r.onRetryWait(1))
    if (decisions.at(-1) === false) throw veto
    return { type: 'end' }
  }
  const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError })
  await expect(model.generate({ ...request, onRetryWait }, emit)).rejects.toBe(veto)
  expect(decisions).toStrictEqual([false, false, false, false])
  expect(recordRetry).toHaveBeenCalledExactlyOnceWith(first)
  expect(onRetryWait).toHaveBeenCalledExactlyOnceWith(1)
  expect(record).toHaveBeenCalledExactlyOnceWith({ ...identity, outcome: 'failed', attempts: [usage] })
  expect(recordError).not.toHaveBeenCalled()
})

it('awaits one write per attempt and keeps preparation and final comparison separate', async () => {
  const barrier = Promise.withResolvers()
  const recordRetry = vi.fn().mockReturnValueOnce(barrier.promise)
  const record = vi.fn()
  const recordError = vi.fn()
  const confirm = vi.fn()
  const inputComparison = { version: 1, messages: 1, tools: 0 }
  const beginPreparedInput = vi.fn(() => ({ comparison: inputComparison, confirm }))
  const onUsage = vi.fn()
  const onActivity = vi.fn()
  const onRetryWait = vi.fn()
  const original = Object.freeze({ ...request, contextRetry: 1, onUsage, onActivity, onRetryWait })
  const options = { ...route, recordRetry, record, recordError, beginPreparedInput }
  const measurement = { coverage: 'unknown' }
  const prepared = []
  const provider = {
    async prepare(r) {
      prepared.push(r)
      await r.onRetryWait(1)
      return {
        measurement,
        async generate() {
          r.onUsage({ attempt: 1, usage: { ...usage, outputTokens: 1, text: 'synthetic' } })
          r.onUsage({ attempt: 1, usage: { outputTokens: 2 } })
          await Promise.all([r.onRetryWait(1), r.onRetryWait(1)])
          await r.onRetryWait(1)
          r.onActivity('retry-wait')
          await r.onRetryWait(2)
          r.onUsage({ attempt: 3, usage: { outputTokens: 0 } })
          return { type: 'end' }
        },
      }
    },
  }
  const model = meteredModel(provider, options)
  await model.prepare(original)
  const selected = await model.prepare(original)
  expect(beginPreparedInput).not.toHaveBeenCalled()
  expect(recordRetry).not.toHaveBeenCalled()
  const done = selected.generate(emit)
  expect(beginPreparedInput).toHaveBeenCalledExactlyOnceWith(original, measurement)
  expect(recordRetry).toHaveBeenCalledExactlyOnceWith({ ...first, contextRetry: 1 })
  expect(record).not.toHaveBeenCalled()
  expect(onActivity).not.toHaveBeenCalled()
  options.profile = 'changed'
  options.model = 'changed'
  options.protocol = 'changed'
  delete options.billingKind
  barrier.resolve()
  await expect(done).resolves.toEqual({ type: 'end' })
  for (const r of prepared) await r.onRetryWait(3)
  expect(recordRetry.mock.calls).toStrictEqual([
    [{ ...first, contextRetry: 1 }],
    [{ ...second, contextRetry: 1 }],
  ])
  expect(onRetryWait.mock.calls).toStrictEqual([[1], [2]])
  expect(onUsage).toHaveBeenCalledTimes(3)
  expect(onActivity).toHaveBeenCalledExactlyOnceWith('retry-wait')
  expect(record).toHaveBeenCalledExactlyOnceWith({ ...terminal, contextRetry: 1, inputComparison })
  expect(confirm).toHaveBeenCalledExactlyOnceWith(record.mock.calls[0][0])
  expect(recordError).not.toHaveBeenCalled()
})

it('keeps empty attempts explicit and does not add a speculative next attempt on abort', async () => {
  const controller = new AbortController()
  const recordRetry = vi.fn()
  const record = vi.fn()
  const generate = async (r) => {
    await r.onRetryWait(1)
    controller.abort(Error('cancelled'))
    r.signal.throwIfAborted()
  }
  const model = meteredModel({ generate }, { recordRetry, record, recordError: vi.fn() })
  await expect(model.generate({ ...request, signal: controller.signal }, emit)).rejects.toThrow('cancelled')
  expect(recordRetry).toHaveBeenCalledExactlyOnceWith({ version: 1, ...coordinate, attempt: 1, usage: {} })
  const stopped = { version: 1, ...coordinate, outcome: 'stopped', attempts: [{}] }
  expect(record).toHaveBeenCalledExactlyOnceWith(stopped)
})

it('retains the successful attempt when a retry finishes without reporting any usage frames', async () => {
  const record = vi.fn()
  const recordRetry = vi.fn()
  const generate = async (r) => {
    await r.onRetryWait(1)
    return { type: 'tools', calls: [] }
  }
  const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError: vi.fn() })
  await model.generate(request, emit)
  const row = record.mock.calls[0][0]
  expect(row).toStrictEqual({ ...identity, outcome: 'tools', attempts: [{}, {}] })
  expect(assertRetryPrefix(extendRetryUsage(undefined, recordRetry.mock.calls[0][0]), row)).toBeUndefined()
})

it('preserves a second failed attempt even if the final receipt write also fails', async () => {
  const writeError = Error('synthetic terminal failure')
  const record = vi.fn().mockRejectedValue(writeError)
  const recordError = vi.fn()
  const recordRetry = vi.fn().mockResolvedValueOnce().mockRejectedValueOnce(Error('synthetic retry failure'))
  const generate = vi.fn(async (r) => {
    r.onUsage({ attempt: 1, usage })
    await r.onRetryWait(1)
    r.onUsage({ attempt: 2, usage: { outputTokens: 4 } })
    await r.onRetryWait(2)
    return { type: 'end' }
  })
  const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError })
  await expect(model.generate(request, emit)).rejects.toThrow(unconfirmed)
  expect(generate).toHaveBeenCalledTimes(1)
  expect(recordRetry).toHaveBeenCalledTimes(2)
  const failed = { ...identity, outcome: 'failed', attempts: [usage, { outputTokens: 4 }] }
  expect(record).toHaveBeenCalledExactlyOnceWith(failed)
  expect(recordError).toHaveBeenCalledExactlyOnceWith(writeError, failed)
})

it.each(['write', 'gap', 'changed'])('fails even if the adapter swallows a %s error', async (reason) => {
  const recordRetry = vi.fn(() => {
    if (reason === 'write') throw Error('synthetic write failure')
  })
  const record = vi.fn()
  const recordError = vi.fn()
  const generate = vi.fn(async (r) => {
    r.onUsage({ attempt: 1, usage })
    try {
      await r.onRetryWait(reason === 'gap' ? 2 : 1)
      r.onUsage({ attempt: 1, usage: { outputTokens: 3 } })
      await r.onRetryWait(1)
    } catch {
      // A broken adapter ignores the rejection and returns a successful reply.
    }
    return { type: 'end' }
  })
  const model = meteredModel({ generate }, { ...route, recordRetry, record, recordError })
  await expect(model.generate(request, emit)).rejects.toThrow(unconfirmed)
  expect(recordRetry).toHaveBeenCalledTimes(reason === 'gap' ? 0 : 1)
  expect(generate).toHaveBeenCalledTimes(1)
  if (reason === 'changed') expectPendingConflict(record, recordError)
  else expect(record).toHaveBeenCalledExactlyOnceWith({ ...identity, outcome: 'failed', attempts: [usage] })
})

it('leaves the request keys and legacy callbacks intact when retry recording is disabled', async () => {
  const record = vi.fn()
  const onRetryWait = vi.fn()
  const generate = vi.fn(async (r) => {
    r.onUsage({ attempt: 1, usage })
    return { type: 'end' }
  })
  const model = meteredModel({ generate }, { ...route, record, recordError: vi.fn() })
  for (const original of [request, Object.freeze({ ...request, onRetryWait })]) {
    await model.generate(original, emit)
    expect(generate.mock.lastCall[0]).toStrictEqual({ ...original, onUsage: expect.any(Function) })
    expect(record.mock.lastCall[0]).toStrictEqual({ ...identity, outcome: 'end', attempts: [usage] })
  }
  expect(onRetryWait).not.toHaveBeenCalled()
  const recordRetry = vi.fn()
  const enabled = meteredModel({ generate }, { ...route, record, recordRetry, recordError: vi.fn() })
  await enabled.generate(request, emit)
  expect(recordRetry).not.toHaveBeenCalled()
  expect(record.mock.lastCall[0]).toStrictEqual({ ...identity, outcome: 'end', attempts: [usage] })
})
