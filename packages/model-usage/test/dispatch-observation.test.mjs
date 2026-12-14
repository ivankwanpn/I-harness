import { expect, it, vi } from 'vitest'
import { modelInput } from '@ih-neo/contracts'
import { createUsageSummary, meteredModel, readUsageReceipt } from '@ih-neo/model-usage'

const comparison = { version: 1, messages: 1, tools: 0 }
const usage = { inputTokenSemantics: 'includes-cache', inputTokens: 12, cacheReadTokens: 4, outputTokens: 3 }
const reply = { type: 'end' }
const emit = () => {}
const request = (step = 1, signal = new AbortController().signal) => ({
  sessionId: 'synthetic-session',
  inputId: 'synthetic-input',
  start: 1,
  step,
  signal,
  messages: [{ role: 'user', content: 'synthetic prompt' }],
})
const provider = (r) => {
  r.onUsage({ attempt: 1, usage })
  return Promise.resolve(reply)
}

it('begins once at chosen issue and confirms the sanitized receipt after the ledger write', async () => {
  const events = []
  const diagnostics = Promise.withResolvers()
  const writeStarted = Promise.withResolvers()
  const written = Promise.withResolvers()
  const confirm = vi.fn(() => new Promise(() => {}))
  const abandon = vi.fn()
  const legacy = vi.fn()
  const begin = vi.fn(() => {
    events.push('begin')
    return { comparison: diagnostics.promise, confirm, abandon, privateDigest: 'synthetic ticket digest' }
  })
  const original = request(2)
  let wire
  const generate = vi.fn((r) => {
    events.push('generate')
    wire = JSON.stringify(modelInput(r))
    expect(r.messages).toBe(original.messages)
    return provider(r)
  })
  const model = meteredModel(
    {
      generate,
      async prepare(r) {
        return { measurement: { coverage: 'unknown' }, generate: () => generate(r) }
      },
    },
    {
      beginSelectedInput: begin,
      compareSelectedInput: legacy,
      async record(receipt) {
        writeStarted.resolve(receipt)
        await written.promise
      },
      recordError: vi.fn(),
    },
  )

  const unselected = await model.prepare(request())
  expect(unselected.measurement.coverage).toBe('unknown')
  const chosen = await model.prepare(original)
  expect(begin).not.toHaveBeenCalled()
  expect(generate).not.toHaveBeenCalled()

  const issued = chosen.generate(emit)
  expect(events).toEqual(['begin', 'generate'])
  expect(begin).toHaveBeenCalledExactlyOnceWith(original)
  expect(legacy).not.toHaveBeenCalled()
  await expect(chosen.generate(emit)).rejects.toMatchObject({ code: 'MODEL_STEP_ALREADY_USED' })
  expect(confirm).not.toHaveBeenCalled()
  diagnostics.resolve({
    ...comparison,
    previous: { inputId: 'synthetic-input', start: 1, step: 1, digest: 'synthetic coordinate digest' },
    previousMessages: 1,
    commonMessages: 1,
    instructionsChanged: false,
    toolsChanged: false,
    route: 'same',
    digest: 'synthetic comparison digest',
  })
  const recorded = await writeStarted.promise
  expect(confirm).not.toHaveBeenCalled()
  expect(recorded).toMatchObject({
    outcome: 'end',
    attempts: [usage],
    inputComparison: { commonMessages: 1 },
  })
  expect(JSON.stringify(recorded)).not.toMatch(/digest|synthetic prompt|ticket|confirm|abandon/i)
  expect(wire).toBe(JSON.stringify(modelInput(original)))
  expect(wire).not.toMatch(/digest|comparison|ticket/i)

  written.resolve()
  await expect(issued).resolves.toBe(reply)
  await expect(chosen.generate(emit)).rejects.toMatchObject({ code: 'MODEL_STEP_ALREADY_USED' })
  expect(confirm).toHaveBeenCalledExactlyOnceWith(recorded)
  expect(abandon).not.toHaveBeenCalled()
  expect(begin).toHaveBeenCalledTimes(1)
  expect(generate).toHaveBeenCalledTimes(1)
  const totals = createUsageSummary()
  totals.add(recorded)
  expect(totals.snapshot()).toMatchObject({ steps: 1, attempts: 1, totalTokens: 15 })
})

