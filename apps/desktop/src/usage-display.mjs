import { uiText } from './ui-language.mjs'
const numbers = new Intl.NumberFormat('zh-Hant')
const percent = new Intl.NumberFormat('zh-Hant', { style: 'percent', maximumFractionDigits: 2 })
const protocolNames = new Map([
  ['openai-responses', 'OpenAI Responses'],
  ['openai-completions', 'OpenAI Chat'],
  ['openai-compatible', 'OpenAI Chat'],
  ['anthropic-messages', 'Anthropic Messages'],
  ['bedrock', 'Amazon Bedrock'],
  ['gemini', 'Gemini API'],
])
export const fields = {
  total: ['總量', 'totalTokens', 'totalReports'],
  input: ['輸入', 'knownInputTokens', 'inputReports'],
  output: ['輸出', 'outputTokens', 'outputReports'],
  hit: ['快取命中', 'cacheReadTokens', 'cacheReadReports'],
  miss: ['未命中', 'cacheMissTokens', 'cacheMissReports'],
  write: ['快取寫入', 'cacheWriteTokens', 'cacheWriteReports'],
}
export const fmt = (n) => numbers.format(n)
export const rate = (value) => (value == null ? '無法計算' : percent.format(value))
// Only partition normalized input for which the denominator is known. The provider
// can report a cache read without any input count. Those independent totals remain
// visible but must never be added again, or deducted from a different request.
export function inputPartition(usage) {
  const input = usage.knownInputTokens
  const covered = usage.comparableAttempts === 0 ? 0 : usage.comparableInputTokens
  const hit = usage.comparableAttempts === 0 ? 0 : usage.comparableCacheReadTokens
  if (
    ![input, covered, hit].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    hit > covered ||
    covered > input
  )
    return
  return { hit, miss: covered - hit, unknown: input - covered }
}
export function rateBasis(usage) {
  if (usage.comparableInputTokens === 0) return '可核對的輸入為零，無法計算命中率'
  if (usage.cacheHitRate == null || usage.comparableInputTokens == null) return '沒有足夠資料計算比率'
  return (
    fmt(usage.comparableCacheReadTokens) + ' ÷ ' + fmt(usage.comparableInputTokens) + ' 個可核對輸入 Token'
  )
}
export const protocolName = (r) => protocolNames.get(r.protocol) ?? r.protocol ?? '未記錄協議'
export const providerName = (r) => r.profile ?? '直接連線'
export const modelName = (r) => r.model ?? '未記錄模型'
export const connectionKey = (r) => JSON.stringify([r.profile ?? null, r.protocol ?? null])
export const routeKey = (r) => JSON.stringify([r.profile ?? null, r.protocol ?? null, r.model ?? null])
export const dayName = (day) => Number(day.slice(5, 7)) + '/' + Number(day.slice(8))
export function amount(usage, field) {
  const [, key, reports] = fields[field]
  const value = usage?.[key]
  if (value != null) return fmt(value)
  if (!usage?.attempts) return '無資料'
  return usage?.[reports] ? '超出範圍' : '未回報'
}
export function coverage(usage, field) {
  const reports = usage?.[fields[field][2]]
  return reports && reports < usage.attempts
    ? uiText('{reported}／{total} 次', { reported: fmt(reports), total: fmt(usage.attempts) })
    : ''
}
export function optionsFor(routes) {
  const connections = new Map()
  for (const r of routes) {
    const key = connectionKey(r)
    if (!connections.has(key)) connections.set(key, { profile: r.profile, protocol: r.protocol })
  }
  return [...connections.values()]
}
export function usageGroups(report, group) {
  const key = group === 'sessions' ? (r) => r.sessionId : group === 'providers' ? connectionKey : routeKey
  const expenses = new Map()
  for (const r of report.pricing?.[group] ?? []) {
    const id = key(r)
    if (!expenses.has(id)) expenses.set(id, [])
    expenses.get(id).push(r)
  }
  const items =
    group === 'models'
      ? report.usage.models
      : group === 'providers'
        ? report.providers
        : report.sessions.filter((s) => s.usage?.attempts || s.issue)
  return items.map((r) => {
    const provider = group === 'providers',
      session = group === 'sessions',
      id = key(r)
    return {
      id,
      label: session ? r.title || r.sessionId : provider ? providerName(r) : modelName(r),
      description: session
        ? r.sessionId
        : provider
          ? protocolName(r)
          : providerName(r) + ' · ' + protocolName(r),
      usage: session || provider ? r.usage : r,
      prices: expenses.get(id) ?? [],
      source: r,
    }
  })
}
export function sortUsage(rows, field, desc) {
  const key = field === 'rate' ? 'cacheHitRate' : fields[field][1]
  return rows.sort((a, b) => {
    const left = a.usage?.[key],
      right = b.usage?.[key]
    return left == null || right == null
      ? Number(left == null) - Number(right == null)
      : (desc ? -1 : 1) * (left - right)
  })
}
