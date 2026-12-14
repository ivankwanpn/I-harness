import { readUsageReceipt, usageId, type UsageBucket, type UsageReceipt } from '@ih-neo/model-usage'

export type BillingKind = 'api' | 'subscription' | 'unknown'

/** Rates are in currency units per million tokens. Undefined rates have unknown prices. */
export interface TokenRates {
  readonly currency: string
  readonly input?: number
  readonly output?: number
  readonly cacheRead?: number | 'input'
  readonly cacheWrite?: number | 'input'
}

export interface UsagePriceEntry {
  readonly profile?: string | null
  readonly protocol: string
  readonly model: string
  readonly billing: Exclude<BillingKind, 'unknown'>
  readonly rates?: TokenRates
}

export interface UsagePricingOptions {
  readonly catalog?: readonly UsagePriceEntry[]
  readonly billingForReceipt?: (receipt: UsageReceipt) => BillingKind | undefined
  /** Include workspace totals per profile and protocol in summarizeUsagePricing. */
  readonly groupByProvider?: boolean
}

export type PricingIssue =
  | 'invalid-usage'
  | 'missing-usage'
  | 'unknown-billing'
  | 'missing-price'
  | 'missing-rate'
  | 'amount-out-of-range'

export type ReceiptPriceState = 'complete' | 'partial' | 'unpriced' | 'invalid'

type CacheComponent = 'cacheRead' | 'cacheWrite'

export interface ReceiptPriceComponent {
  readonly kind: 'input' | CacheComponent | 'output'
  readonly tokens: number | null
  readonly rate: number | null
  readonly amount: number | null
  readonly combined?: readonly CacheComponent[]
}

export interface ReceiptAttemptPriceDetail {
  readonly attempt: number
  readonly state: ReceiptPriceState
  readonly cost: number | null
  readonly cacheReadDifference: number | null
  readonly components: readonly ReceiptPriceComponent[]
  readonly issues: readonly PricingIssue[]
}

export interface ReceiptPriceDetail {
  readonly billing: BillingKind
  readonly currency: string | null
  readonly state: ReceiptPriceState
  readonly cost: number | null
  readonly cacheReadDifference: number | null
  readonly attempts: readonly ReceiptAttemptPriceDetail[]
  readonly pricedAttempts: number
  readonly partialAttempts: number
  readonly unpricedAttempts: number
}

export interface CurrencyCost {
  readonly currency: string
  readonly amount: number
}

export interface PricingTotals {
  readonly attempts: number
  readonly pricedAttempts: number
  readonly partialAttempts: number
  readonly unpricedAttempts: number
  readonly billingAttempts: Readonly<Record<BillingKind, number>>
  readonly issues: Readonly<Partial<Record<PricingIssue, number>>>
  readonly costs: readonly CurrencyCost[]
}

export interface ProviderPricingSummary extends PricingTotals {
  readonly profile: string | null
  readonly protocol: string | null
}

export interface ModelPricingSummary extends ProviderPricingSummary {
  readonly model: string | null
  readonly billing: BillingKind
}

export interface SessionPricingSummary extends PricingTotals {
  readonly sessionId: string
  readonly models: readonly ModelPricingSummary[]
}

export interface UsagePricingSummary extends PricingTotals {
  readonly models: readonly ModelPricingSummary[]
  readonly sessions: readonly SessionPricingSummary[]
  readonly providers?: readonly ProviderPricingSummary[]
}

type Attempt = UsageReceipt['attempts'][number]
type Amount = bigint | undefined
type Rate = { readonly value: number | undefined; readonly units: Amount; readonly sameAsInput?: boolean }
type Price = { currency: string; input: Rate; output: Rate; cacheRead: Rate; cacheWrite: Rate }
type ComponentKind = ReceiptPriceComponent['kind']
type Component = {
  kind: ComponentKind
  tokens: number | undefined
  rate: Rate | undefined
  units: Amount
}
type Estimate = {
  units: Amount
  cost: number | null
  cacheReadDifference: Amount
  state: ReceiptPriceState
  components: Component[]
  combined: CacheComponent[]
  issues: PricingIssue[]
}
type Route = Pick<UsageReceipt, 'profile' | 'protocol' | 'model'>
type Tariffs = Map<BillingKind, Price | undefined>

const routeKey = ({ profile, protocol, model }: Route) =>
  JSON.stringify([profile ?? null, protocol ?? null, model ?? null])

