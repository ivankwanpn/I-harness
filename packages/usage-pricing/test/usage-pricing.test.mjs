import { describe, expect, it, vi } from 'vitest'
import { createUsagePricingBreakdown, summarizeUsagePricing } from '@ih-neo/usage-pricing'

const route = { profile: 'primary', protocol: 'deepseek-chat', model: 'example-chat' }
const receipt = (attempts, extras = {}) => ({
  ...route,
  version: 1,
  sessionId: 'work',
  inputId: 'question',
  start: 2,
  step: 2,
  purpose: 'turn',
  outcome: 'end',
  attempts,
  ...extras,
})
const inclusive = (inputTokens, cacheReadTokens, outputTokens, cacheCreationTokens) => ({
  inputTokenSemantics: 'includes-cache',
  inputTokens,
  cacheReadTokens,
  cacheCreationTokens,
  outputTokens,
})
const api = {
  ...route,
  billing: 'api',
  rates: { currency: 'USD', input: 2, output: 4, cacheRead: 0.5, cacheWrite: 'input' },
}
const separateWrite = { ...api, rates: { ...api.rates, cacheWrite: 3 } }

describe('usage pricing', () => {
  it('prices cache hits and misses from an inclusive receipt, including the cold retry', () => {
    const report = summarizeUsagePricing([receipt([inclusive(100, 0, 0), inclusive(1000, 800, 100)])], {
      catalog: [api],
    })
    expect(report).toMatchObject({
      costs: [{ currency: 'USD', amount: 0.0014 }],
      attempts: 2,
      pricedAttempts: 2,
      partialAttempts: 0,
      unpricedAttempts: 0,
      billingAttempts: { api: 2, subscription: 0, unknown: 0 },
      issues: {},
    })
    expect(report.sessions[0].models[0]).toEqual(report.models[0])
    expect(report.models[0]).toMatchObject({ ...route, billing: 'api', pricedAttempts: 2 })
  })

  it('counts ordinary input, cache reads and cache writes exactly once for both input conventions', () => {
    const exclusive = {
      ...inclusive(100, 800, 200, 100),
      inputTokenSemantics: 'excludes-cache',
    }
    const outcomes = [
      receipt([inclusive(1000, 800, 200, 100)], { outcome: 'tools' }),
      receipt([exclusive], { step: 3, outcome: 'failed' }),
      receipt([exclusive], { step: 3, purpose: 'aside', outcome: 'stopped' }),
    ]
    const { costs, pricedAttempts } = summarizeUsagePricing(outcomes, { catalog: [separateWrite] })
    expect(costs).toEqual([{ currency: 'USD', amount: 0.0051 }])
    expect(pricedAttempts).toBe(3)
    expect(summarizeUsagePricing([outcomes[0]], { catalog: [api] }).costs[0].amount).toBe(0.0016)
  })

  it('keeps known components when a separately billed count or a positive-token rate is missing', () => {
    const missingOutputRate = { ...separateWrite, rates: { ...separateWrite.rates, output: undefined } }
    const result = summarizeUsagePricing(
      [receipt([inclusive(1000, 800, 100), inclusive(1000, 800, 100, 0)])],
      { catalog: [missingOutputRate] },
    )
    expect(result).toMatchObject({
      costs: [{ currency: 'USD', amount: 0.0012 }],
      pricedAttempts: 0,
      partialAttempts: 2,
      unpricedAttempts: 0,
      issues: { 'missing-rate': 2, 'missing-usage': 1 },
    })
    const explicitZero = summarizeUsagePricing([receipt([inclusive(100, 100, 0)])], {
      catalog: [missingOutputRate],
    })
    expect(explicitZero).toMatchObject({
      costs: [{ currency: 'USD', amount: 0.00005 }],
      pricedAttempts: 1,
      issues: {},
    })
  })

  it('distinguishes a missing cache split and missing attempt from a measured zero', () => {
    const { costs, issues, pricedAttempts, partialAttempts, unpricedAttempts } = summarizeUsagePricing(
      [receipt([inclusive(100, 0, 0), inclusive(100, undefined, 0), {}, inclusive(0, 0, 0)])],
      { catalog: [api] },
    )
    expect(costs).toEqual([{ currency: 'USD', amount: 0.0002 }])
    expect(issues).toEqual({ 'missing-usage': 2 })
    expect([pricedAttempts, partialAttempts, unpricedAttempts]).toEqual([2, 1, 1])
    expect(summarizeUsagePricing([receipt([{}])], { catalog: [api] }).costs).toEqual([])
    expect(summarizeUsagePricing([receipt([inclusive(0, 0, 0)])], { catalog: [api] }).costs).toEqual([
      { currency: 'USD', amount: 0 },
    ])
  })

  it('preserves additive cache counts when the receipt excludes cache and only prices supported buckets', () => {
    const exclusive = {
      ...inclusive(1000, 800, undefined),
      inputTokenSemantics: 'excludes-cache',
    }
    const result = summarizeUsagePricing([receipt([exclusive])], { catalog: [api] })
    expect(result).toMatchObject({
      costs: [{ currency: 'USD', amount: 0.0024 }],
      partialAttempts: 1,
      issues: { 'missing-usage': 1 },
    })
    const oldReceipt = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800 }
    expect(summarizeUsagePricing([receipt([oldReceipt])], { catalog: [api] })).toMatchObject({
      costs: [{ currency: 'USD', amount: 0.0008 }],
      partialAttempts: 1,
    })
  })

  it('groups by session, exact model route and billing kind while keeping currencies separate', () => {
    const attempt = inclusive(100, 0, 10)
    const result = summarizeUsagePricing(
      [
        receipt([attempt]),
        receipt([attempt], { step: 3 }),
        receipt([attempt], { sessionId: 'other', profile: 'euro' }),
        receipt([attempt], { sessionId: 'other', protocol: 'openai-responses', step: 3 }),
        receipt([attempt], { sessionId: 'other', profile: 'missing', step: 4 }),
      ],
      {
        catalog: [
          api,
          { ...route, billing: 'subscription' },
          { ...api, profile: 'euro', rates: { ...api.rates, currency: 'EUR' } },
        ],
        billingForReceipt: (r) =>
          r.sessionId === 'work' ? (r.step === 3 ? 'subscription' : 'api') : undefined,
      },
    )
    expect(result).toMatchObject({
      costs: [
        { currency: 'EUR', amount: 0.00024 },
        { currency: 'USD', amount: 0.00024 },
      ],
      billingAttempts: { api: 2, subscription: 1, unknown: 2 },
      issues: { 'missing-price': 1, 'unknown-billing': 2 },
      pricedAttempts: 2,
      unpricedAttempts: 3,
    })
    expect(result.sessions.map((s) => [s.sessionId, s.models.length])).toEqual([
      ['work', 2],
      ['other', 3],
    ])
    expect(result.sessions[0].models[1]).toMatchObject({ billing: 'subscription', costs: [] })
  })

  it('uses subscription-specific rates only when supplied and leaves ambiguous historical billing open', () => {
    const attempts = [inclusive(100, 0, 10)]
    const subscription = {
      ...api,
      billing: 'subscription',
      rates: { currency: 'USD', input: 0, output: 0, cacheRead: 'input', cacheWrite: 'input' },
    }
    const catalog = [api, subscription]
    expect(summarizeUsagePricing([receipt(attempts)], { catalog }).costs).toEqual([])
    expect(
      summarizeUsagePricing([receipt(attempts)], { catalog: [api], billingForReceipt: () => 'unknown' })
        .issues,
    ).toEqual({ 'unknown-billing': 1 })
    expect(
      summarizeUsagePricing([receipt(attempts)], { catalog, billingForReceipt: () => 'subscription' }),
    ).toMatchObject({ costs: [{ currency: 'USD', amount: 0 }], pricedAttempts: 1 })
    expect(summarizeUsagePricing([receipt(attempts)], { billingForReceipt: () => 'api' })).toMatchObject({
      issues: { 'missing-price': 1 },
      costs: [],
    })
  })

  it('rejects invalid tariffs and conflicting receipt replays and excludes invalid attempts', () => {
    const first = receipt([
      inclusive(100, 75, 100, 26),
      inclusive(100, -1, 0),
      { ...inclusive(100, 0, 100), measurementValidity: 'invalid' },
      inclusive(100, 0, 0),
    ])
    const result = summarizeUsagePricing([first, structuredClone(first)], { catalog: [api] })
    expect(result).toMatchObject({
      attempts: 4,
      unpricedAttempts: 3,
      issues: { 'invalid-usage': 3 },
      costs: [{ currency: 'USD', amount: 0.0002 }],
    })
    expect(() => summarizeUsagePricing([first, { ...first, outcome: 'failed' }])).toThrow(
      'Conflicting model usage receipts',
    )
    expect(() => summarizeUsagePricing([receipt([])])).toThrow('Invalid model usage receipt')
    expect(() => summarizeUsagePricing([], { catalog: [api, api] })).toThrow('Duplicate')
    expect(() =>
      summarizeUsagePricing([], { catalog: [{ ...api, rates: { currency: 'USD', input: Infinity } }] }),
    ).toThrow('finite nonnegative')
    expect(() => summarizeUsagePricing([], { catalog: [{ ...api, rates: { currency: 'usd' } }] })).toThrow(
      'uppercase currency',
    )
  })

  it('sums decimal catalog rates before rounding the displayed amount', () => {
    const catalog = [
      {
        ...api,
        rates: { currency: 'USD', input: 0.1, output: 0.2, cacheRead: 'input', cacheWrite: 'input' },
      },
    ]
    const attempt = inclusive(1_000_000, undefined, 1_000_000)
    const result = summarizeUsagePricing([receipt([attempt, attempt, attempt])], { catalog })
    expect(result.costs).toEqual([{ currency: 'USD', amount: 0.9 }])
    expect(result.pricedAttempts).toBe(3)
  })
})

