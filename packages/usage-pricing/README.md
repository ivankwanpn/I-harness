# @ih-neo/usage-pricing

Estimate token charges from recorded `@ih-neo/model-usage` receipts and a host-supplied catalog. A receipt contains one counter set per physical attempt. Every attempt can contribute, including retries, failed or stopped requests, and tool or aside steps.

## Host usage

`summarizeUsagePricing(receipts, options?)` returns a `UsagePricingSummary` with overall totals, `models`, and `sessions`. Each session has its own `models`. A model row is keyed by exact profile, protocol, model, and billing kind. Missing and null profiles both select the direct route. Groups follow first receipt order. Each `costs` array holds known subtotals in ascending currency-code order.

Settings can supply a catalog array. Each entry declares `profile` (optional), `protocol`, `model`, `billing` (`api` or `subscription`), and optional `rates`. All pricing APIs honor a recorded `billingKind: 'subscription'` first. For historical receipts, `billingForReceipt(receipt)` takes precedence over a single catalog entry for the exact route. An explicit `unknown` leaves billing unresolved. With both billing kinds or no matching entry and no supplied choice, billing is `unknown`. A subscription entry can carry its own token tariff or omit `rates` to record the kind with unknown charges.

```js
import { summarizeUsagePricing } from '@ih-neo/usage-pricing'

const route = { profile: 'work-api', protocol: 'deepseek-responses', model: 'example-model' }
const receipts = [{
  ...route, version: 1, sessionId: 'work', inputId: 'question',
  start: 2, step: 2, purpose: 'turn', outcome: 'end',
  attempts: [
    { inputTokenSemantics: 'includes-cache', inputTokens: 100, cacheReadTokens: 0, outputTokens: 0 },
    { inputTokenSemantics: 'includes-cache', inputTokens: 1000, cacheReadTokens: 800, outputTokens: 100 },
  ],
}]

// Illustrative rates in currency units per million tokens.
const catalog = [{
  ...route, billing: 'api',
  rates: { currency: 'USD', input: 2, output: 4, cacheRead: 0.5, cacheWrite: 'input' },
}]
const report = summarizeUsagePricing(receipts, { catalog })
console.log(report.sessions[0].models[0].costs) // [{ currency: 'USD', amount: 0.0014 }]
console.log(report.pricedAttempts, report.attempts) // 2 2
```

Pass `groupByProvider: true` to add a top-level `providers` array. Each `ProviderPricingSummary` contains `profile`, `protocol`, and all `PricingTotals` fields. Rows follow the first occurrence of each exact `[profile, protocol]` pair, with missing values represented by `null`. Each row combines sessions, models, and billing kinds while keeping separate currency subtotals, billing counts, coverage, and issues. The same scan adds each deduplicated attempt's exact charge to the provider total before rounding. Omitting the option or passing `false` leaves the `providers` property absent.

```js
const { providers } = summarizeUsagePricing(receipts, { catalog, groupByProvider: true })
console.log(providers[0].profile, providers[0].protocol) // work-api deepseek-responses
console.log(providers[0].billingAttempts) // { api: 2, subscription: 0, unknown: 0 }
console.log(providers[0].costs) // [{ currency: 'USD', amount: 0.0014 }]
```

Display `pricedAttempts / attempts` beside known subtotals, with `partialAttempts`, `unpricedAttempts`, `billingAttempts`, and `issues` available for the breakdown. A partial attempt contributes the cost of supported buckets. An empty `costs` array means the group has no representable subtotal. A row with `amount: 0` is a known zero subtotal and can still have partial coverage. `issues` counts occurrences per attempt, so issue counts can overlap. Keep each currency in its own row. The token and prompt-cache hit-rate views can use the existing `@ih-neo/model-usage` summary on the same receipts.

## Repeated filtering

Use `createUsagePricingBreakdown({ catalog, billingForReceipt })` for repeated queries over one workspace. Both options are optional. The builder compiles the catalog once. Pass each receipt and its day label (or `null` for an unknown day) to `add`. The builder prices each unique receipt once and accumulates exact units by session, profile, protocol, model, day, and billing kind.

```js
import { createUsagePricingBreakdown } from '@ih-neo/usage-pricing'

const breakdown = createUsagePricingBreakdown({ catalog })
for (const receipt of receipts) breakdown.add(receipt, '2026-12-01')
const read = breakdown.finish()
const all = read()
const selected = read((bucket) => bucket.day === '2026-12-01' && bucket.profile === 'work-api')
console.log(selected.providers[0].costs) // [{ currency: 'USD', amount: 0.0014 }]
```

While `add()` is running, nested calls to `add()` or `finish()` on the same builder throw. If `billingForReceipt` throws, the error propagates and the receipt can be retried. Earlier additions remain intact.

`finish()` closes the builder and releases replay tracking. Later calls return the same reader, and further additions throw. The reader retains grouped totals and dimensions without receipts or attempts. Rebuild when the input or pricing changes.

`read(include?)` synchronously returns a fresh `UsagePricingSummary` with `providers`, even for an empty selection. The predicate receives a frozen `UsageBucket` from `@ih-neo/model-usage` with only `sessionId`, `profile`, `protocol`, `model`, and `day`. Different billing kinds can yield the same five fields. Each read visits the groups in first-seen order and merges only selected totals before rounding.

## Per-receipt pricing