function failInstrumentation() {
  throw Error('synthetic instrumentation failure')
}

it.each([
  ['synchronous begin throw', failInstrumentation, undefined],
  ['invalid asynchronous begin', async () => failInstrumentation(), undefined],
  [
    'throwing comparison getter',
    () => Object.defineProperty({ fallback: comparison }, 'comparison', { get: failInstrumentation }),
    comparison,
  ],
  [
    'throwing thenable',
    () => ({
      comparison: Object.defineProperty({}, 'then', { get: failInstrumentation }),
      fallback: comparison,
    }),
    comparison,
  ],
  [
    'invalid comparison',
    () => ({ comparison: { ...comparison, messages: -1 }, fallback: comparison }),
    comparison,
  ],
  ['invalid fallback', () => ({ comparison: undefined, fallback: { ...comparison, tools: NaN } }), undefined],
  [
    'throwing fallback getter',
    () => Object.defineProperty({ comparison: undefined }, 'fallback', { get: failInstrumentation }),
    undefined,
  ],
])('records original usage after %s', async (_label, beginSelectedInput, expected) => {
  const generate = vi.fn(provider)
  const record = vi.fn()
  const recordError = vi.fn()
  const model = meteredModel({ generate }, { beginSelectedInput, record, recordError })

  await expect(model.generate(request(), emit)).resolves.toBe(reply)
  expect(generate).toHaveBeenCalledTimes(1)
  expect(record).toHaveBeenCalledTimes(1)
  expect(record.mock.calls[0][0]).toMatchObject({ attempts: [usage], outcome: 'end' })
  expect(record.mock.calls[0][0].inputComparison).toEqual(expected)
  expect(recordError).not.toHaveBeenCalled()
})

it('handles a rejected comparison while the provider is still running', async () => {
  const providerResult = Promise.withResolvers()
  const diagnostics = Promise.withResolvers()
  const record = vi.fn()
  const model = meteredModel(
    { generate: () => providerResult.promise },
    {
      beginSelectedInput: () => ({ comparison: diagnostics.promise, fallback: comparison }),
      record,
      recordError: vi.fn(),
    },
  )

  const issued = model.generate(request(), emit)
  diagnostics.reject(Error('synthetic comparison rejection'))
  await new Promise((resolve) => setImmediate(resolve))
  expect(record).not.toHaveBeenCalled()
  const providerError = Error('synthetic provider failure')
  const failed = expect(issued).rejects.toBe(providerError)
  providerResult.reject(providerError)
  await failed
  expect(record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ outcome: 'failed', inputComparison: comparison }),
  )
})

it.each([[25], [undefined]])(
  'bounds blocked diagnostics after provider settlement with wait %s',
  async (wait) => {
    vi.useFakeTimers()
    try {
      const diagnostics = Promise.withResolvers()
      const providerResult = Promise.withResolvers()
      const abort = new AbortController()
      const record = vi.fn()
      const confirm = vi.fn()
      const generate = vi.fn((r) => {
        r.onUsage({ attempt: 1, usage })
        return providerResult.promise
      })
      const model = meteredModel(
        { generate },
        {
          beginSelectedInput: () => ({ comparison: diagnostics.promise, fallback: comparison, confirm }),
          observationWaitMs: wait,
          record,
          recordError: vi.fn(),
        },
      )

      const issued = model.generate(request(1, abort.signal), emit)
      expect(generate).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1000)
      expect(vi.getTimerCount()).toBe(0)
      providerResult.resolve(reply)
      await vi.advanceTimersByTimeAsync((wait ?? 300) - 1)
      expect(record).not.toHaveBeenCalled()
      abort.abort()
      await vi.advanceTimersByTimeAsync(1)
      await expect(issued).resolves.toBe(reply)
      expect(record).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          outcome: 'end',
          attempts: [usage],
          inputComparison: comparison,
        }),
      )
      expect(confirm).toHaveBeenCalledTimes(1)
      diagnostics.resolve({ ...comparison, messages: 9 })
      await vi.advanceTimersByTimeAsync(1000)
      expect(record).toHaveBeenCalledTimes(1)
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  },
)

