import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { isToolDeadlineMs, startToolCall, ToolDeadlineError } from '@ih-neo/tool-deadline'

const { test: register, vi } =
  process.env.VITEST === 'true' && process.env.VITEST_WORKER_ID !== undefined
    ? await import('vitest')
    : await import('node:test')

function test(name, body) {
  register(name, async (context) => {
    let fakeClock = false
    const restores = []
    const clock = {
      start() {
        if (vi) {
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          fakeClock = true
        } else context.mock.timers.enable({ apis: ['setTimeout'] })
      },
      tick(ms) {
        if (vi) vi.advanceTimersByTime(ms)
        else context.mock.timers.tick(ms)
      },
    }
    function spy(target, method) {
      if (vi) {
        const observed = vi.spyOn(target, method)
        restores.push(() => observed.mockRestore())
        return () => observed.mock.calls
      }
      const observed = context.mock.method(target, method)
      return () => observed.mock.calls.map((call) => call.arguments)
    }
    try {
      await body({ clock, spy })
    } finally {
      for (const restore of restores.reverse()) restore()
      if (fakeClock) vi.useRealTimers()
    }
  })
}

test('completes once and releases its timer and parent listener', async ({ clock, spy }) => {
  clock.start()
  const clear = spy(globalThis, 'clearTimeout')
  const parent = new AbortController()
  const add = spy(parent.signal, 'addEventListener')
  const remove = spy(parent.signal, 'removeEventListener')
  const producer = Promise.withResolvers()
  let child
  const call = startToolCall(
    (signal) => {
      child = signal
      return producer.promise
    },
    { signal: parent.signal, timeoutMs: 25 },
  )
  assert.notEqual(child, parent.signal)
  assert.equal(add().length, 1)
  clock.tick(24)
  const value = { content: 'original service result' }
  producer.resolve(value)
  const result = await call.outcome
  assert.equal(result.kind, 'completed')
  assert.equal(result.value, value)
  assert.equal(await call.settlement, 'fulfilled')
  assert.equal(clear().length, 1)
  assert.equal(remove().length, 1)
  assert.equal(add()[0][1], remove()[0][1])
  parent.abort(new Error('Subsequent cancellation'))
  clock.tick(100)
  assert.equal(child.aborted, false)
  assert.equal(await call.outcome, result)
})

test('distinguishes a synchronous or asynchronous service failure from cancellation', async () => {
  const parent = new AbortController()
  const syncError = new Error('Service rejected the request')
  const asyncError = new DOMException('Service returned its own abort error', 'AbortError')
  for (const [error, operation] of [
    [syncError, () => { throw syncError }],
    [asyncError, async () => { throw asyncError }],
  ]) {
    const call = startToolCall(operation, { signal: parent.signal })
    assert.deepEqual(await call.outcome, { kind: 'failed', error })
    assert.equal(await call.settlement, 'rejected')
    assert.equal(parent.signal.aborted, false)
  }
})

test('pre-aborted parent starts neither the producer, a timer, nor a listener', async ({ spy }) => {
  const parent = new AbortController()
  const reason = new Error('Cancelled before admission')
  parent.abort(reason)
  let starts = 0
  const start = () => {
    starts++
    assert.fail('Producer should be skipped')
  }
  const timer = spy(globalThis, 'setTimeout')
  const add = spy(parent.signal, 'addEventListener')
  const call = startToolCall(start, { signal: parent.signal, timeoutMs: 25 })
  assert.deepEqual(await call.outcome, { kind: 'cancelled', reason })
  assert.equal(await call.settlement, 'not-started')
  assert.equal(starts, 0)
  assert.equal(timer().length, 0)
  assert.equal(add().length, 0)
})

test('parent cancellation during producer startup wins even if the producer rejects after returning', async ({
  clock,
}) => {
  clock.start()
  const parent = new AbortController()
  const producer = Promise.withResolvers()
  const reason = new Error('Stop during startup')
  let child
  const call = startToolCall(
    (signal) => {
      child = signal
      parent.abort(reason)
      assert.equal(child.reason, reason)
      return producer.promise
    },
    { signal: parent.signal, timeoutMs: 25 },
  )
  const outcome = await call.outcome
  assert.deepEqual(outcome, { kind: 'cancelled', reason })
  let settled = false
  void call.settlement.then(() => {
    settled = true
  })
  clock.tick(30)
  await Promise.resolve()
  assert.equal(settled, false)
  assert.equal(child.reason, reason)
  producer.reject(new Error('Late rejection after cancellation'))
  assert.equal(await call.settlement, 'rejected')
  assert.equal(await call.outcome, outcome)
  await setImmediate()
})