// Number's shortest decimal spelling can extend to 10^-324. Use exact decimal sums
// until the public amount is converted back to a number (rates are per million).
const ratePlaces = 324
function rateUnits(value: number | undefined): Amount {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError('Token rates must be finite nonnegative numbers.')
  }
  const [coefficient = '', exponent = '0'] = String(value).split('e')
  const [whole = '', fraction = ''] = coefficient.split('.')
  return BigInt(whole + fraction) * 10n ** BigInt(ratePlaces + Number(exponent) - fraction.length)
}

function amountNumber(units: Amount): number | null {
  if (units === undefined) return null
  const amount = Number(units + 'e-' + (ratePlaces + 6))
  return Number.isFinite(amount) && (amount !== 0 || units === 0n) ? amount : null
}

// Summary rows accumulate integer units. Formatting every intermediate into a decimal string
// is unnecessary. Near floating-point limits, retain the same round-trip check as the detail view.
const minRoundTripUnits = rateUnits(Number.MIN_VALUE)! * 1_000_000n
const maxRoundTripUnits = rateUnits(Number.MAX_VALUE)! * 1_000_000n
function hasDisplayableCost(units: Amount): boolean {
  return (
    units !== undefined &&
    (units === 0n ||
      (units >= minRoundTripUnits && units <= maxRoundTripUnits) ||
      amountNumber(units) !== null)
  )
}

function compilePrice(rates: TokenRates): Price {
  const currency = rates?.currency
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw new TypeError('A price requires a three-letter uppercase currency code.')
  }
  const { input, output } = rates
  const inputRate = { value: input, units: rateUnits(input) }
  function cacheRate(value: TokenRates['cacheRead']): Rate {
    if (value === 'input') return { ...inputRate, sameAsInput: true }
    const units = rateUnits(value)
    return { value, units, sameAsInput: units !== undefined && units === inputRate.units }
  }
  return {
    currency,
    input: inputRate,
    output: { value: output, units: rateUnits(output) },
    cacheRead: cacheRate(rates.cacheRead),
    cacheWrite: cacheRate(rates.cacheWrite),
  }
}

function indexCatalog(catalog: readonly UsagePriceEntry[]) {
  if (!Array.isArray(catalog)) throw new TypeError('Usage price catalog must be an array.')
  const index = new Map<string, Tariffs>()
  for (const entry of catalog) {
    if (
      !entry ||
      (entry.billing !== 'api' && entry.billing !== 'subscription') ||
      typeof entry.model !== 'string' ||
      !entry.model.trim() ||
      typeof entry.protocol !== 'string' ||
      !entry.protocol.trim() ||
      (entry.profile != null && (typeof entry.profile !== 'string' || !entry.profile.trim()))
    ) {
      throw new TypeError('A price catalog entry requires a model, protocol, and explicit billing kind.')
    }
    const key = routeKey(entry)
    const tariffs: Tariffs = index.get(key) ?? new Map()
    if (tariffs.has(entry.billing)) throw new TypeError('Duplicate usage price catalog entry.')
    const { rates } = entry
    tariffs.set(entry.billing, rates === undefined ? undefined : compilePrice(rates))
    index.set(key, tariffs)
  }
  return index
}

function compilePricing(options: UsagePricingOptions) {
  const { catalog: entries = [] } = options
  const catalog = indexCatalog(entries)
  return (receipt: UsageReceipt) => {
    const route = routeKey(receipt)
    const tariffs = catalog.get(route)
    const configured = tariffs?.size === 1 ? tariffs.keys().next().value : undefined
    const billing = receipt.billingKind ?? options.billingForReceipt?.(receipt) ?? configured ?? 'unknown'
    if (billing !== 'api' && billing !== 'subscription' && billing !== 'unknown') {
      throw new TypeError('Invalid usage pricing billing kind.')
    }
    return { route, billing, price: tariffs?.get(billing) }
  }
}

const componentKinds = ['input', 'cacheRead', 'cacheWrite', 'output'] as const

function partition(usage: Attempt | undefined, combined: CacheComponent[], price?: Price) {
  if (!usage || usage.measurementValidity === 'invalid') return undefined

  const { inputTokens, outputTokens, inputTokenSemantics } = usage
  let { cacheReadTokens: read, cacheCreationTokens: write } = usage
  const includes = inputTokenSemantics === 'includes-cache'
  const excludes = inputTokenSemantics === 'excludes-cache'
  const knownCache = (read ?? 0) + (write ?? 0)
  if (
    (includes && inputTokens !== undefined && knownCache > inputTokens) ||
    (excludes && !Number.isSafeInteger((inputTokens ?? 0) + knownCache))
  ) {
    return undefined
  }

  let input = excludes || inputTokens === 0 || (read === 0 && write === 0) ? inputTokens : undefined
  if (includes && inputTokens !== undefined) {
    if (inputTokens === knownCache) {
      read ??= 0
      write ??= 0
    }
    // Subtract every known disjoint count, even when it shares the input rate.
    const separateRead = read ?? (price?.cacheRead.sameAsInput ? 0 : undefined)
    const separateWrite = write ?? (price?.cacheWrite.sameAsInput ? 0 : undefined)
    if (separateRead !== undefined && separateWrite !== undefined) {
      input = inputTokens - separateRead - separateWrite
      if (read === undefined) combined.push('cacheRead')
      if (write === undefined) combined.push('cacheWrite')
    }
  }
  return { input, cacheRead: read, cacheWrite: write, output: outputTokens }
}

