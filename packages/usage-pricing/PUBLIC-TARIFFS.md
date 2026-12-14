# DeepSeek public API tariff scenarios

`getPublicApiTariffScenarios(model)` in `src/public-tariffs.ts` returns an immutable reference quote for an exact request model ID. The published IDs are `deepseek-flash` and `deepseek-v4-pro`. DeepSeek also confirms that `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` are accepted and billed at the Flash price. Both aliases return the canonical `deepseek-flash` as `quotedModel` and share its quote ID. Other strings return `undefined`. [DeepSeek Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/)

Each quote contains two options, ordered `off-peak`, then `peak`. Rates are **USD per million tokens**. `input` is the cache-miss input rate, `cacheRead` is the cache-hit input rate, and `cacheWrite: 'input'` prices any separately counted cache creation at the cache-miss input rate. Off-peak rates are half of peak rates. DeepSeek publishes peak windows of 01:00–04:00 and 06:00–10:00 UTC on weekdays, excluding Chinese public holidays. The lookup returns those windows as text and leaves scenario selection to the caller. [DeepSeek Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/)

`checkedOn` records when the source was verified and provides no tariff effective date. Use the quote for an explicitly selected estimate. For receipt pricing, establish the applicable API tariff from trusted billing or contract information independently of the provider and model names. Receipts with the same model can have different billing contracts, including across time.

## Example

From the package directory, estimate token costs for an explicitly selected Flash peak scenario. The example assumes the published API tariff applies and uses 200 cache-miss input tokens, 800 cache-hit input tokens, and 100 output tokens.

```js
import { getPublicApiTariffScenarios } from '@ih-neo/usage-pricing/public-tariffs'

const quote = getPublicApiTariffScenarios('deepseek-flash')
const scenario = quote?.options.find(({ id }) => id === 'peak')
if (!scenario) throw new Error('The selected tariff scenario is unavailable.')

const { currency, input, cacheRead, output } = scenario.rates
const amount = (200 * input + 800 * cacheRead + 100 * output) / 1_000_000
console.log(currency, amount.toFixed(7)) // USD 0.0001848
```
