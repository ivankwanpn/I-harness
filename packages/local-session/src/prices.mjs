import { summarizeUsagePricing } from '@ih-neo/usage-pricing'
import { isDeepStrictEqual } from 'node:util'
import { featureJournal } from './feature-journal.mjs'
import { localFailure } from './resource.mjs'
import { catalogStamp } from './receipt-prices.mjs'

export function localPrices(storage, root) {
  const log = featureJournal(storage, root, 'usage-prices', { kind: 'ih-neo/usage-prices', schema: 1 })
  const read = () =>
    log.read((rows, value) => {
      const last = rows.at(-1)
      const catalog = last ? value(last) : []
      summarizeUsagePricing([], { catalog })
      return { revision: rows.length, catalog }
    })
  async function save(expectedRevision, catalog, expectedStamp) {
    if (!Array.isArray(catalog) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
      throw localFailure('PRICE_CATALOG_INVALID', '價目或版本無效。')
    // Only public route identity and rates may enter this user setting.
    for (const entry of catalog) {
      if (
        !entry ||
        Object.keys(entry).some((k) => !['model', 'profile', 'protocol', 'billing', 'rates'].includes(k)) ||
        (entry.rates &&
          Object.keys(entry.rates).some(
            (k) => !['currency', 'input', 'output', 'cacheRead', 'cacheWrite'].includes(k),
          ))
      )
        throw localFailure('PRICE_CATALOG_INVALID', '價目只能包含模型路由、計費方式與單價。')
    }
    try {
      summarizeUsagePricing([], { catalog })
    } catch {
      throw localFailure('PRICE_CATALOG_INVALID', '請核對幣別、單價和重複的模型路由。')
    }
    const saved = await log.change((rows, value) => {
      if (rows.length !== expectedRevision) return
      // A restored journal may have the same revision and different prices.
      if (
        expectedStamp !== undefined &&
        catalogStamp(rows.length ? value(rows.at(-1)) : []) !== expectedStamp
      )
        return
      return catalog
    })
    if (!saved) {
      const current = await read()
      if (isDeepStrictEqual(catalog, current.catalog)) return current
      throw localFailure('PRICE_CATALOG_CHANGED', '價目已由其他視窗更新，請重新整理後再儲存。')
    }
    return { revision: expectedRevision + 1, catalog }
  }
  return { read, save }
}

export function usageExpense(receipts, catalog) {
  try {
    return { pricing: summarizeUsagePricing(receipts, { catalog }) }
  } catch {
    return { pricing: null, pricingIssue: 'PRICING_UNAVAILABLE' }
  }
}
