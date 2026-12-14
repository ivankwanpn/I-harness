import React, { useState } from 'react'
import { ArrowDown, ArrowUp, Cable, ChevronRight, Cpu, Download, MessageSquare } from 'lucide-react'
import { costText } from './UsagePricing.jsx'
import { UsageNumber } from './UsageCharts.jsx'
import { fields, fmt, rate, rateBasis, sortUsage, usageGroups } from './usage-display.mjs'

import { usageCsv } from './usage-export.mjs'
export { usageCsv }

const groupNames = { providers: '供應商', models: '模型', sessions: '會話' }
const groupIcons = { providers: Cable, models: Cpu, sessions: MessageSquare }
const columns = ['input', 'hit', 'rate', 'miss', 'output', 'total']
function Price({ rows, pending }) {
  if (!rows.length || !rows.some((r) => r.attempts)) return <span className="neo-usage-unknown">未計價</span>
  return rows.map((row, i) => {
    const sub = row.billingAttempts.subscription
    const incomplete = pending || row.pricedAttempts < row.attempts
    const label = row.costs.length
      ? costText(row)
      : sub > 0 && sub === row.attempts
        ? '訂閱'
        : row.billingAttempts.unknown === row.attempts
          ? '計費未知'
          : '未計價'
    return (
      <div key={row.billing ?? i}>
        {label}
        {incomplete && row.costs.length > 0 && <small>已知小計</small>}
        {sub > 0 && sub < row.attempts && <small>含訂閱用量</small>}
      </div>
    )
  })
}

function download(report, group, rows) {
  const url = URL.createObjectURL(
    new Blob([usageCsv(rows, group, report)], { type: 'text/csv;charset=utf-8;' }),
  )
  const link = document.createElement('a')
  link.href = url
  link.download = 'I-Harness-' + group + '-' + report.anchor + '.csv'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 3000)
}

function Values({ usage, prices }) {
  return (
    <>
      {columns.map((k) => (
        <td key={k} data-col={k} title={k === 'rate' ? rateBasis(usage) : undefined}>
          {k === 'rate' ? (
            <>
              {rate(usage.cacheHitRate)}
              {usage.cacheHitRate != null && (
                <span className="neo-usage-rate-bar" aria-hidden="true">
                  <i style={{ width: 100 * usage.cacheHitRate + '%' }} />
                </span>
              )}
            </>
          ) : (
            <UsageNumber usage={usage} field={k} />
          )}
          {k === 'hit' && <small className="neo-usage-compact-only">{rate(usage.cacheHitRate)}</small>}
          {k === 'total' && (
            <div className="neo-usage-compact-only">
              <Price rows={prices} pending={usage.pendingRetrySteps > 0} />
            </div>
          )}
        </td>
      ))}
      <td data-col="price">
        <Price rows={prices} pending={usage.pendingRetrySteps > 0} />
      </td>
    </>
  )
}
export function UsageTable({ report, group, setGroup, select }) {
  const [order, setOrder] = useState({ field: 'total', desc: true })
  const rows = sortUsage(usageGroups(report, group), order.field, order.desc)
  const Icon = groupIcons[group],
    Arrow = order.desc ? ArrowDown : ArrowUp
  return (
    <div className="neo-usage-breakdown">
      <header>
        <h4>用量明細</h4>
        <div className="neo-usage-groups" role="group" aria-label="用量明細分組">
          {Object.entries(groupNames).map(([k, label]) => (
            <button key={k} type="button" aria-pressed={group === k} onClick={() => setGroup(k)}>
              按{label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="neo-usage-export"
          aria-label="匯出用量 CSV"
          title="匯出目前分組的用量 CSV，不含會話標題"
          disabled={!rows.length}
          onClick={() => download(report, group, rows)}
        >
          <Download size={16} />
        </button>
      </header>
      {!rows.length ? (
        <p className="neo-usage-note" role="status">
          {report.issues
            ? '沒有可核對的資料，請檢查來源。'
            : report.sessionOptions.some((s) => s.receipts)
              ? '所選範圍沒有用量收據。'
              : '這個工作區尚未記錄模型用量。'}
        </p>
      ) : (
        <div className="neo-usage-table-scroll">
          <table aria-label={groupNames[group] + '用量明細'}>
            <thead>
              <tr>
                <th scope="col">{groupNames[group]}</th>
                {columns.map((k) => (
                  <th
                    key={k}
                    scope="col"
                    data-col={k}
                    aria-sort={order.field === k ? (order.desc ? 'descending' : 'ascending') : undefined}
                  >
                    <button
                      type="button"
                      onClick={() => setOrder({ field: k, desc: k === order.field ? !order.desc : true })}
                    >
                      {k === 'rate' ? '命中率' : fields[k][0]}
                      {order.field === k && <Arrow size={12} />}
                    </button>
                  </th>
                ))}
                <th scope="col" data-col="price">
                  估算費用
                </th>
                <th scope="col" aria-label="篩選" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} onClick={() => select(group, r.source)}>
                  <th scope="row">
                    <button
                      type="button"
                      title={r.label + ' · ' + r.description}
                      onClick={(e) => {
                        e.stopPropagation()
                        select(group, r.source)
                      }}
                    >
                      <span className="neo-usage-symbol">
                        <Icon size={16} />
                      </span>
                      <span>
                        {r.label}
                        <small>{r.description}</small>
                      </span>
                    </button>
                  </th>
                  {r.usage ? <Values usage={r.usage} prices={r.prices} /> : <td colSpan={7}>來源無法讀取</td>}
                  <td>
                    <ChevronRight size={14} aria-hidden="true" />
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">合計</th>
                <Values usage={report.usage} prices={report.pricing ? [report.pricing] : []} />
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <p className="neo-usage-note">
        {report.usage.comparableAttempts !== report.usage.attempts
          ? '各欄依實際回報分別加總。只有同時回報輸入與命中的嘗試會納入命中率。'
          : '輸入包含命中的 Token。'}
        {report.usage.cacheWriteReports > 0 && '計算未命中量時已包含快取寫入。'}
        {report.usage.cacheWriteTokens != null
          ? '已記錄快取寫入 ' + fmt(report.usage.cacheWriteTokens) + ' Token。'
          : ''}
      </p>
    </div>
  )
}