function componentUnits(tokens: number | undefined, rate: Amount, issues: Set<PricingIssue>): Amount {
  if (tokens === 0 || rate === 0n) return 0n
  if (tokens === undefined) issues.add('missing-usage')
  else if (rate === undefined) issues.add('missing-rate')
  else return BigInt(tokens) * rate
  return undefined
}

function readDifference(read: number | undefined, billing: BillingKind, price?: Price): Amount {
  const inputRate = price?.input.units
  const readRate = price?.cacheRead.units
  if (billing === 'api' && read !== undefined && inputRate !== undefined && readRate !== undefined) {
    return BigInt(read) * (inputRate - readRate)
  }
  return undefined
}

function estimate(
  usage: Attempt | undefined,
  billing: BillingKind,
  price: Price | undefined,
  detail = false,
): Estimate {
  const combined: CacheComponent[] = []
  const counts = partition(usage, combined, price)
  const issues = new Set<PricingIssue>()
  if (!counts) issues.add('invalid-usage')
  else {
    if (billing === 'unknown') issues.add('unknown-billing')
    else if (!price) issues.add('missing-price')
    const measured = [
      usage?.inputTokens,
      usage?.cacheReadTokens,
      usage?.cacheCreationTokens,
      usage?.outputTokens,
    ]
    if (measured.every((tokens) => tokens === undefined)) issues.add('missing-usage')
  }
  const canPrice = issues.size === 0
  const components: Component[] = []
  let units: Amount
  for (const kind of componentKinds) {
    const tokens = counts?.[kind]
    const rate = price?.[kind]
    const bucketUnits =
      canPrice && !combined.some((bucket) => bucket === kind)
        ? componentUnits(tokens, rate?.units, issues)
        : undefined
    if (bucketUnits !== undefined) units = (units ?? 0n) + bucketUnits
    if (detail) components.push({ kind, tokens, rate, units: bucketUnits })
  }
  const cost = detail ? amountNumber(units) : null
  const displayable = detail ? cost !== null : hasDisplayableCost(units)
  if (units !== undefined && !displayable) issues.add('amount-out-of-range')
  const state = counts ? priceState(displayable, issues.size === 0) : 'invalid'
  return {
    units,
    cost,
    cacheReadDifference:
      detail && counts ? readDifference(usage?.cacheReadTokens, billing, price) : undefined,
    state,
    components,
    combined,
    issues: [...issues],
  }
}

function priceState(displayable: boolean, complete: boolean): ReceiptPriceState {
  if (!displayable) return 'unpriced'
  return complete ? 'complete' : 'partial'
}

class Counter {
  private attempts = 0
  private pricedAttempts = 0
  private partialAttempts = 0
  private unpricedAttempts = 0
  private readonly billingAttempts = { api: 0, subscription: 0, unknown: 0 }
  private readonly issues = new Map<PricingIssue, number>()
  private readonly costs = new Map<string, bigint>()

  private addIssue(issue: PricingIssue, count: number) {
    this.issues.set(issue, (this.issues.get(issue) ?? 0) + count)
  }

  private addCost(currency: string, units: bigint) {
    this.costs.set(currency, (this.costs.get(currency) ?? 0n) + units)
  }

  add(billing: BillingKind, currency: string | undefined, result: Estimate) {
    this.attempts++
    this.billingAttempts[billing]++
    for (const issue of result.issues) this.addIssue(issue, 1)
    if (result.state === 'complete') this.pricedAttempts++
    else if (result.state === 'partial') this.partialAttempts++
    else this.unpricedAttempts++
    if (result.units !== undefined && currency !== undefined) this.addCost(currency, result.units)
  }

  merge(other: Counter) {
    this.attempts += other.attempts
    this.pricedAttempts += other.pricedAttempts
    this.partialAttempts += other.partialAttempts
    this.unpricedAttempts += other.unpricedAttempts
    this.billingAttempts.api += other.billingAttempts.api
    this.billingAttempts.subscription += other.billingAttempts.subscription
    this.billingAttempts.unknown += other.billingAttempts.unknown
    for (const [issue, count] of other.issues) this.addIssue(issue, count)
    for (const [currency, units] of other.costs) this.addCost(currency, units)
  }

