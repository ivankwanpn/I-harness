import { createUsageBreakdown, createUsageSummary } from '@ih-neo/model-usage'
import { createUsagePricingBreakdown } from '@ih-neo/usage-pricing'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { visitUsage, usageVersion, detailVersion } from './usage-rows.mjs'
import { catalogStamp } from './receipt-prices.mjs'
import { dailyMisses } from './usage-highlights.mjs'
import {
  connectionKey,
  routeKey,
  matchesDay,
  matchesRoute,
  usageDay,
  usageSelection,
  checkUsageZone,
  usageTimeZone,
} from './usage-scope.mjs'

// Stage a whole session before admitting any of its receipts. The cached projection
// never retains a conversation, prompt, provider response, or input-comparison witness.
export async function readUsageSource({ ledger, jobs, id, birth, signal, title }) {
  const rows = []
  const version = usageVersion(birth)
  const work = await visitUsage({ ledger, jobs, id, birth, signal }, (receipt, point, job) => {
    version.observe(point, job)
    const { inputComparison, ...measured } = receipt
    rows.push({ receipt: measured, day: usageDay(point.at), at: point.at, digest: point.digest, job })
  })
  return {
    sessionId: id,
    title,
    rows,
    unconfirmed: work.unconfirmed,
    version: version.finish(work.unconfirmed),
  }
}

const empty = () => createUsageSummary().snapshot()
const now = () => new Date().toISOString()

// Prepare once on open/refresh. Retain summaries of days and routes instead of a copy of each paid request.
export async function createUsageView({
  sources,
  issues,
  priceList,
  at = now(),
  signal,
  zone = usageTimeZone(),
}) {
  const anchor = usageDay(at)
  const summary = createUsageBreakdown()
  const highlights = dailyMisses()
  const routes = new Map(),
    connections = new Set()
  const sessions = [],
    counts = new Map()
  const prices = priceList && structuredClone(priceList)
  let builder,
    visited = 0
  try {
    if (prices) builder = createUsagePricingBreakdown({ catalog: prices.catalog })
  } catch {
    // Usage remains available when a catalog cannot price this snapshot.
  }
  const stamps = new Map()
  const tariff = prices && { revision: prices.revision, stamp: catalogStamp(prices.catalog) }
  for (const { sessionId, title, issue, unconfirmed, rows, version } of sources) {
    if (version) stamps.set(sessionId, detailVersion(version, tariff))
    signal?.throwIfAborted()
    sessions.push({ sessionId, title, ...(issue && { issue }), unconfirmed, receipts: rows.length })
    for (const row of rows) {
      const { receipt, day, job } = row
      if (++visited % 256 === 0) await yieldTurn(undefined, { signal })
      const misses = summary.add(receipt, day)
      if (day && row.digest) highlights.add(row, misses)
      if (builder) {
        try {
          builder.add(receipt, day)
        } catch {
          builder = undefined
        }
      }
      const k = routeKey(receipt)
      if (!routes.has(k)) {
        const { profile = null, protocol = null, model = null } = receipt
        routes.set(k, { profile, protocol, model })
        connections.add(connectionKey(receipt))
      }
      // These two facts cannot be inferred from token counts.
      if (job || day === null) {
        const key = JSON.stringify([sessionId, k, day])
        let entry = counts.get(key)
        if (!entry) {
          entry = { sessionId, day, route: routes.get(k), jobs: 0, undated: 0 }
          counts.set(key, entry)
        }
        if (job && receipt.outcome !== 'retry-pending') entry.jobs++
        if (day === null) entry.undated++
      }
    }
  }
  signal?.throwIfAborted()
  return project({
    highlights,
    stamps,
    priceStamp: tariff?.stamp,
    anchor,
    timeZone: zone,
    summary,
    counts,
    sessions,
    routes,
    connections,
    issues,
    prices,
    computePrice: builder?.finish(),
  })
}

function project({
  highlights,
  stamps,
  priceStamp,
  anchor,
  timeZone,
  summary,
  counts,
  sessions,
  routes,
  connections,
  issues,
  prices,
  computePrice,
}) {
  function select(query = {}, signal) {
    signal?.throwIfAborted()
    checkUsageZone(timeZone)
    const { period, sessionId, scope, days: calendar } = usageSelection(query, anchor)
    const visible = sessions.filter((s) => sessionId === undefined || s.sessionId === sessionId)
    const validConnection = !scope.connection || connections.has(connectionKey(scope.connection))
    const validModel =
      !Object.hasOwn(scope, 'model') || routes.has(routeKey({ ...scope.connection, model: scope.model }))
    const missing = (sessionId !== undefined && !visible.length) || !validConnection || !validModel
    const include = (bucket) =>
      (sessionId === undefined || sessionId === bucket.sessionId) &&
      matchesRoute(bucket, scope) &&
      matchesDay(bucket.day, scope)
    const grouped = summary.snapshot(include)
    const byDay = new Map(grouped.days.map((r) => [r.day, r.usage]))
    const bySession = new Map(grouped.sessions.map((r) => [r.sessionId, r.usage]))
    const labels = calendar ?? [...byDay.keys()].filter((day) => day !== null).sort()
    const modelWork = { receipts: 0, unconfirmed: 0 },
      jobs = new Map()
    let undated = 0
    for (const row of counts.values()) {
      if ((sessionId !== undefined && sessionId !== row.sessionId) || !matchesRoute(row.route, scope))
        continue
      undated += row.undated
      if (!matchesDay(row.day, scope)) continue
      jobs.set(row.sessionId, (jobs.get(row.sessionId) ?? 0) + row.jobs)
      modelWork.receipts += row.jobs
    }
    const selected = visible.map((s) => {
      const { sessionId: id, title, issue } = s
      if (issue) return { sessionId: id, title, usage: null, issue }
      const unconfirmed = s.unconfirmed ?? 0
      modelWork.unconfirmed += unconfirmed
      return {
        sessionId: id,
        title,
        usage: bySession.get(id) ?? empty(),
        modelWork: { receipts: jobs.get(id) ?? 0, unconfirmed },
      }
    })
    return {
      usage: grouped.usage,
      sessions: selected,
      issues,
      modelWork,
      period,
      anchor,
      timeZone,
      sessionId,
      filter: scope,
      ...(query.date && { highestMisses: highlights.read(query.date, include, stamps) }),
      ...(sessionId && stamps.has(sessionId) && { detailVersion: stamps.get(sessionId) }),
      missing,
      undated,
      sessionOptions: sessions.map(({ unconfirmed, ...s }) => s),
      routes: [...routes.values()].map((r) => ({ ...r })),
      providers: grouped.providers,
      days: labels.map((day) => ({ day, usage: byDay.get(day) ?? null })),
      priceList: prices && structuredClone(prices),
      priceStamp,
      ...(computePrice
        ? { pricing: computePrice(include) }
        : { pricing: null, pricingIssue: prices ? 'PRICING_UNAVAILABLE' : 'PRICE_CATALOG_UNAVAILABLE' }),
    }
  }
  function statistics(signal) {
    const { usage, sessions, issues, priceList, modelWork, pricing, pricingIssue } = select(
      { period: 'all' },
      signal,
    )
    if (pricing) delete pricing.providers
    return { usage, sessions, issues, priceList, modelWork, pricing, ...(pricingIssue && { pricingIssue }) }
  }
  return { select, statistics }
}
