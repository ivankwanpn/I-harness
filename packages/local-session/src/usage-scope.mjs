import { localFailure } from './resource.mjs'

const fail = () => {
  throw localFailure('INVALID_USAGE_FILTER', '請確認用量日期、連線和模型。')
}
const record = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k))
const identifier = (v) => v === null || typeof v === 'string'
const two = (n) => String(n).padStart(2, '0')
const dateLabel = (d) =>
  String(d.getFullYear()).padStart(4, '0') + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate())

// Ledger times are instants. Local calendar days may be shorter or longer than 24 hours.
export const usageTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
export function checkUsageZone(zone) {
  if (zone && usageTimeZone() !== zone)
    throw localFailure('USAGE_TIME_ZONE_CHANGED', '本機時區已改變，請重新整理用量。')
}

export function usageDay(at) {
  if (typeof at !== 'string') return null
  const date = new Date(at)
  return Number.isFinite(date.getTime()) ? dateLabel(date) : null
}

function calendar(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail()
  const day = new Date(value + 'T12:00:00')
  if (!Number.isFinite(day.getTime()) || dateLabel(day) !== value) fail()
  return day
}

export function recentDays(anchor, count) {
  if (![7, 14, 30].includes(count)) fail()
  const day = calendar(anchor),
    result = []
  for (let i = 0; i < count; i++) {
    result.unshift(dateLabel(day))
    day.setDate(day.getDate() - 1)
  }
  return result
}

export const connectionKey = (r) => JSON.stringify([r.profile ?? null, r.protocol ?? null])
export const routeKey = (r) => JSON.stringify([r.profile ?? null, r.protocol ?? null, r.model ?? null])

// Retain explicit nulls for direct connections and missing model names. Absence means all.
export function usageScope(raw = {}) {
  if (!record(raw, ['from', 'through', 'connection', 'model', 'timeZone'])) fail()
  const result = {}
  if (Object.hasOwn(raw, 'from') || Object.hasOwn(raw, 'through')) {
    if (calendar(raw.from) > calendar(raw.through)) fail()
    result.from = raw.from
    result.through = raw.through
  }
  if (Object.hasOwn(raw, 'timeZone')) {
    if (!result.from || typeof raw.timeZone !== 'string' || !raw.timeZone) fail()
    checkUsageZone(raw.timeZone)
  }
  if (Object.hasOwn(raw, 'connection')) {
    const pair = raw.connection
    if (!record(pair, ['profile', 'protocol']) || !identifier(pair.profile) || !identifier(pair.protocol))
      fail()
    result.connection = { profile: pair.profile, protocol: pair.protocol }
  }
  if (Object.hasOwn(raw, 'model')) {
    if (!result.connection || !identifier(raw.model)) fail()
    result.model = raw.model
  }
  return result
}

export function usageSelection(raw, anchor) {
  if (!record(raw, ['period', 'date', 'sessionId', 'connection', 'model'])) fail()
  const { period = 7, date, sessionId, ...route } = raw
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId)) fail()
  const days = period === 'all' ? null : recentDays(anchor, period)
  const scope = usageScope(route)
  if (date !== undefined) {
    calendar(date)
    if (days && !days.includes(date)) fail()
    scope.from = scope.through = date
  } else if (days) {
    scope.from = days[0]
    scope.through = days.at(-1)
  }
  return { period, sessionId, scope, days: date ? [date] : days }
}

export function matchesRoute(receipt, scope) {
  return (
    (!scope.connection ||
      ((receipt.profile ?? null) === scope.connection.profile &&
        (receipt.protocol ?? null) === scope.connection.protocol)) &&
    (!Object.hasOwn(scope, 'model') || (receipt.model ?? null) === scope.model)
  )
}

export function matchesDay(day, scope) {
  return !scope.from || (day !== null && day >= scope.from && day <= scope.through)
}
