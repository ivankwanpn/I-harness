import { createHash } from 'node:crypto'
import { createReceiptPricer } from '@ih-neo/usage-pricing'
import { getPublicApiTariffScenarios } from '@ih-neo/usage-pricing/public-tariffs'

const protocols = new Set([
  'openai-compatible',
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
])
const key = (r) => JSON.stringify([r.profile ?? null, r.protocol, r.model])
// A restored catalog can reuse a revision number. Pin the actual tariff values as well.
export function catalogStamp(catalog){
  const rows=catalog.map(e=>JSON.stringify([e.profile??null,e.protocol,e.model,e.billing,
    e.rates?[e.rates.currency,e.rates.input??null,e.rates.output??null,e.rates.cacheRead??null,e.rates.cacheWrite??null]:null])).sort()
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}
const empty = () => ({ priceUnavailable: true, referenceAvailable: false })
/** Price only the selected native receipt page. The pinned catalog is held in this reader, never written to a receipt. */
export async function openReceiptPrices(readPrices) {
  try {
    const { revision, catalog } = await readPrices()
    if (!Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(catalog))
      throw Error('Invalid catalog')
    const estimate = createReceiptPricer({ catalog }),
      scenarios = new Map()
    // An ambiguous historical route could have used subscription quota. It cannot receive an API quote.
    const subscriptionRoutes = new Set(catalog.filter((e) => e.billing === 'subscription').map(key))
    return {
      revision,
      stamp: catalogStamp(catalog),
      describe(r, requested) {
        try {
          const pricing = estimate(r)
          const tariff =
            pricing.billing !== 'subscription' &&
            r.billingKind !== 'subscription' &&
            !subscriptionRoutes.has(key(r)) &&
            protocols.has(r.protocol)
              ? getPublicApiTariffScenarios(r.model)
              : undefined
          const row = {
            pricing,
            pricingBasis:
              r.billingKind === 'subscription'
                ? 'observed-subscription'
                : pricing.billing === 'unknown'
                  ? 'unresolved'
                  : 'configured-route',
            referenceAvailable: !!tariff,
          }
          if (!requested || !tariff) return row
          const route = key(r)
          let rates = scenarios.get(route)
          if (!rates) {
            rates = tariff.options.map((o) => [
              o,
              createReceiptPricer({
                catalog: [
                  {
                    profile: r.profile ?? null,
                    protocol: r.protocol,
                    model: r.model,
                    billing: 'api',
                    rates: o.rates,
                  },
                ],
              }),
            ])
            scenarios.set(route, rates)
          }
          const { options: ignored, ...reference } = tariff
          return {
            ...row,
            publicReference: {
              ...reference,
              scenarios: rates.map(([o, price]) => {
                const {
                  currency,
                  state,
                  cost,
                  cacheReadDifference,
                  pricedAttempts,
                  partialAttempts,
                  unpricedAttempts,
                  attempts,
                } = price(r)
                return {
                  id: o.id,
                  rates: o.rates,
                  attempts,
                  currency,
                  state,
                  cost,
                  cacheReadDifference,
                  pricedAttempts,
                  partialAttempts,
                  unpricedAttempts,
                }
              }),
            },
          }
        } catch {
          return empty()
        }
      },
    }
  } catch {
    return { revision: null, stamp: null, describe: empty }
  }
}
