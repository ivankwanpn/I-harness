import React from 'react'

const count = (n) => Number.isSafeInteger(n) && n >= 0
const fmt = (n) => (count(n) ? n.toLocaleString('zh-Hant') : '未核對')
const bytes = (n) => (count(n) ? fmt(n) + (n === 1 ? ' byte' : ' bytes') : '未核對')
const reasons = {
  'no-baseline': '同一程序尚無可核對的上一筆請求。',
  'source-changed': '上一筆來自另一個會話或世代。',
  'out-of-order': '請求順序無法核對。',
  'previous-unconfirmed': '上一筆請求的完成狀態未核對。',
  'history-unavailable': '缺少完整的歷史訊息範圍。',
  'empty-baseline': '上一筆沒有已完成的歷史可比較。',
  'invalid-dispatch': '本筆請求的身分或訊息範圍未核對。',
}
const changes = {
  source: '歷史來源',
  route: '模型路由',
  summary: '選用的摘要',
  fit: '預算條件',
  epoch: '目前回合的上下文',
  instructions: '系統指令',
  preamble: '前置工作區指引',
  tools: '工具定義',
  privacy: '比較範圍',
}
const budgetReasons = {
  'request-bytes': '依請求大小縮減',
  'estimated-input': '依輸入估算縮減',
  'history-budget': '依歷史預算選取',
}

export function HistoryWindowStats({ budget, comparison, sectionVersion }) {
  const plan = budget?.retention,
    summaryBytes = budget?.summaryMessageBytes ?? budget?.summary?.messageBytes,
    suffixBudget = budget?.suffixBudgetBytes ?? budget?.summary?.suffixBudgetBytes
  const expanded = budget?.budgetSource === 'default' && budget.budgetBytes > budget.configuredBytes
  if (
    !expanded &&
    !plan &&
    !comparison &&
    !budget?.deferredSummary &&
    !budget?.outputExcerpts &&
    !count(summaryBytes)
  )
    return null
  const changed = Object.entries(changes)
    .filter(([key]) => comparison?.evidence?.[key] === 'changed')
    .map(([, label]) => label)
  return (
    <details className="neo-history-window-stats">
      <summary>歷史前綴與預算</summary>
      {count(budget?.budgetBytes) && count(budget?.selectedBytes) && (
        <p>
          歷史已選 {fmt(budget.selectedBytes)} / {fmt(budget.budgetBytes)} bytes
          {expanded
            ? ' · 依模型容量擴大'
            : budgetReasons[budget.reason] && ' · ' + budgetReasons[budget.reason]}
        </p>
      )}
      {count(summaryBytes) && count(suffixBudget) && (
        <small>
          摘要訊息 {fmt(summaryBytes)} bytes，後續回合可用 {fmt(suffixBudget)} bytes。
        </small>
      )}
      {budget?.deferredSummary && (
        <small>
          {budget.deferredSummary.reason === 'latest-handoff'
            ? '這一筆保留最近一輪的完整對話，暫未帶入已選摘要。'
            : budget.deferredSummary.reason === 'over-budget'
              ? '已選摘要超過這一筆的可用空間。'
              : '這一筆帶入摘要不會減少輸入。'}
          摘要仍保存在會話中。
        </small>
      )}
      {budget?.outputExcerpts && (
        <small>
          已用可查回的摘錄呈現 {fmt(budget.outputExcerpts.count)} 筆歷史工具結果，這筆少帶{' '}
          {bytes(budget.outputExcerpts.savedBytes)}。
        </small>
      )}
      {plan && count(plan.leadingTurns) && count(plan.recentTurns) && (
        <dl aria-label="歷史保留範圍" className="neo-meter-pairs">
          <dt>較早保留的回合</dt>
          <dd>
            {fmt(plan.leadingTurns)} 輪 · {fmt(plan.leadingBytes)} bytes
          </dd>
          <dt>近期回合</dt>
          <dd>
            {fmt(plan.recentTurns)} 輪 · {fmt(plan.recentBytes)} bytes
          </dd>
          <dt>剩餘空間</dt>
          <dd>{fmt(plan.headroomBytes)} bytes</dd>
        </dl>
      )}
      {comparison?.kind === 'compared' && (
        <>
          <dl className="neo-meter-pairs" aria-label="相鄰請求的歷史比較">
            <dt>共同開頭</dt>
            <dd>
              {fmt(comparison.commonMessages)} 則 · {bytes(comparison.commonBytes)}
            </dd>
            <dt>上筆其餘部分</dt>
            <dd>{bytes(comparison.previous?.suffixBytes)}</dd>
            <dt>本筆其餘部分</dt>
            <dd>{bytes(comparison.current?.suffixBytes)}</dd>
          </dl>
          {comparison.relation === 'append' && (
            <small>
              上筆的 {fmt(comparison.previous?.messages)} 則歷史全部沿用，本筆接續新增{' '}
              {fmt(comparison.current?.suffixMessages)} 則。
              {comparison.previous?.suffixBytes === 1 && '上筆其餘的 1 byte 是 JSON 陣列的結尾符號。'}
            </small>
          )}
          {changed.length > 0 && <small>兩筆之間已變動的項目包括{changed.join('、')}。</small>}
          <small>這是送出時在本機比對的歷史 JSON 大小。實際快取命中 token 以供應商收據為準。</small>
        </>
      )}
      {comparison?.kind === 'restored-count' && (
        <>
          <dl aria-label="已授權的跨重開比對" className="neo-meter-pairs">
            <dt>核對相符的歷史開頭</dt>
            <dd>{fmt(comparison.commonMessages)} 則</dd>
            <dt>這些訊息在本筆的大小</dt>
            <dd>{fmt(comparison.currentCommonJsonBytes)} bytes</dd>
          </dl>
          <small>
            已核對上次保存的輸入檢查點。位元組大小取自本筆表示方式，供應商命中 token 另見用量收據。
            {comparison.verifiedAfterUsage && '這項比較在用量收據保存後才核對完成。'}
          </small>
        </>
      )}
      {sectionVersion !== 2 && comparison && <small>這份舊收據未獨立計數前置的工作區指引。</small>}
      {comparison?.kind === 'unknown' && (
        <small>{reasons[comparison.reason] ?? '這兩筆請求無法比較。'}實際用量仍以供應商回報為準。</small>
      )}
    </details>
  )
}