it.each([
  ['synchronous', failInstrumentation],
  ['asynchronous', () => Promise.reject(Error('synthetic confirm failure'))],
])('abandons a %s confirmation failure without waiting for cleanup', async (_label, fail) => {
  const record = vi.fn()
  const recordError = vi.fn()
  const abandon = vi.fn(() => new Promise(() => {}))
  const confirm = vi.fn(fail)
  const model = meteredModel(
    { generate: provider },
    {
      beginSelectedInput: () => ({ comparison, confirm, abandon }),
      record,
      recordError,
    },
  )

  await expect(model.generate(request(), emit)).resolves.toBe(reply)
  expect(record).toHaveBeenCalledTimes(1)
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(abandon).toHaveBeenCalledTimes(1)
  expect(recordError).not.toHaveBeenCalled()
})

it('records a stopped physical attempt when the provider aborts and throws synchronously', async () => {
  const abort = new AbortController()
  const stopped = Error('synthetic provider abort')
  const record = vi.fn()
  const confirm = vi.fn()
  const model = meteredModel(
    {
      generate(r) {
        r.onUsage({ attempt: 1, usage })
        abort.abort(stopped)
        r.signal.throwIfAborted()
      },
    },
    { beginSelectedInput: () => ({ comparison, confirm }), record, recordError: vi.fn() },
  )

  await expect(model.generate(request(1, abort.signal), emit)).rejects.toBe(stopped)
  expect(record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ outcome: 'stopped', attempts: [usage], inputComparison: comparison }),
  )
  expect(confirm).toHaveBeenCalledExactlyOnceWith(record.mock.calls[0][0])
})

it('restores the last confirmed baseline after an aborted usage write', async () => {
  const disk = []
  const recordError = vi.fn(async () => failInstrumentation())
  const abandoned = vi.fn(() => Promise.reject(Error('synthetic cleanup failure')))
  const confirm = vi.fn()
  const generate = vi.fn(provider)
  const abort = new AbortController()
  const writeFailure = Error('synthetic ledger abort')
  const writeAttempt = vi.fn(async (receipt) => {
    if (receipt.step === 2) {
      abort.abort(writeFailure)
      abort.signal.throwIfAborted()
    }
    disk.push(JSON.stringify(receipt))
  })
  const reopen = () => {
    let prior = disk.length ? readUsageReceipt(JSON.parse(disk.at(-1))) : undefined
    return meteredModel(
      { generate },
      {
        beginSelectedInput() {
          const current = prior
            ? {
                ...comparison,
                previous: { inputId: prior.inputId, start: prior.start, step: prior.step },
                previousMessages: 1,
                commonMessages: 1,
                instructionsChanged: false,
                toolsChanged: false,
                route: 'unknown',
              }
            : comparison
          return {
            comparison: current,
            confirm(receipt) {
              prior = receipt
              confirm(receipt)
            },
            abandon: abandoned,
          }
        },
        record: writeAttempt,
        recordError,
      },
    )
  }

  await reopen().generate(request(), emit)
  await expect(reopen().generate(request(2, abort.signal), emit)).resolves.toBe(reply)
  expect(recordError).toHaveBeenCalledExactlyOnceWith(
    writeFailure,
    expect.objectContaining({
      step: 2,
      outcome: 'end',
      attempts: [usage],
      inputComparison: expect.objectContaining({
        previous: { inputId: 'synthetic-input', start: 1, step: 1 },
      }),
    }),
  )
  expect(abandoned).toHaveBeenCalledTimes(1)
  expect(confirm.mock.calls.map(([r]) => r.step)).toEqual([1])

  await reopen().generate(request(3), emit)
  expect(confirm.mock.calls.map(([r]) => r.step)).toEqual([1, 3])
  const restored = readUsageReceipt(JSON.parse(disk.at(-1)))
  expect(restored.inputComparison.previous).toEqual({ inputId: 'synthetic-input', start: 1, step: 1 })
  expect(writeAttempt.mock.calls.map(([r]) => r.step)).toEqual([1, 2, 3])
  expect(generate).toHaveBeenCalledTimes(3)
})
