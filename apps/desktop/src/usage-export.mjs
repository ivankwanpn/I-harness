// A saved export is an interchange format. Keep the existing headers and
// values stable even when the person viewing the report changes UI language.
const groupNames = { providers: '供應商', models: '模型', sessions: '會話' }
const percent = new Intl.NumberFormat('zh-Hant', { style: 'percent', maximumFractionDigits: 2 })
const rate = (value) => (value == null ? '無法計算' : percent.format(value))
function csvCell(value) {
  if (typeof value === 'number') return String(value)
  const s = String(value ?? '未回報')
  return '"' + (/^[\s\uFEFF]*[=+@\-]/.test(s) ? "'" : '') + s.replaceAll('"', '""') + '"'
}
export function usageCsv(rows, group, report) {
  const data = [
    [
      '分組',
      '供應商設定',
      '協議',
      '模型',
      '會話 ID',
      '起日',
      '迄日',
      '輸入',
      '快取命中',
      '可核對命中',
      '可核對輸入',
      '命中率',
      '未命中',
      '快取寫入',
      '輸出',
      '總量',
      '可核對次數',
      '嘗試次數',
      '已知費用',
      '完整計價次數',
      '訂閱次數',
      '輸入回報次數',
      '命中回報次數',
      '未命中回報次數',
      '快取寫入回報次數',
      '輸出回報次數',
      '總量回報次數',
      '狀態',
    ],
  ]
  for (const { source, usage: u, prices } of rows) {
    const target = group === 'sessions' ? report.filter.connection : source
    const model = group === 'models' ? source.model : report.filter.model
    const totals = prices.flatMap((p) => p.costs.map((c) => c.currency + ' ' + c.amount))
    const n = (name) => prices.reduce((a, p) => a + name(p), 0)
    const count = (value, reports) => value ?? (reports ? '超出範圍' : null)
    data.push([
      groupNames[group],
      target ? (target.profile ?? '直接連線') : '',
      target ? (target.protocol ?? '未記錄') : '',
      model ?? '',
      source.sessionId ?? report.sessionId ?? '',
      report.filter.from ?? '',
      report.filter.through ?? '',
      count(u?.knownInputTokens, u?.inputReports),
      count(u?.cacheReadTokens, u?.cacheReadReports),
      count(u?.comparableCacheReadTokens, u?.comparableAttempts),
      count(u?.comparableInputTokens, u?.comparableAttempts),
      u?.comparableAttempts ? rate(u.cacheHitRate) : null,
      count(u?.cacheMissTokens, u?.cacheMissReports),
      count(u?.cacheWriteTokens, u?.cacheWriteReports),
      count(u?.outputTokens, u?.outputReports),
      count(u?.totalTokens, u?.totalReports),
      u?.comparableAttempts,
      u?.attempts,
      totals.join(' / ') || '未計價',
      n((p) => p.pricedAttempts),
      n((p) => p.billingAttempts.subscription),
      u?.inputReports,
      u?.cacheReadReports,
      u?.cacheMissReports,
      u?.cacheWriteReports,
      u?.outputReports,
      u?.totalReports,
      source.issue
        ? '無法核對'
        : [u?.invalidAttempts && '含矛盾紀錄', u?.pendingRetrySteps && '重試結果待確認']
            .filter(Boolean)
            .join('、'),
    ])
  }
  return '\ufeff' + data.map((values) => values.map(csvCell).join(',')).join('\r\n')
}
