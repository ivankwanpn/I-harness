import { describe, expect, it } from 'vitest'
import { createReceiptPricer, summarizeUsagePricing } from '@ih-neo/usage-pricing'

const route = { protocol: 'example-protocol', model: 'example-model' }
const api = {
  ...route,
  billing: 'api',
  rates: { currency: 'USD', input: 2, cacheRead: 0.5, cacheWrite: 'input', output: 4 },
}
const receipt = (attempts, overrides = {}) => ({
  ...route,
  version: 1,
  sessionId: 'session',
  inputId: 'input',
  start: 1,
  step: 1,
  purpose: 'turn',
  outcome: 'failed',
  attempts,
  ...overrides,
})
const usage = (inputTokens, cacheReadTokens, cacheCreationTokens, outputTokens) => ({
  inputTokenSemantics: 'includes-cache',
  inputTokens,
  cacheReadTokens,
  cacheCreationTokens,
  outputTokens,
})
const component = (kind, tokens, rate, amount) => ({ kind, tokens, rate, amount })

describe('independent receipt pricing', () => {
  it('returns the exact public shape for a receipt with multiple retries', () => {
    const price = createReceiptPricer({ catalog: [api] })
    const request = receipt([usage(100, 0, undefined, 0), usage(1000, 800, 100, 100)])
    expect(price(request)).toEqual({
      billing: 'api',
      currency: 'USD',
      state: 'complete',
      cost: 0.0014,
      cacheReadDifference: 0.0012,
      attempts: [
        {
          attempt: 1,
          state: 'complete',
          cost: 0.0002,
          cacheReadDifference: 0,
          components: [
            { ...component('input', 100, 2, 0.0002), combined: ['cacheWrite'] },
            component('cacheRead', 0, 0.5, 0),
            component('cacheWrite', null, 2, null),
            component('output', 0, 4, 0),
          ],
          issues: [],
        },
        {
          attempt: 2,
          state: 'complete',
          cost: 0.0012,
          cacheReadDifference: 0.0012,
          components: [
            component('input', 100, 2, 0.0002),
            component('cacheRead', 800, 0.5, 0.0004),
            component('cacheWrite', 100, 2, 0.0002),
            component('output', 100, 4, 0.0004),
          ],
          issues: [],
        },
      ],
      pricedAttempts: 2,
      partialAttempts: 0,
      unpricedAttempts: 0,
    })
    expect(price(request).cost).toBe(0.0014)
    expect(price(receipt([usage(0, 0, 0, 0)])).cost).toBe(0)
  })

  it('compiles the catalog at construction and applies it independently across a page', () => {
    const entry = { ...api, rates: { ...api.rates } }
    const catalog = [entry]
    const price = createReceiptPricer({ catalog })
    entry.rates.input = 900
    catalog.length = 0
    expect(
      [receipt([usage(1_000_000, 0, 0, 0)]), receipt([usage(2_000_000, 0, 0, 0)])]
        .map(price)
        .map(({ cost }) => cost),
    ).toEqual([2, 4])
    expect(() => createReceiptPricer({ catalog: [api, api] })).toThrow('Duplicate')
    expect(() => price(receipt([]))).toThrow('Invalid model usage receipt')
  })

  it('keeps missing, explicit zero, inferred zero, and known partial subtotals distinct', () => {
    const catalog = [{ ...api, rates: { ...api.rates, output: undefined } }]
    const request = receipt([
      {},
      usage(100, undefined, undefined, 0),
      usage(0, 0, 0, 0),
      usage(100, 100, undefined, 1),
      usage(0, undefined, undefined, 0),
    ])
    const result = createReceiptPricer({ catalog })(request)
    expect(result).toMatchObject({
      state: 'partial',
      cost: 0.00005,
      cacheReadDifference: null,
      pricedAttempts: 2,
      partialAttempts: 2,
      unpricedAttempts: 1,
    })
    expect(
      result.attempts.map(({ state, cost, issues, cacheReadDifference }) => [
        state,
        cost,
        issues,
        cacheReadDifference,
      ]),
    ).toEqual([
      ['unpriced', null, ['missing-usage'], null],
      ['partial', 0, ['missing-usage'], null],
      ['complete', 0, [], 0],
      ['partial', 0.00005, ['missing-rate'], 0.00015],
      ['complete', 0, [], null],
    ])
    expect(result.attempts[1].components[1]).toEqual(component('cacheRead', null, 0.5, null))
    expect(result.attempts[1].components[3]).toEqual(component('output', 0, null, 0))
    expect(result.attempts[3].components[2]).toEqual(component('cacheWrite', 0, 2, 0))
    expect(createReceiptPricer({ catalog })(receipt([usage(100, undefined, undefined, 0)]))).toMatchObject({
      state: 'partial',
      cost: 0,
      pricedAttempts: 0,
    })
  })

  it('prices an observed attempt at explicit zero rates while leaving empty attempts unpriced', () => {
    const catalog = [
      {
        ...api,
        rates: { currency: 'USD', input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    ]
    const price = createReceiptPricer({ catalog })
    const result = price(receipt([{}, { outputTokens: 1 }]))
    expect(result).toMatchObject({
      state: 'partial',
      cost: 0,
      pricedAttempts: 1,
      unpricedAttempts: 1,
      attempts: [
        { state: 'unpriced', cost: null, issues: ['missing-usage'] },
        { state: 'complete', cost: 0, issues: [] },
      ],
    })
    expect(result.attempts[1].components[0]).toEqual(component('input', null, 0, 0))
  })

  it('counts combined-rate buckets once and shows known disjoint counts under either input convention', () => {
    const catalog = [{ ...api, rates: { ...api.rates, cacheRead: 2 } }]
    const price = createReceiptPricer({ catalog })
    const request = receipt([
      usage(1_000_000, undefined, undefined, 0),
      usage(1_000_000, 400_000, undefined, 0),
      usage(1_000_000, 400_000, 100_000, 0),
      { ...usage(500_000, 400_000, 100_000, 0), inputTokenSemantics: 'excludes-cache' },
    ])
    const result = price(request)
    expect(result.attempts.map(({ cost }) => cost)).toEqual([2, 2, 2, 2])
    expect(result.attempts[0].components).toEqual([
      { ...component('input', 1_000_000, 2, 2), combined: ['cacheRead', 'cacheWrite'] },
      component('cacheRead', null, 2, null),
      component('cacheWrite', null, 2, null),
      component('output', 0, 4, 0),
    ])
    expect(result.attempts[1].components.slice(0, 2)).toEqual([
      { ...component('input', 600_000, 2, 1.2), combined: ['cacheWrite'] },
      component('cacheRead', 400_000, 2, 0.8),
    ])
    expect(result.attempts[2].components).toEqual([
      component('input', 500_000, 2, 1),
      component('cacheRead', 400_000, 2, 0.8),
      component('cacheWrite', 100_000, 2, 0.2),
      component('output', 0, 4, 0),
    ])
    expect(result.attempts[3].components).toEqual(result.attempts[2].components)
    expect(result.cost).toBe(8)
    expect(summarizeUsagePricing([request], { catalog }).costs).toEqual([{ currency: 'USD', amount: 8 }])
  })

  it('excludes invalid measurements and unsafe count partitions in both APIs', () => {
    const config = { catalog: [api] }
    const price = createReceiptPricer(config)
    const invalid = [
      usage(2, 2, 1, 0),
      usage(10, Infinity, 0, 0),
      usage(10, -1, 0, 0),
      usage(10, 0.5, 0, 0),
      { ...usage(10, 5, 0, 0), measurementValidity: 'invalid' },
      { ...usage(Number.MAX_SAFE_INTEGER, 1, 0, 0), inputTokenSemantics: 'excludes-cache' },
    ]
    const result = price(receipt(invalid))
    expect(result).toMatchObject({
      state: 'invalid',
      cost: null,
      cacheReadDifference: null,
      unpricedAttempts: invalid.length,
    })
    for (const attempt of result.attempts) {
      expect(attempt).toMatchObject({ state: 'invalid', cost: null, issues: ['invalid-usage'] })
      expect(attempt.components.every(({ tokens, amount }) => tokens === null && amount === null)).toBe(true)
    }
    const mixed = receipt([...invalid, usage(100, 0, 0, 0)])
    expect(price(mixed)).toMatchObject({
      state: 'partial',
      cost: 0.0002,
      cacheReadDifference: null,
      pricedAttempts: 1,
    })
    expect(summarizeUsagePricing([mixed], config)).toMatchObject({
      costs: [{ currency: 'USD', amount: 0.0002 }],
      issues: { 'invalid-usage': invalid.length },
    })
  })

  it('preserves recorded subscriptions against contradictory catalog and override choices', () => {
    const request = receipt([usage(1_000_000, 500_000, 0, 0)], { billingKind: 'subscription' })
    const historical = receipt(request.attempts, { step: 2 })
    const options = { catalog: [api], billingForReceipt: () => 'api' }
    expect(createReceiptPricer({ catalog: [api] })(request)).toMatchObject({
      billing: 'subscription',
      currency: null,
      state: 'unpriced',
      cost: null,
      cacheReadDifference: null,
    })
    expect(createReceiptPricer(options)(request).attempts[0].issues).toEqual(['missing-price'])
    expect(createReceiptPricer(options)(historical)).toMatchObject({
      billing: 'api',
      cost: 1.25,
      cacheReadDifference: 0.75,
    })
    expect(summarizeUsagePricing([request, historical], options)).toMatchObject({
      billingAttempts: { api: 1, subscription: 1, unknown: 0 },
      costs: [{ currency: 'USD', amount: 1.25 }],
    })
    const subscription = {
      ...api,
      billing: 'subscription',
      rates: { ...api.rates, currency: 'EUR', input: 1 },
    }
    const tariffs = { ...options, catalog: [api, subscription] }
    expect(createReceiptPricer(tariffs)(request)).toMatchObject({
      billing: 'subscription',
      currency: 'EUR',
      state: 'complete',
      cost: 0.75,
      cacheReadDifference: null,
    })
    expect(summarizeUsagePricing([request], tariffs).costs).toEqual([{ currency: 'EUR', amount: 0.75 }])
    expect(() => summarizeUsagePricing([request, receipt(request.attempts)], tariffs)).toThrow('Conflicting')
    expect(createReceiptPricer()(historical)).toMatchObject({
      billing: 'unknown',
      currency: null,
      state: 'unpriced',
      cost: null,
      cacheReadDifference: null,
    })
  })

  it('computes signed read-rate differences only from measured reads and supplied rates', () => {
    const tariff = { ...api, rates: { ...api.rates, cacheRead: 5 } }
    const options = { catalog: [tariff] }
    const onSurcharge = createReceiptPricer(options)
    const measured = usage(1_000_000, 400_000, 0, undefined)
    const request = receipt([measured, usage(10, 0, 0, 0)])
    expect(onSurcharge(request)).toMatchObject({
      state: 'partial',
      cost: 3.20002,
      cacheReadDifference: -1.2,
      attempts: [{ cacheReadDifference: -1.2 }, { cacheReadDifference: 0 }],
    })
    expect(onSurcharge(receipt([measured, usage(0, undefined, 0, 0)]))).toMatchObject({
      cacheReadDifference: null,
      attempts: [{ cacheReadDifference: -1.2 }, { cacheReadDifference: null }],
    })
    const withoutReadRate = { ...api, rates: { ...api.rates, cacheRead: undefined } }
    expect(createReceiptPricer({ catalog: [withoutReadRate] })(request).cacheReadDifference).toBeNull()
  })

  it('sums large and fractional charges before conversion and agrees with aggregate pricing', () => {
    const catalog = [{ ...api, rates: { ...api.rates, input: 0.1, output: 0.2, cacheRead: 0.03 } }]
    const options = { catalog }
    const oneMillion = usage(1_000_000, 0, 0, 1_000_000)
    const small = receipt([oneMillion, oneMillion, oneMillion])
    const large = receipt([usage(Number.MAX_SAFE_INTEGER, 1, 0, 1_000_000)], { step: 2 })
    const price = createReceiptPricer(options)
    const details = [small, large].map(price)
    expect(details.map(({ cost }) => cost)).toEqual([0.9, Number('900719925.67409903')])
    expect(details[0].attempts.map(({ cost }) => cost)).toEqual([0.3, 0.3, 0.3])
    expect(details[1].cacheReadDifference).toBe(0.00000007)
    const aggregate = summarizeUsagePricing([small, large], options)
    expect(aggregate.costs).toEqual([{ currency: 'USD', amount: Number('900719926.57409903') }])
    expect(aggregate.pricedAttempts).toBe(4)
    expect(summarizeUsagePricing([large], options).costs[0].amount).toBe(details[1].cost)
  })

  it('keeps out-of-range amounts local and aggregates exact values below the display range', () => {
    const huge = { ...api, rates: { ...api.rates, input: Number.MAX_VALUE } }
    const tiny = { ...api, rates: { ...api.rates, input: Number.MIN_VALUE } }
    const unit = usage(1_000_000, 0, 0, 0)
    const overflow = receipt([unit, unit])
    const euro = { ...api, profile: 'euro', rates: { ...api.rates, currency: 'EUR' } }
    const euroRequest = receipt([unit], { step: 2, profile: 'euro' })
    const hugeOptions = { catalog: [huge, euro] }
    expect(createReceiptPricer(hugeOptions)(overflow)).toMatchObject({
      state: 'unpriced',
      cost: null,
      pricedAttempts: 2,
      unpricedAttempts: 0,
      attempts: [{ cost: Number.MAX_VALUE }, { cost: Number.MAX_VALUE }],
    })
    expect(summarizeUsagePricing([overflow, euroRequest], hugeOptions).costs).toEqual([
      { currency: 'EUR', amount: 2 },
    ])
    expect(createReceiptPricer(hugeOptions)(receipt([usage(2_000_000, 0, 0, 0)]))).toMatchObject({
      state: 'unpriced',
      cost: null,
      unpricedAttempts: 1,
      attempts: [{ state: 'unpriced', cost: null, issues: ['amount-out-of-range'] }],
    })

    const tinyOptions = { catalog: [tiny] }
    const belowRange = usage(100_000, 0, 0, 0)
    const tinyReceipt = receipt([belowRange])
    expect(createReceiptPricer(tinyOptions)(tinyReceipt)).toMatchObject({
      state: 'unpriced',
      cost: null,
      unpricedAttempts: 1,
    })
    expect(summarizeUsagePricing([tinyReceipt], tinyOptions).costs).toEqual([])
    const recovered = receipt(Array.from({ length: 10 }, () => belowRange))
    expect(createReceiptPricer(tinyOptions)(recovered)).toMatchObject({
      state: 'partial',
      cost: Number.MIN_VALUE,
      unpricedAttempts: 10,
    })
    expect(summarizeUsagePricing([recovered], tinyOptions).costs).toEqual([
      { currency: 'USD', amount: Number.MIN_VALUE },
    ])

    const tinyByComponent = { catalog: [{ ...tiny, rates: { ...tiny.rates, output: Number.MIN_VALUE } }] }
    const split = receipt([usage(300_000, 0, 0, 300_000)])
    expect(createReceiptPricer(tinyByComponent)(split)).toMatchObject({
      state: 'complete',
      cost: Number.MIN_VALUE,
      attempts: [
        {
          cost: Number.MIN_VALUE,
          components: [{ amount: null }, { amount: 0 }, { amount: 0 }, { amount: null }],
        },
      ],
    })
  })
})
