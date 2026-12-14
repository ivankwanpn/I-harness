import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { modelInput } from '@ih-neo/contracts'
import { createUsageSummary, meteredModel, readUsageReceipt, usageId } from '@ih-neo/model-usage'

const request = Object.freeze({
  sessionId: 'session',
  inputId: 'input',
  start: 2,
  step: 3,
  instructions: 'Synthetic instructions',
  messages: [{ role: 'user', content: 'Synthetic request' }],
  tools: [],
  continuation: Object.freeze({ handle: 'synthetic' }),
  signal: new AbortController().signal,
})
const reply = { type: 'end' }
const usage = { inputTokens: 12, outputTokens: 3, cacheReadTokens: 4, inputTokenSemantics: 'includes-cache' }
const legacy = {
  version: 1,
  sessionId: request.sessionId,
  inputId: request.inputId,
  start: request.start,
  step: request.step,
  purpose: 'turn',
  outcome: 'end',
  model: 'subscription-model',
  protocol: 'subscription-protocol',
  profile: 'subscription-profile',
  attempts: [usage],
}
const route = { model: legacy.model, protocol: legacy.protocol, profile: legacy.profile }
const emit = () => {}
const cacheKey = (input) => createHash('sha256').update(JSON.stringify(input)).digest('hex')

function generate(r) {
  r.onUsage({ attempt: 1, usage })
  return Promise.resolve(reply)
}

it.each(['prepared', 'direct'])(
  'records host proof for a %s call without changing its input',
  async (mode) => {
    const seen = []
    const calls = vi.fn((r) => {
      const input = modelInput(r)
      seen.push({ input, cacheKey: cacheKey(input) })
      expect(r).toStrictEqual({ ...request, onUsage: expect.any(Function) })
      expect(r.messages).toBe(request.messages)
      expect(r.continuation).toBe(request.continuation)
      return generate(r)
    })
    const provider = {
      generate: calls,
      async prepare(r) {
        return { measurement: { coverage: 'unknown' }, generate: () => calls(r) }
      },
    }

    for (const hint of [{}, { billingKind: 'subscription' }]) {
      const record = vi.fn()
      const recordError = vi.fn()
      const compareSelectedInput = vi.fn()
      const model = meteredModel(provider, { ...route, ...hint, record, recordError, compareSelectedInput })
      const issued = mode === 'prepared' ? await model.prepare(request) : model
      expect(record).not.toHaveBeenCalled()
      expect(compareSelectedInput).not.toHaveBeenCalled()

      const result = mode === 'prepared' ? issued.generate(emit) : issued.generate(request, emit)
      await expect(result).resolves.toBe(reply)
      expect(compareSelectedInput).toHaveBeenCalledExactlyOnceWith(request)
      expect(compareSelectedInput.mock.calls[0][0]).toBe(request)
      expect(record).toHaveBeenCalledExactlyOnceWith({ ...legacy, ...hint })
      expect(Object.hasOwn(record.mock.calls[0][0], 'billingKind')).toBe('billingKind' in hint)
      expect(recordError).not.toHaveBeenCalled()
    }

    const input = modelInput(request)
    const expected = { input, cacheKey: cacheKey(input) }
    expect(calls).toHaveBeenCalledTimes(2)
    expect(seen).toStrictEqual([expected, expected])
  },
)

it.each(['end', 'failed'])(
  'keeps issue-time proof and the %s result when writing a retried call fails',
  async (outcome) => {
    const providerError = Error('synthetic provider error')
    const writeError = Error('synthetic usage write error')
    const provider = vi.fn(async (r) => {
      r.onUsage({ attempt: 1, usage })
      await Promise.resolve()
      r.onUsage({ attempt: 2 })
      r.onUsage({ attempt: 2, usage: { outputTokens: 1 } })
      if (outcome === 'failed') throw providerError
      return reply
    })
    const record = vi.fn().mockRejectedValue(writeError)
    const recordError = vi.fn().mockRejectedValue(Error('synthetic logging error'))
    const options = { ...route, billingKind: 'subscription', record, recordError }
    const issued = meteredModel({ generate: provider }, options).generate(request, emit)
    expect(provider).toHaveBeenCalledTimes(1)
    delete options.billingKind

    if (outcome === 'failed') await expect(issued).rejects.toBe(providerError)
    else await expect(issued).resolves.toBe(reply)
    const receipt = {
      ...legacy,
      billingKind: 'subscription',
      outcome,
      attempts: [usage, { outputTokens: 1 }],
    }
    expect(record).toHaveBeenCalledExactlyOnceWith(receipt)
    expect(recordError).toHaveBeenCalledExactlyOnceWith(writeError, receipt)
    expect(provider).toHaveBeenCalledTimes(1)
  },
)

it('preserves a legacy v1 receipt and round-trips a marked receipt with the same usage identity and token totals', () => {
  const legacyJson = JSON.stringify(legacy)
  const older = readUsageReceipt(JSON.parse(legacyJson))
  const marked = readUsageReceipt(JSON.parse(JSON.stringify({ ...legacy, billingKind: 'subscription' })))

  expect(older).toStrictEqual(legacy)
  expect(JSON.stringify(older)).toBe(legacyJson)
  expect(marked).toStrictEqual({ ...legacy, billingKind: 'subscription' })
  expect(usageId(marked)).toBe(usageId(older))

  const olderSummary = createUsageSummary()
  olderSummary.add(older)
  const markedSummary = createUsageSummary()
  markedSummary.add(marked)
  expect(markedSummary.snapshot()).toStrictEqual(olderSummary.snapshot())
  expect(markedSummary.snapshot()).toMatchObject({ steps: 1, attempts: 1, totalTokens: 15 })
})

it.each([
  'api',
  'paid-api',
  'unknown',
  'Subscription',
  'subscription ',
  null,
  undefined,
  true,
  ['subscription'],
])(
  'drops an unsupported billing value (%j) from both stored receipts and host options',
  async (billingKind) => {
    expect(readUsageReceipt({ ...legacy, billingKind })).toStrictEqual(legacy)
    const record = vi.fn()
    const model = meteredModel({ generate }, { ...route, record, recordError: vi.fn(), billingKind })

    await expect(model.generate(request, emit)).resolves.toBe(reply)
    expect(record).toHaveBeenCalledExactlyOnceWith(legacy)
  },
)

it('ignores billing-kind accessors, inherited markers, and failed property inspection', async () => {
  const readMarker = vi.fn(() => {
    throw Error('synthetic billing getter failure')
  })
  const sources = [
    (source) => Object.create({ billingKind: 'subscription' }, Object.getOwnPropertyDescriptors(source)),
    (source) => Object.defineProperty(source, 'billingKind', { get: readMarker }),
    (source) =>
      new Proxy(source, {
        getOwnPropertyDescriptor(target, key) {
          if (key === 'billingKind') throw Error('synthetic billing descriptor failure')
          return Reflect.getOwnPropertyDescriptor(target, key)
        },
      }),
  ]

  for (const withUntrustedHint of sources) {
    expect(readUsageReceipt(withUntrustedHint({ ...legacy }))).toStrictEqual(legacy)
    const record = vi.fn()
    const recordError = vi.fn()
    const provider = vi.fn(generate)
    const model = meteredModel({ generate: provider }, withUntrustedHint({ ...route, record, recordError }))

    await expect(model.generate(request, emit)).resolves.toBe(reply)
    expect(provider).toHaveBeenCalledTimes(1)
    expect(record).toHaveBeenCalledExactlyOnceWith(legacy)
    expect(recordError).not.toHaveBeenCalled()
  }
  expect(readMarker).not.toHaveBeenCalled()
})