  snapshot(): PricingTotals {
    return {
      attempts: this.attempts,
      pricedAttempts: this.pricedAttempts,
      partialAttempts: this.partialAttempts,
      unpricedAttempts: this.unpricedAttempts,
      billingAttempts: { ...this.billingAttempts },
      issues: Object.fromEntries(this.issues),
      costs: [...this.costs.keys()].sort().flatMap((currency) => {
        const amount = amountNumber(this.costs.get(currency))
        return amount === null ? [] : [{ currency, amount }]
      }),
    }
  }
}

/** Compile a catalog once and price each selected receipt independently. */
export function createReceiptPricer(
  options: UsagePricingOptions = {},
): (receipt: UsageReceipt) => ReceiptPriceDetail {
  const selectPricing = compilePricing(options)
  return (raw) => {
    const receipt = readUsageReceipt(raw)
    const { billing, price } = selectPricing(receipt)
    const totals = new Counter()
    let difference: Amount = 0n
    let allInvalid = true
    const attempts = Array.from(receipt.attempts, (usage, index): ReceiptAttemptPriceDetail => {
      const result = estimate(usage, billing, price, true)
      totals.add(billing, price?.currency, result)
      if (result.state !== 'invalid') allInvalid = false
      const delta = result.cacheReadDifference
      difference = difference === undefined || delta === undefined ? undefined : difference + delta
      return {
        attempt: index + 1,
        state: result.state,
        cost: result.cost,
        cacheReadDifference: amountNumber(delta),
        components: result.components.map(({ kind, tokens, rate, units }) => ({
          kind,
          tokens: tokens ?? null,
          rate: rate?.value ?? null,
          amount: amountNumber(units),
          ...(kind === 'input' && result.combined.length > 0 && { combined: result.combined }),
        })),
        issues: result.issues,
      }
    })
    const { costs, pricedAttempts, partialAttempts, unpricedAttempts } = totals.snapshot()
    const cost = costs[0]?.amount ?? null
    return {
      billing,
      currency: price?.currency ?? null,
      state: allInvalid ? 'invalid' : priceState(cost !== null, pricedAttempts === attempts.length),
      cost,
      cacheReadDifference: amountNumber(difference),
      attempts,
      pricedAttempts,
      partialAttempts,
      unpricedAttempts,
    }
  }
}

type PricingWithProviders = UsagePricingSummary & { readonly providers: readonly ProviderPricingSummary[] }
type Groups<T> = Map<string, { fields: T; totals: Counter }>
type ProviderGroup = Pick<ProviderPricingSummary, 'profile' | 'protocol'>
type ModelGroup = Pick<ModelPricingSummary, 'model' | 'profile' | 'protocol' | 'billing'>
type ModelGroups = Groups<ModelGroup>

function groupCounter<T>(groups: Groups<T>, key: string, fields: T) {
  let group = groups.get(key)
  if (!group) {
    group = { fields, totals: new Counter() }
    groups.set(key, group)
  }
  return group.totals
}

function groupSummaries<T>(groups: Groups<T>): (T & PricingTotals)[] {
  return [...groups.values()].map(({ fields, totals }) => ({ ...fields, ...totals.snapshot() }))
}

type PricedBucket = { bucket: UsageBucket; billing: BillingKind; modelKey: string; providerKey?: string }
type CachedBucket = PricedBucket & { totals: Counter }

/** Both summary paths validate, deduplicate and price attempts in the same order. */
function receiptAccumulator(options: UsagePricingOptions, targets: (group: PricedBucket) => Counter[]) {
  const selectPricing = compilePricing(options)
  const seen = new Map<string, string>()

  return (raw: UsageReceipt, day: string | null) => {
    const receipt = readUsageReceipt(raw)
    const id = JSON.stringify([receipt.sessionId, usageId(receipt)])
    const serialized = JSON.stringify([
      receipt.profile ?? null,
      receipt.protocol,
      receipt.model,
      receipt.billingKind,
      receipt.outcome,
      receipt.attempts,
    ])
    const previous = seen.get(id)
    if (previous !== undefined) {
      if (previous !== serialized) throw new TypeError('Conflicting model usage receipts.')
      return
    }

    const { route, billing, price } = selectPricing(receipt)
    seen.set(id, serialized)
    const bucket: UsageBucket = {
      sessionId: receipt.sessionId,
      profile: receipt.profile ?? null,
      protocol: receipt.protocol ?? null,
      model: receipt.model ?? null,
      day,
    }
    const counters = targets({ bucket, billing, modelKey: JSON.stringify([route, billing]) })
    for (const usage of receipt.attempts) {
      const result = estimate(usage, billing, price)
      for (const count of counters) count.add(billing, price?.currency, result)
    }
  }
}