describe('optional provider pricing', () => {
  it('adds only the top-level providers array when requested', () => {
    const failed = receipt([inclusive(100, 0, 0)], { outcome: 'failed' })
    const receipts = [failed, { ...failed, contextRetry: 1, outcome: 'end' }]
    const catalog = [api]
    const original = summarizeUsagePricing(receipts, { catalog })
    expect(summarizeUsagePricing(receipts)).not.toHaveProperty('providers')
    expect(original).not.toHaveProperty('providers')
    expect(summarizeUsagePricing(receipts, { catalog, groupByProvider: false })).toStrictEqual(original)
    const { providers, ...rest } = summarizeUsagePricing(receipts, { catalog, groupByProvider: true })
    expect(rest).toStrictEqual(original)
    expect(providers).toMatchObject([{ attempts: 2, pricedAttempts: 2 }])
    expect(summarizeUsagePricing([], { groupByProvider: true }).providers).toEqual([])
  })

  it('counts retries once across models, sessions and billing kinds in one scan', () => {
    const attempt = inclusive(100, 0, 0)
    const first = receipt([attempt, inclusive(100, undefined, 10)])
    const receipts = [
      first,
      structuredClone(first),
      receipt([attempt], { sessionId: 'other', billingKind: 'subscription' }),
      receipt([attempt], { model: 'second', step: 3 }),
      receipt([attempt], { model: 'second', step: 4, billingKind: 'subscription' }),
      receipt([attempt], { model: 'unknown', step: 5 }),
    ]
    const iterate = vi.fn(() => receipts.values())
    const billingForReceipt = vi.fn((r) => (r.model === route.model ? 'api' : undefined))
    const catalog = [
      api,
      { ...api, billing: 'subscription', rates: { ...api.rates, currency: 'EUR', input: 3 } },
      { ...api, model: 'second' },
    ]
    const options = { catalog, billingForReceipt, groupByProvider: true }
    const report = summarizeUsagePricing({ [Symbol.iterator]: iterate }, options)
    expect(iterate).toHaveBeenCalledTimes(1)
    expect(billingForReceipt).toHaveBeenCalledTimes(3)
    expect(report.providers).toStrictEqual([
      {
        profile: route.profile,
        protocol: route.protocol,
        attempts: 6,
        pricedAttempts: 3,
        partialAttempts: 1,
        unpricedAttempts: 2,
        billingAttempts: { api: 3, subscription: 2, unknown: 1 },
        issues: { 'missing-usage': 1, 'missing-price': 1, 'unknown-billing': 1 },
        costs: [
          { currency: 'EUR', amount: 0.0003 },
          { currency: 'USD', amount: 0.00044 },
        ],
      },
    ])
    expect(() => summarizeUsagePricing([first, { ...first, profile: 'other' }], options)).toThrow(
      'Conflicting model usage receipts',
    )
  })

  it('separates identical model names by profile and protocol in first-seen order', () => {
    const attempts = [inclusive(100, 0, 0)]
    const receipts = [
      receipt(attempts),
      receipt(attempts, { step: 3, profile: 'backup' }),
      receipt(attempts, { step: 4, protocol: 'other' }),
      receipt(attempts, { step: 5, profile: undefined, protocol: undefined }),
      receipt(attempts, { step: 6, profile: null, protocol: undefined }),
    ]
    const catalog = [api, { ...api, profile: 'backup', rates: { ...api.rates, input: 0 } }]
    const { providers } = summarizeUsagePricing(receipts, { catalog, groupByProvider: true })
    expect(providers).toMatchObject([
      { profile: 'primary', protocol: route.protocol, costs: [{ currency: 'USD', amount: 0.0002 }] },
      { profile: 'backup', protocol: route.protocol, costs: [{ currency: 'USD', amount: 0 }] },
      { profile: 'primary', protocol: 'other', costs: [], unpricedAttempts: 1 },
      { profile: null, protocol: null, costs: [], unpricedAttempts: 2 },
    ])
  })

  it('retains exact charges even when neither model subtotal can be displayed', () => {
    const tiny = { ...api, rates: { ...api.rates, input: Number.MIN_VALUE } }
    const catalog = [tiny, { ...tiny, model: 'second' }]
    const attempts = [inclusive(300_000, 0, 0)]
    const receipts = [receipt(attempts), receipt(attempts, { step: 3, model: 'second' })]
    const report = summarizeUsagePricing(receipts, { catalog, groupByProvider: true })
    expect(report.models.map((model) => model.costs)).toEqual([[], []])
    expect(report.providers[0]).toMatchObject({
      costs: [{ currency: 'USD', amount: Number.MIN_VALUE }],
      unpricedAttempts: 2,
      issues: { 'amount-out-of-range': 2 },
    })
  })
})