for (const disposition of ['fulfilled', 'rejected']) {
  test(`deadline wins while an abort-ignoring producer later ${disposition === 'fulfilled' ? 'fulfills' : 'rejects'}`, async ({
    clock,
  }) => {
    clock.start()
    const parent = new AbortController()
    const producer = Promise.withResolvers()
    let child
    let childAbortEvents = 0
    const call = startToolCall(
      (signal) => {
        child = signal
        signal.addEventListener('abort', () => {
          childAbortEvents++
        })
        return producer.promise
      },
      { signal: parent.signal, timeoutMs: 25 },
    )
    let outcomeReady = false
    let settled = false
    void call.outcome.then(() => {
      outcomeReady = true
    })
    void call.settlement.then(() => {
      settled = true
    })
    clock.tick(24)
    await Promise.resolve()
    assert.equal(outcomeReady, false)
    clock.tick(1)
    const outcome = await call.outcome
    assert.equal(outcome.kind, 'timed-out')
    assert.ok(outcome.error instanceof ToolDeadlineError)
    assert.equal(outcome.error.code, 'TOOL_TIMEOUT')
    assert.equal(outcome.error.timeoutMs, 25)
    assert.equal(child.reason, outcome.error)
    assert.equal(parent.signal.aborted, false)
    assert.equal(settled, false)

    parent.abort(new Error('Later parent cancellation'))
    assert.equal(child.reason, outcome.error)
    assert.equal(childAbortEvents, 1)
    const payload = { internal: 'Late producer payload' }
    if (disposition === 'fulfilled') producer.resolve(payload)
    else producer.reject(payload)
    assert.equal(await call.settlement, disposition)
    assert.equal(await call.outcome, outcome)
    await setImmediate() // Node's test runner also checks for unhandled late rejections.
  })
}

test('an admitted call without a configured duration starts no clock but can be cancelled', async ({
  spy,
}) => {
  const timer = spy(globalThis, 'setTimeout')
  const parent = new AbortController()
  const producer = Promise.withResolvers()
  let child
  const call = startToolCall(
    (signal) => {
      child = signal
      return producer.promise
    },
    { signal: parent.signal },
  )
  assert.equal(timer().length, 0)
  const reason = new Error('User stopped a call with no deadline')
  parent.abort(reason)
  assert.deepEqual(await call.outcome, { kind: 'cancelled', reason })
  assert.equal(child.reason, reason)
  producer.resolve('Late result')
  assert.equal(await call.settlement, 'fulfilled')
  assert.equal(timer().length, 0)
})

test('one tool deadline leaves another invocation, their parent, and an independent job untouched', async ({
  clock,
}) => {
  clock.start()
  const parent = new AbortController()
  const firstProducer = Promise.withResolvers()
  const secondProducer = Promise.withResolvers()
  const job = Promise.withResolvers()
  let secondSignal,
    secondFinished = false,
    jobFinished = false
  const first = startToolCall(() => firstProducer.promise, { signal: parent.signal, timeoutMs: 10 })
  const second = startToolCall(
    (signal) => {
      secondSignal = signal
      return secondProducer.promise
    },
    { signal: parent.signal },
  )
  void second.outcome.then(() => {
    secondFinished = true
  })
  void job.promise.then(() => {
    jobFinished = true
  })
  clock.tick(100_000)
  assert.equal((await first.outcome).kind, 'timed-out')
  assert.equal(parent.signal.aborted, false)
  assert.equal(secondSignal.aborted, false)
  assert.equal(secondFinished, false)
  assert.equal(jobFinished, false)
  firstProducer.resolve('late')
  secondProducer.resolve('second result')
  job.resolve('job result')
  assert.equal(await first.settlement, 'fulfilled')
  assert.deepEqual(await second.outcome, { kind: 'completed', value: 'second result' })
  assert.equal(await job.promise, 'job result')
})

test('invalid durations fail before any tool invocation', () => {
  const run = () => assert.fail('Invalid policy should not start the producer')
  for (const timeoutMs of [1, 25, 2_147_483_647]) assert.equal(isToolDeadlineMs(timeoutMs), true)
  assert.equal(isToolDeadlineMs(undefined), false)
  for (const timeoutMs of [0, -1, 1.5, NaN, Infinity, 2_147_483_648, '25', null, 25n]) {
    assert.equal(isToolDeadlineMs(timeoutMs), false)
    assert.throws(() => startToolCall(run, { timeoutMs }), RangeError)
  }
})