`createReceiptPricer(options?: UsagePricingOptions)` compiles and validates the catalog once. It returns a function `(receipt: UsageReceipt) => ReceiptPriceDetail` that prices one receipt independently on each call. Reuse it for the receipts on a selected page.

```js
import { createReceiptPricer } from '@ih-neo/usage-pricing'

const priceReceipt = createReceiptPricer({ catalog })
const details = receipts.map(priceReceipt)
console.log(details[0].cost, details[0].attempts[1].cacheReadDifference) // 0.0014 0.0012
```

- The detail includes `billing`, `currency` (from the selected tariff, or `null`), `state`, `cost`, `cacheReadDifference`, `attempts`, `pricedAttempts`, `partialAttempts`, and `unpricedAttempts`. Each attempt includes its 1-based `attempt` number, `state`, `cost`, `cacheReadDifference`, `components`, and `issues`.
- `complete` means the charge is fully covered. `partial` carries a known subtotal, which may be zero. `unpriced` carries a `null` cost. An invalid measurement produces an `invalid` attempt, counted under `unpricedAttempts`. A receipt is `invalid` when all its attempts are invalid. A receipt with a known subtotal is `partial` whenever any attempt is incomplete.
- Components appear in order as `input`, `cacheRead`, `cacheWrite`, and `output`. Each row has `kind`, `tokens`, `rate` (currency units per million tokens), and `amount`. Missing values are `null`. An inclusive `input` row can also carry `combined`, listing cache buckets with missing counts that it charges at the same rate. An absorbed row has `null` tokens and amount. Known disjoint counts retain their own rows.
- `cacheReadDifference` is the signed hypothetical difference between the ordinary input and cache-read tariffs applied to measured cache-read tokens. It can be negative when cache reads cost more. It requires an API tariff with both rates and an explicit measured read count for each contributing attempt. The receipt value is `null` if any attempt lacks that information. Subscription receipts always return `null` for this field.

## Token and price semantics

- With `includes-cache`, the input count is the whole prompt. Subtract separately priced cache reads and writes before applying the ordinary input rate. Set `cacheWrite: 'input'` for an inclusive hit/miss tariff that charges all non-hit input at the same rate. It works when the provider omits a separate write count. `cacheRead: 'input'` likewise applies a single rate across ordinary input and reads.
- With `excludes-cache`, ordinary input, reads and writes are additive, even when they share a rate. A cache miss can include cache writes. The receipt's output count is priced once as reported.
- A missing count or rate can leave a bucket unresolved. An explicit zero count requires no rate, and an explicit zero rate requires no count once there is an observed attempt. If the known parts exhaust a reported inclusive input total, the remaining input buckets are zero. An attempt with no observed counters remains unpriced.
- Tariffs are flat per route and billing kind. The host supplies applicable rates and historical billing metadata. Context and service tiers, cache retention fees, credits, subscription fees and quotas, taxes, and provider invoice adjustments are outside the estimate.
- Exact decimal amounts are summed before converting each result to a JavaScript number. A nonzero amount that rounds to zero or infinity is `null` in the detail, and a summary omits the affected currency subtotal. An attempt cost outside this range adds `amount-out-of-range`. Exact amounts still contribute to larger subtotals, so several charges below the display range can add up to a representable subtotal. Displayed components and totals round independently.

## Input and replay

For `summarizeUsagePricing` and `createUsagePricingBreakdown`, pass receipts from one workspace. Canonical replays with the same session and `usageId` collapse, and conflicting versions of that identity throw. This comparison uses the normalized Neo receipt payload, including any recorded billing kind. Retry positions are independent attempts. Replay tracking lasts for one summary call or until `finish()`. A replay keeps the first receipt's day label.

Malformed receipt envelopes follow `readUsageReceipt` validation. Invalid provider counters, contradictory inclusive partitions, and unsafe additive totals produce `invalid-usage` and contribute no cost. Invalid or duplicate catalog entries throw. A settings editor can validate a catalog with `createReceiptPricer({ catalog })`.

## Primary references

- Pi computes separate ordinary input, output, cache read and cache write costs per million. Neo uses that bucket arithmetic with explicit tariffs and coverage. [Pi cost calculation](https://github.com/earendil-works/pi/blob/203feefb97725c489576acdab3669b173778442d/packages/ai/src/models.ts#L1200-L1223)
- OpenCode distinguishes a service-reported charge, including zero, from a catalog estimate. Neo receipts provide counters, so the result is an estimate with visible coverage. [OpenCode usage recording](https://github.com/anomalyco/opencode/blob/56d76110561f60a4dc4e11fbdcf59fbe6ce85366/packages/core/src/session/usage.ts#L18-L60)
- DSH's Messages adapter preserves separate read and creation counters and skips absent fields. DeepSeek Chat reports hit and miss input, while Anthropic Messages reports ordinary input, read, and creation separately. Neo prices the receipt's declared input semantics and uses the tariff to decide which input buckets share a rate. [DSH usage translation](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/llm/llm-deepseek/src/translate.ts#L31-L39) · [DeepSeek cache counters](https://api-docs.deepseek.com/guides/kv_cache/#checking-cache-hit-status) · [Anthropic token breakdown](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#tracking-cache-performance)

An operator can request the [dated public DeepSeek price scenarios](./PUBLIC-TARIFFS.md) separately through the exported `@ih-neo/usage-pricing/public-tariffs` subpath. Scenario lookup leaves the local catalog and recorded billing evidence intact.