describe('filterable pricing breakdown', () => {
  it('visits each pricing group once per filter without pricing any receipts again', () => {
    const catalog = Array.from({ length: 5 }, (_, i) => ({ ...api, model: 'm' + i }))
    let priced = 0
    const builder = createUsagePricingBreakdown({
      catalog,
      billingForReceipt() {
        priced++
        return 'api'
      },
    })
    const attempts = [inclusive(100, 0, 10)]
    for (let i = 0; i < 2_000; i++) {
      const sessionId = 's' + (i % 4)
      const model = catalog[Math.floor(i / 4) % 5].model
      const day = 'day' + (Math.floor(i / 20) % 10)
      builder.add(receipt(attempts, { sessionId, model, step: i + 2 }), day)
    }
    const read = builder.finish()
    let visits = 0
    const include = (b) => {
      visits++
      return b.day === 'day1'
    }
    expect(read(include).attempts).toBe(200)
    expect(visits).toBe(4 * 5 * 10)
    expect(read().attempts).toBe(2_000)
    expect(priced).toBe(2_000)
  })

  it('matches direct summaries for mixed billing, retries, missing routes and filtered group order', () => {
    const full = inclusive(100, 0, 10)
    const partial = inclusive(100, undefined, 10)
    const catalog = [
      api,
      { ...api, billing: 'subscription', rates: { ...api.rates, currency: 'EUR' } },
      { ...api, model: 'second' },
      { ...api, profile: 'other' },
      { ...api, protocol: 'other' },
    ]
    const options = { catalog, billingForReceipt: (r) => (r.step === 6 ? 'unknown' : 'api') }
    const rows = [
      [receipt([full, partial]), 'a'],
      [receipt([full], { step: 3, billingKind: 'subscription' }), 'a'],
      [receipt([full], { sessionId: 'two' }), 'b'],
      [receipt([full], { step: 4, model: 'second', billingKind: 'subscription' }), 'b'],
      [receipt([{}, full], { step: 5, profile: 'other' }), 'a'],
      [receipt([full], { step: 6 }), 'a'],
      [receipt([full], { step: 7, protocol: 'other' }), 'a'],
      [receipt([full], { step: 8 }), 'b'],
      [receipt([full], { step: 9, model: 'second' }), 'a'],
      [receipt([inclusive(2, 3, 0)], { step: 10 }), 'a'],
      [receipt([full], { step: 11, profile: undefined, protocol: undefined, model: undefined }), null],
    ]
    const builder = createUsagePricingBreakdown(options)
    for (const [r, day] of rows) builder.add(r, day)
    const read = builder.finish()
    const direct = (selected) =>
      summarizeUsagePricing(
        selected.map(([r]) => r),
        { ...options, groupByProvider: true },
      )
    expect(read()).toStrictEqual(direct(rows))
    for (const include of [
      (b) => b.day === 'b',
      (b) => b.day === null,
      (b) => b.sessionId === 'work' && b.profile === 'primary' && b.protocol === route.protocol,
      (b) => b.model === 'second',
      () => false,
    ]) {
      const selected = rows.filter(([r, day]) => include({ ...r, day }))
      expect(read(include)).toStrictEqual(direct(selected))
    }
    const visit = vi.fn(() => true)
    expect(read(visit)).toStrictEqual(direct(rows))
    expect(visit).toHaveBeenCalledTimes(10)
    expect(visit).toHaveBeenLastCalledWith({
      sessionId: 'work',
      profile: null,
      protocol: null,
      model: null,
      day: null,
    })
  })

  it('deduplicates before grouping, rejects conflicts and seals the builder on finish', () => {
    const r = receipt([inclusive(10, 0, 0)])
    const billingForReceipt = vi.fn(() => 'api')
    const builder = createUsagePricingBreakdown({ catalog: [api], billingForReceipt })
    builder.add(r, 'first')
    builder.add(structuredClone(r), 'later')
    expect(() => builder.add({ ...r, billingKind: 'subscription' }, 'later')).toThrow('Conflicting')
    expect(() => builder.add({ ...r, attempts: [{}] }, 'first')).toThrow('Conflicting')
    builder.add({ ...r, contextRetry: 1 }, 'later')
    builder.add({ ...r, sessionId: 'two' }, 'first')
    const read = builder.finish()
    expect(builder.finish()).toBe(read)
    expect(() => builder.add(r, 'first')).toThrow('finished')
    expect(read().attempts).toBe(3)
    expect(read((b) => b.day === 'later').attempts).toBe(1)
    expect(billingForReceipt).toHaveBeenCalledTimes(3)
    expect(createUsagePricingBreakdown().finish()()).toStrictEqual(
      summarizeUsagePricing([], { groupByProvider: true }),
    )
  })

  it.each(['add', 'finish'])('rejects reentrant %s while pricing the outer receipt once', (method) => {
    const r = receipt([inclusive(100, 0, 10)])
    const catalog = [api]
    const billingForReceipt = vi
      .fn(() => 'api')
      .mockImplementationOnce((current) => {
        const nested = method === 'add' ? () => builder.add(current, 'nested') : () => builder.finish()
        expect(nested).toThrow(/reentrant/i)
        return 'api'
      })
    const builder = createUsagePricingBreakdown({ catalog, billingForReceipt })
    builder.add(r, 'outer')
    builder.add(r, 'replay')
    const read = builder.finish()
    const expected = summarizeUsagePricing([r], { catalog, groupByProvider: true })
    expect(read()).toStrictEqual(expected)
    expect(read((b) => b.day === 'outer')).toStrictEqual(expected)
    expect(billingForReceipt).toHaveBeenCalledTimes(1)
  })

  it('allows retry after a billing callback throws without losing or duplicating charges', () => {
    const first = receipt([inclusive(100, 0, 10)])
    const next = receipt([inclusive(200, 0, 20)], { step: 3 })
    const catalog = [api]
    const failure = new Error('Billing lookup failed')
    const billingForReceipt = vi.fn(() => 'api')
    const builder = createUsagePricingBreakdown({ catalog, billingForReceipt })
    builder.add(first, 'first')
    billingForReceipt.mockImplementationOnce(() => {
      throw failure
    })
    expect(() => builder.add(next, 'failed')).toThrow(failure)
    builder.add(next, 'retry')
    builder.add(next, 'replay')
    const read = builder.finish()
    expect(read()).toStrictEqual(summarizeUsagePricing([first, next], { catalog, groupByProvider: true }))
    expect(read((b) => b.day === 'retry').attempts).toBe(1)
    expect(billingForReceipt).toHaveBeenCalledTimes(3)
  })

  it('compiles once and isolates cached totals from inputs, filters and previous results', () => {
    const inputRate = vi.fn(() => 2)
    const rates = Object.defineProperty({ ...api.rates }, 'input', { get: inputRate })
    const r = receipt([inclusive(100, 0, 0), {}])
    const expected = summarizeUsagePricing([r], { catalog: [api], groupByProvider: true })
    const builder = createUsagePricingBreakdown({ catalog: [{ ...api, rates }] })
    expect(inputRate).toHaveBeenCalledTimes(1)
    inputRate.mockReturnValue(100)
    builder.add(r, null)
    r.attempts[0].inputTokens = 0
    r.profile = 'changed'
    const read = builder.finish()
    const first = read((bucket) => {
      expect(Object.isFrozen(bucket)).toBe(true)
      expect(bucket).toStrictEqual({ sessionId: 'work', ...route, day: null })
      expect(Reflect.set(bucket, 'day', 'changed')).toBe(false)
      return true
    })
    expect(first).toStrictEqual(expected)
    first.costs[0].amount = 0
    first.sessions[0].models[0].billingAttempts.api = 0
    first.providers[0].issues['missing-usage'] = 0
    first.models.length = 0
    expect(read((b) => b.day === null)).toStrictEqual(expected)
    expect(inputRate).toHaveBeenCalledTimes(1)
  })

  it('merges exact units across days before rounding, even for hidden or overflowing amounts', () => {
    const tiny = { ...api, rates: { ...api.rates, input: Number.MIN_VALUE } }
    const huge = {
      ...api,
      model: 'huge',
      rates: { ...api.rates, input: Number.MAX_VALUE, currency: 'EUR' },
    }
    const catalog = [tiny, huge]
    const builder = createUsagePricingBreakdown({ catalog })
    const rows = [
      receipt([inclusive(300_000, 0, 0)]),
      receipt([inclusive(1_000_000, 0, 0)], { model: 'huge', step: 3 }),
    ]
    const next = rows.map((r) => ({ ...r, step: r.step + 2 }))
    for (const r of rows) builder.add(r, 'a')
    for (const r of next) builder.add(r, 'b')
    const read = builder.finish()
    const expected = summarizeUsagePricing([...rows, ...next], { catalog, groupByProvider: true })
    expect(read()).toStrictEqual(expected)
    expect(read().costs).toEqual([{ currency: 'USD', amount: Number.MIN_VALUE }])
    expect(read((b) => b.day === 'a').costs).toEqual([{ currency: 'EUR', amount: Number.MAX_VALUE }])
  })
})
