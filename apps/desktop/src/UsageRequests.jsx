import { uiText, useLanguage } from './ui-language.mjs'
import React, { Fragment, useEffect, useState } from 'react'
import { ChevronRight, ChevronDown, Clock3 } from 'lucide-react'
import { modelName, protocolName, providerName } from './usage-display.mjs'
import { ReceiptPricing } from './ReceiptPricing.jsx'

const purposes = { turn: '主回合', aside: '旁問', review: '審閱與核對', summary: '歷史摘要' }
const origins = { 'goal-review': '目標完成核對', 'approval-review': '代審核準' }
const requestKey = (r) =>
  JSON.stringify([r.inputId, r.start, r.step, r.purpose, ...(r.contextRetry === 1 ? [1] : [])])
const outcomes = {
  end: '完成',
  tools: '呼叫工具',
  failed: '失敗',
  stopped: '已停止',
  'retry-pending': '重試結果待確認',
}
const states = {
  complete: '可核對總量',
  partial: '部分回報',
  missing: '未回報',
  invalid: '用量矛盾或超出範圍',
}
const nf = new Intl.NumberFormat('zh-Hant')
const fmt = (n) => (n == null ? '未回報' : nf.format(n))
const receiptClock = (timeZone) =>
  new Intl.DateTimeFormat('zh-Hant', {
    timeZone,
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
const cols = [
  ['input', '輸入'],
  ['cacheRead', '命中'],
  ['cacheMiss', '未命中'],
  ['cacheWrite', '寫入快取'],
  ['output', '輸出'],
  ['total', '總量'],
]
const checkedState = {
  first: '這是開啟比較後的第一筆輸入。',
  unconfirmed: '前一筆輸入無法用原用量收據核對。',
  'out-of-order': '這筆輸入的順序無法銜接既有基準。',
  unavailable: '這次未能讀取或及時核對本機比較基準。',
}
const providerStatus = {
  unknown: '未回報',
  partial: '計數不完整',
  invalid: '計數不一致',
  'no-input': '輸入為零',
  'no-hit': '未命中',
  'partial-hit': '部分命中',
  'all-hit': '全部命中',
}
function Comparison({ value }) {
  if (!value) return <p className="neo-usage-note">這筆收據沒有本機輸入比較紀錄。</p>
  if (!value.previous)
    return (
      <p className="neo-usage-note">
        {checkedState[value.checkpoint?.state] ?? '本次沒有可比較的前一筆輸入。'} 供應商仍可能命中快取。
      </p>
    )
  const p = value.previous,
    common = value.commonMessages,
    prior = value.previousMessages
  const messages =
    common === prior && value.messages >= prior
      ? value.messages === prior
        ? '訊息內容及順序相同'
        : '保留上筆的全部 ' + prior + ' 則訊息，續加 ' + (value.messages - prior) + ' 則'
      : '開頭 ' + common + ' 則訊息相同（上筆 ' + prior + ' 則，本筆 ' + value.messages + ' 則）'
  return (
    <div className="neo-request-comparison">
      <strong>和同會話、同用途的上一個可核對輸入比較</strong>
      <p>
        {messages}。{value.instructionsChanged ? '系統指令有變更' : '系統指令相同'}，
        {value.toolsChanged ? '提供的工具有變更' : '提供的工具相同'}。
        {value.route === 'same'
          ? '模型路由相同。'
          : value.route === 'changed'
            ? '模型路由已變更。'
            : '模型路由無法核對。'}
      </p>
      <small>
        {value.checkpoint?.state === 'restored' && '已在重開後核對原用量收據。'}
        {value.checkpoint?.elapsedMs != null &&
          '兩次送出相隔 ' + numberDuration(value.checkpoint.elapsedMs) + '。'}
        上筆起點 {p.start} · 步驟 {p.step}
        {p.contextRetry === 1 && '（縮減後重送）'}。這裡比較交給模型轉接器的輸入。實際命中 token
        以供應商回報為準。
      </small>
    </div>
  )
}
function numberDuration(ms) {
  if (ms < 1000) return '不到 1 秒'
  return ms < 60000 ? Math.floor(ms / 1000) + ' 秒' : '約 ' + Math.round(ms / 60000) + ' 分鐘'
}
function AttemptFacts({ row: r, priceRevision, reference, onReference, fromRanking = false }) {
  return (
    <div className="neo-request-detail">
      <p className="neo-attempt-heading">
        {r.outcome === 'retry-pending' && (
          <span className="neo-retry-status" role="status">
            <Clock3 size={13} /> 重試結果待確認
          </span>
        )}
        <span>
          {!fromRanking && [r.model, r.profile, r.protocol].filter(Boolean).join(' · ') + ' · '}起點 {r.start}{' '}
          · 步驟 {r.step}
        </span>
      </p>
      <div className="neo-usage-table-scroll">
        <table aria-label="每次模型嘗試的用量">
          <thead>
            <tr>
              <th>嘗試</th>
              {cols.map(([k, t]) => (
                <th key={k}>{t}</th>
              ))}
              <th>回報狀態</th>
            </tr>
          </thead>
          <tbody>
            {r.attempts.map((a) => (
              <tr key={a.attempt}>
                <th>{uiText('第 {attempt} 次', { attempt: a.attempt })}</th>
                {cols.map(([k]) => (
                  <td key={k}>{fmt(a[k])}</td>
                ))}
                <td>{states[a.state]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {r.cacheEvidence && (
        <p>
          <strong>供應商快取</strong> · {providerStatus[r.cacheEvidence.provider.status]}
          {r.cacheEvidence.provider.hitRate != null &&
            '（' + (100 * r.cacheEvidence.provider.hitRate).toFixed(1) + '%）'}
        </p>
      )}
      <Comparison value={r.inputComparison} />
      {r.cacheEvidence?.provider.status === 'no-hit' && (
        <p className="neo-usage-note">
          這筆用量收據沒有記錄未命中的原因。重送會產生新請求，無法驗證當時的快取狀態。
        </p>
      )}
      <ReceiptPricing row={r} revision={priceRevision} reference={reference} onReference={onReference} />
      <details>
        <summary>原收據位置</summary>
        <p>
          本筆輸入 <code>{r.inputId}</code> · 起點 {r.start} · 步驟 {r.step}
        </p>
        {r.inputComparison?.previous && (
          <p>
            比較用的上筆輸入 <code>{r.inputComparison.previous.inputId}</code> · 起點{' '}
            {r.inputComparison.previous.start} · 步驟 {r.inputComparison.previous.step}
            {r.inputComparison.previous.contextRetry === 1 && '（縮減後重送）'}
          </p>
        )}
      </details>
    </div>
  )
}
export function UsageRequests({ bridge, sessionId, revision, scope, expectedVersion, refresh, receipt }) {
  const language = useLanguage()
  const clock = React.useMemo(() => receiptClock(scope?.timeZone), [scope?.timeZone, revision, language])
  const [open, toggle] = useState(!!receipt),
    [purpose, filter] = useState(''),
    [history, setHistory] = useState({ revision, pages: [null] }),
    [page, setPage] = useState(null),
    [error, issue] = useState(''),
    [selected, choose] = useState(null),
    [reference, setReference] = useState(null),
    [nonce, reload] = useState(0)
  const cursors = history.revision === revision ? history.pages : [null],
    cursor = cursors.at(-1)
  function remember(next) {
    setHistory((prev) => ({
      revision,
      pages: typeof next === 'function' ? next(prev.revision === revision ? prev.pages : [null]) : next,
    }))
  }
  function first() {
    remember([null])
    setReference(null)
    choose(null)
    reload((i) => i + 1)
  }
  useEffect(() => {
    let current = true
    if (!open) return
    issue('')
    setPage(null)
    bridge
      .request('usage/requests', {
        sessionId,
        ...(scope && { filter: scope }),
        ...(expectedVersion && { expectedVersion }),
        ...(receipt && { receipt }),
        limit: 12,
        prices: 'configured',
        ...(purpose && { purpose }),
        ...(cursor && { cursor }),
      })
      .then(
        (v) => {
          if (current) setPage(v)
        },
        (e) => {
          if (current)
            issue({
              message: e.message ?? '無法讀取用量收據。',
              stale: ['USAGE_SNAPSHOT_CHANGED', 'USAGE_TIME_ZONE_CHANGED'].includes(e.code),
            })
        },
      )
    return () => {
      current = false
    }
  }, [bridge, sessionId, revision, open, cursor, purpose, nonce, scope, expectedVersion, receipt])
  async function compareReference(rowKey, enabled) {
    if (!enabled) {
      setReference(null)
      return
    }
    if (!page?.priceCursor) return
    const task = { rowKey, cursor: page.priceCursor, state: 'loading' }
    setReference(task)
    try {
      const [inputId, start, step, originalPurpose, contextRetry] = JSON.parse(rowKey)
      const result = await bridge.request('usage/requests', {
        sessionId,
        ...(scope && { filter: scope }),
        ...(expectedVersion && { expectedVersion }),
        ...(receipt && { receipt }),
        referenceFor: {
          inputId,
          start,
          step,
          purpose: originalPurpose,
          ...(contextRetry === 1 && { contextRetry }),
        },
        limit: 12,
        cursor: task.cursor,
        prices: 'deepseek-public',
        ...(purpose && { purpose }),
      })
      const item = result.rows.find((r) => requestKey(r) === rowKey)
      if (!item?.publicReference || result.priceCursor !== task.cursor)
        throw Error('這筆收據的試算來源已變更。請重新載入第一頁。')
      setReference((current) =>
        current === task ? { ...task, state: 'ready', quote: item.publicReference } : current,
      )
    } catch (e) {
      setReference((current) =>
        current === task ? { ...task, state: 'error', error: e.message || '無法讀取公開牌價。' } : current,
      )
    }
  }
  const problem = error && (
    <p role="alert">
      {error.message}{' '}
      <button type="button" onClick={error.stale && refresh ? refresh : first}>
        {error.stale && refresh ? '更新用量' : '重新載入第一頁'}
      </button>
    </p>
  )
  if (receipt) {
    const row = page?.rows[0]
    if (problem) return problem
    if (!page) return <p role="status">正在核對這筆收據…</p>
    if (!row || page.rows.length !== 1) return <p role="alert">無法核對這筆收據，請更新用量。</p>
    return (
      <AttemptFacts
        fromRanking
        row={row}
        priceRevision={page.priceRevision}
        reference={
          reference?.rowKey === requestKey(row) && reference.cursor === page.priceCursor ? reference : null
        }
        onReference={(enabled) => compareReference(requestKey(row), enabled)}
      />
    )
  }
  return (
    <details
      className="neo-usage-requests"
      onToggle={(e) => {
        if (e.target === e.currentTarget) toggle(e.currentTarget.open)
      }}
    >
      <summary>逐筆模型請求與重試</summary>
      {open && (
        <>
          <div className="neo-usage-controls">
            <label>
              用途
              <select
                aria-label="請求用途"
                value={purpose}
                onChange={(e) => {
                  filter(e.target.value)
                  first()
                }}
              >
                <option value="">全部用途</option>
                {Object.entries(purposes).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {error ? (
            problem
          ) : !page ? (
            <p role="status">讀取已提交的用量收據…</p>
          ) : (
            <>
              {page.unconfirmedJobs > 0 && (
                <p className="neo-usage-note">
                  此會話有 {page.unconfirmedJobs} 筆背景模型工作尚無最終用量收據。已核對的嘗試仍會列出。
                </p>
              )}
              {page.rows.length ? (
                <>
                  <div className="neo-usage-table-scroll">
                    <table aria-label="逐筆模型請求">
                      <thead>
                        <tr>
                          <th>記錄時間與用途</th>
                          <th>模型</th>
                          <th>快取命中</th>
                          <th>未命中</th>
                          <th>輸出</th>
                          <th>總量</th>
                        </tr>
                      </thead>
                      <tbody>
                        {page.rows.map((r) => {
                          const rowKey = requestKey(r)
                          const expanded = selected === rowKey,
                            Icon = expanded ? ChevronDown : ChevronRight
                          return (
                            <Fragment key={rowKey}>
                              <tr>
                                <th>
                                  <button
                                    type="button"
                                    aria-expanded={expanded}
                                    onClick={() => {
                                      setReference(null)
                                      choose(expanded ? null : rowKey)
                                    }}
                                  >
                                    <Icon size={13} />
                                    {r.recordedAt ? (
                                      <time dateTime={r.recordedAt}>
                                        {clock.format(new Date(r.recordedAt))}
                                      </time>
                                    ) : (
                                      '無時間紀錄'
                                    )}{' '}
                                    · {origins[r.origin] ?? purposes[r.purpose]}
                                  </button>
                                  <small>
                                    {outcomes[r.outcome]} · 步驟 {r.step}
                                    {r.contextRetry === 1 && ' · 縮減後重送'} ·{' '}
                                    {uiText('{count} 次嘗試', { count: r.attempts.length })}
                                  </small>
                                </th>
                                <td>
                                  {r.model ?? '未記錄'}
                                  <small>
                                    {r.profile ?? '直接連線'} · {r.protocol ?? '未記錄協議'}
                                  </small>
                                </td>
                                {['cacheRead', 'cacheMiss', 'output', 'total'].map((k) => (
                                  <td key={k}>
                                    {r.totals[k] == null && r.coverage[k] > 0 ? '超出範圍' : fmt(r.totals[k])}
                                    {r.coverage[k] > 0 && r.coverage[k] < r.attempts.length && (
                                      <small>
                                        {uiText('{reported}／{total} 次', {
                                          reported: r.coverage[k],
                                          total: r.attempts.length,
                                        })}
                                      </small>
                                    )}
                                  </td>
                                ))}
                              </tr>
                              {expanded && (
                                <tr>
                                  <td colSpan={6}>
                                    <AttemptFacts
                                      row={r}
                                      priceRevision={page.priceRevision}
                                      reference={
                                        reference?.rowKey === rowKey && reference.cursor === page.priceCursor
                                          ? reference
                                          : null
                                      }
                                      onReference={(on) => compareReference(rowKey, on)}
                                    />
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                  <div className="neo-request-paging">
                    <small>
                      {page.offset + 1}–{page.offset + page.rows.length} ／ {page.totalRequests} 筆
                    </small>
                    {cursors.length > 1 && (
                      <button type="button" onClick={() => remember((h) => h.slice(0, -1))}>
                        上一頁
                      </button>
                    )}
                    {page.next && (
                      <button type="button" onClick={() => remember((h) => [...h, page.next])}>
                        較早的請求
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <p className="neo-usage-note">沒有符合用途的已提交收據。</p>
              )}
            </>
          )}
        </>
      )}
    </details>
  )
}

// Each row opens the matching measured request in place. A day may contain
// several sessions and each measured request may contain several attempts.
export function UsageHighlights({ report, bridge, scope, revision, refresh }) {
  const language = useLanguage()
  const clock = React.useMemo(() => receiptClock(report.timeZone), [report.timeZone, language])
  const [active, expand] = useState(null)
  if (!report.highestMisses?.length) return null
  const titles = new Map(report.sessionOptions.map((r) => [r.sessionId, r.title || r.sessionId]))
  return (
    <div className="neo-misses">
      <h4>當日未命中量最高的請求</h4>
      <p className="neo-usage-note">
        按已回報的未命中 Token 列出前五筆。各模型的計價方式可能不同，點選可核對單筆收據。
      </p>
      <ol>
        {report.highestMisses.map((row) => {
          const opened = active === row.digest,
            Icon = opened ? ChevronDown : ChevronRight
          return (
            <li key={row.digest}>
              <button
                type="button"
                className="neo-miss-row"
                onClick={() => expand(opened ? null : row.digest)}
                aria-expanded={opened}
              >
                <Icon size={15} />
                <span className="neo-miss-source">
                  <strong>
                    {modelName(row)} · {providerName(row)}
                  </strong>
                  <small>
                    {protocolName(row)} · {purposes[row.purpose]} · {titles.get(row.sessionId)}
                    {row.pendingRetry && !opened && ' · 重試結果待確認'}
                  </small>
                </span>
                <time dateTime={row.at}>{clock.format(new Date(row.at))}</time>
                <span className="neo-miss-count">
                  <strong>
                    {fmt(row.cacheMissExact ? BigInt(row.cacheMissExact) : row.cacheMissTokens)}
                  </strong>{' '}
                  Token
                  {row.cacheMissReports < row.attempts && (
                    <small>
                      已知{' '}
                      {uiText('{reported}／{total} 次', {
                        reported: row.cacheMissReports,
                        total: row.attempts,
                      })}
                    </small>
                  )}
                </span>
              </button>
              {opened && (
                <UsageRequests
                  bridge={bridge}
                  sessionId={row.sessionId}
                  revision={revision}
                  scope={scope}
                  expectedVersion={row.expectedVersion}
                  receipt={row.digest}
                  refresh={refresh}
                />
              )}
            </li>
          )
        })}
      </ol>
    </div>
  )
}
