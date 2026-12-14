import { describe, expect, it, vi } from 'vitest'
import { getPublicApiTariffScenarios } from '../src/public-tariffs.ts'

const reference = {
  provider: 'DeepSeek',
  sourceUrl: 'https://api-docs.deepseek.com/quick_start/pricing/',
  checkedOn: '2026-12-06',
  peakWindowUtc: '01:00–04:00 and 06:00–10:00 UTC, Monday through Friday, excluding Chinese public holidays',
}
const usd = { currency: 'USD', cacheWrite: 'input' }

describe('DeepSeek public API tariff scenarios', () => {
  it.each([
    [
      'deepseek-flash',
      'deepseek-public-api/deepseek-flash',
      [
        { id: 'off-peak', rates: { ...usd, input: 0.15, output: 0.6, cacheRead: 0.003 } },
        { id: 'peak', rates: { ...usd, input: 0.3, output: 1.2, cacheRead: 0.006 } },
      ],
    ],
    [
      'deepseek-v4-pro',
      'deepseek-public-api/deepseek-v4-pro',
      [
        { id: 'off-peak', rates: { ...usd, input: 0.66, output: 1.98, cacheRead: 0.022 } },
        { id: 'peak', rates: { ...usd, input: 1.32, output: 3.96, cacheRead: 0.044 } },
      ],
    ],
  ])('returns both published scenarios for %s', (quotedModel, id, options) => {
    expect(getPublicApiTariffScenarios(quotedModel)).toEqual({
      ...reference,
      id,
      quotedModel,
      options,
    })
  })

  it.each(['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'])(
    'uses the canonical Flash quote for the published alias %s',
    (model) => {
      expect(getPublicApiTariffScenarios(model)).toEqual(getPublicApiTariffScenarios('deepseek-flash'))
    },
  )

  it.each([
    '',
    'DeepSeek',
    'DEEPSEEK-FLASH',
    ' deepseek-flash ',
    'deepseek-chat',
    'deepseek-reasoner',
    'deepseek-pro',
    'DeepSeek-V4.1-Flash-1017',
    'DeepSeek-V4-Pro-0813',
    'deepseek-v4-flash-vision',
    'deepseek-v4-pro-2026-12-06',
    'deepseek/deepseek-flash',
    'https://api.deepseek.com/deepseek-flash',
    'https://proxy.example/deepseek-flash',
    'proxy.example:deepseek-v4-pro',
    '2026-12-06T06:00:00Z',
    '__proto__',
    'constructor',
  ])('requires an exact published request model ID and rejects %j', (model) => {
    expect(getPublicApiTariffScenarios(model)).toBeUndefined()
  })

  it('returns the same two scenarios at peak and off-peak timestamps', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-07T02:00:00Z'))
      const weekday = getPublicApiTariffScenarios('deepseek-flash')
      vi.setSystemTime(new Date('2026-12-06T02:00:00Z'))
      const weekend = getPublicApiTariffScenarios('deepseek-flash')

      expect(weekday.checkedOn).toBe('2026-12-06')
      expect(weekday.options.map(({ id }) => id)).toEqual(['off-peak', 'peak'])
      expect(weekend).toEqual(weekday)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['deepseek-flash', 'deepseek-v4-pro'])('deeply freezes the quote for %s', (model) => {
    const quote = getPublicApiTariffScenarios(model)
    expect(Object.isFrozen(quote)).toBe(true)
    expect(Object.isFrozen(quote.options)).toBe(true)
    for (const option of quote.options) {
      expect(Object.isFrozen(option)).toBe(true)
      expect(Object.isFrozen(option.rates)).toBe(true)
      expect(Reflect.set(option.rates, 'input', 0)).toBe(false)
    }
  })
})