function pricingSummary(providers?: Groups<ProviderGroup>) {
  const totals = new Counter()
  const models: ModelGroups = new Map()
  const sessions = new Map<string, { totals: Counter; models: ModelGroups }>()

  function targets({ bucket, billing, modelKey, providerKey }: PricedBucket) {
    const { sessionId, profile, protocol } = bucket
    const model = { profile, protocol, model: bucket.model, billing }
    let session = sessions.get(sessionId)
    if (!session) {
      session = { totals: new Counter(), models: new Map() }
      sessions.set(sessionId, session)
    }
    const counters = [
      totals,
      session.totals,
      groupCounter(models, modelKey, model),
      groupCounter(session.models, modelKey, model),
    ]
    if (providers) {
      const key = providerKey ?? JSON.stringify([profile, protocol])
      counters.push(groupCounter(providers, key, { profile, protocol }))
    }
    return counters
  }

  function snapshot() {
    return {
      ...totals.snapshot(),
      models: groupSummaries(models),
      sessions: [...sessions].map(([sessionId, session]) => ({
        sessionId,
        ...session.totals.snapshot(),
        models: groupSummaries(session.models),
      })),
    }
  }

  return { targets, snapshot }
}

/** Price each physical attempt once within a workspace's receipt set. */
export function summarizeUsagePricing(
  receipts: Iterable<UsageReceipt>,
  options: UsagePricingOptions & { readonly groupByProvider: true },
): PricingWithProviders
export function summarizeUsagePricing(
  receipts: Iterable<UsageReceipt>,
  options?: UsagePricingOptions,
): UsagePricingSummary
export function summarizeUsagePricing(
  receipts: Iterable<UsageReceipt>,
  options: UsagePricingOptions = {},
): UsagePricingSummary {
  const providers: Groups<ProviderGroup> | undefined =
    options.groupByProvider === true ? new Map() : undefined
  const summary = pricingSummary(providers)
  const add = receiptAccumulator(options, summary.targets)
  for (const receipt of receipts) add(receipt, null)
  return {
    ...summary.snapshot(),
    ...(providers && { providers: groupSummaries(providers) }),
  }
}

function pricingReader(groups: readonly CachedBucket[]) {
  return (include?: (bucket: UsageBucket) => boolean): PricingWithProviders => {
    const providers: Groups<ProviderGroup> = new Map()
    const summary = pricingSummary(providers)
    for (const group of groups) {
      if (include && !include(group.bucket)) continue
      for (const target of summary.targets(group)) target.merge(group.totals)
    }
    return { ...summary.snapshot(), providers: groupSummaries(providers) }
  }
}

/** Price once, then filter exact workspace totals by the caller's day labels and model routes. */
export function createUsagePricingBreakdown(options: Omit<UsagePricingOptions, 'groupByProvider'> = {}) {
  const groups = new Map<string, CachedBucket>()
  function targets({ bucket, billing, modelKey }: PricedBucket) {
    const { sessionId, profile, protocol, model, day } = bucket
    const key = JSON.stringify([sessionId, profile, protocol, model, day, billing])
    let group = groups.get(key)
    if (!group) {
      group = {
        bucket: Object.freeze(bucket),
        billing,
        modelKey,
        providerKey: JSON.stringify([profile, protocol]),
        totals: new Counter(),
      }
      groups.set(key, group)
    }
    return [group.totals]
  }

  let accumulate: ReturnType<typeof receiptAccumulator> | undefined = receiptAccumulator(options, targets)
  let read: ReturnType<typeof pricingReader> | undefined
  let adding = false
  function assertIdle() {
    if (adding) throw new Error('Reentrant usage pricing breakdown call during add().')
  }

  return {
    add(receipt: UsageReceipt, day: string | null) {
      assertIdle()
      if (!accumulate) throw new Error('Usage pricing breakdown is finished.')
      if (day !== null && typeof day !== 'string') throw new TypeError('Invalid usage day.')
      adding = true
      try {
        accumulate(receipt, day)
      } finally {
        adding = false
      }
    },
    finish() {
      assertIdle()
      if (!read) {
        // Release the replay index and compiled tariffs, even if the builder stays reachable.
        accumulate = undefined
        read = pricingReader([...groups.values()])
        groups.clear()
      }
      return read
    },
  }
}
