import { it, expect } from 'vitest'
import { createReceiptPricer, summarizeUsagePricing } from '@ih-neo/usage-pricing'

it('matches independent disjoint-token arithmetic for inclusive and exclusive reports over zero, equal, cheaper and higher read/write rates', () => {
  let verified = 0
  for (const readRate of [0, 1, 5, 8])
    for (const writeRate of [0, 'input', 9]) {
      const route = { model: 'synthetic', protocol: 'test' },
        rates = { currency: 'HKD', input: 5, cacheRead: readRate, cacheWrite: writeRate, output: 7 }
      const catalog = [{ ...route, billing: 'api', rates }],
        price = createReceiptPricer({ catalog }),
        batch = []
      let sum = 0
      for (const semantics of ['includes-cache', 'excludes-cache'])
        for (const input of [0, 13])
          for (const read of [0, 211])
            for (const write of [0, 67])
              for (const output of [0, 49]) {
                const costUnits =
                  input * 5 + read * readRate + write * (writeRate === 'input' ? 5 : writeRate) + output * 7
                const receipt = {
                  ...route,
                  version: 1,
                  sessionId: 's',
                  inputId: 'x' + verified,
                  start: 1,
                  step: 1,
                  purpose: 'turn',
                  outcome: 'end',
                  attempts: [
                    {
                      inputTokenSemantics: semantics,
                      inputTokens: semantics === 'includes-cache' ? input + read + write : input,
                      cacheReadTokens: read,
                      cacheCreationTokens: write,
                      outputTokens: output,
                    },
                  ],
                }
                const detail = price(receipt)
                expect(detail.state).toBe('complete')
                expect(detail.cost).toBe(costUnits / 1e6)
                expect(detail.cacheReadDifference).toBe(Number(BigInt(5 - readRate) * BigInt(read)) / 1e6)
                expect(detail.attempts[0].components.map((c) => c.tokens)).toEqual([
                  input,
                  read,
                  write,
                  output,
                ])
                batch.push(receipt)
                sum += costUnits
                verified++
              }
      expect(summarizeUsagePricing(batch, { catalog }).costs).toEqual([
        { currency: 'HKD', amount: sum / 1e6 },
      ])
    }
  expect(verified).toBe(384)
})

it('keeps aggregate and detailed coverage equal on the finite, subnormal, and overflow boundaries', () => {
  for (const [rate, count] of [
    [Number.MIN_VALUE, 1],
    [Number.MIN_VALUE, 600000],
    [Number.MIN_VALUE, 1000000],
    [Number.MAX_VALUE, 999999],
    [Number.MAX_VALUE, 1000000],
    [Number.MAX_VALUE, 1000001],
    [5, Number.MAX_SAFE_INTEGER],
  ]) {
    const route = { model: 'edge', protocol: 'test' },
      catalog = [
        {
          ...route,
          billing: 'api',
          rates: { currency: 'USD', input: 0, output: rate, cacheRead: 0, cacheWrite: 0 },
        },
      ]
    const r = {
      ...route,
      version: 1,
      sessionId: 's',
      inputId: 'e',
      purpose: 'turn',
      outcome: 'end',
      start: 1,
      step: 1,
      attempts: [{ inputTokenSemantics: 'includes-cache', inputTokens: 0, outputTokens: count }],
    }
    const d = createReceiptPricer({ catalog })(r),
      s = summarizeUsagePricing([r], { catalog })
    expect(s.costs[0]?.amount ?? null).toBe(d.cost)
    expect(s.pricedAttempts).toBe(d.pricedAttempts)
    expect(s.unpricedAttempts).toBe(d.unpricedAttempts)
    if (d.cost === null) expect(s.issues['amount-out-of-range']).toBe(1)
  }
})
