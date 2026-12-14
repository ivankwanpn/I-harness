import React, { useEffect, useState } from 'react'

const reasons = {
  'request-bytes': '請求超過位元組上限',
  'estimated-input': '預估輸入超過模型容量',
  'provider-rejected': '供應商在輸出前明確拒絕這筆輸入',
}
const format = (n) => n.toLocaleString('zh-Hant')
const list = { kind: 'list', cursor: 0, limit: 8 }

function EvidencePages({ bridge, sessionId, reading }) {
  const [query, select] = useState(list),
    [page, setPage] = useState(null),
    [cursor, setCursor] = useState(0),
    [selectedRecord, setSelectedRecord] = useState(null)
  useEffect(() => {
    let active = true
    setPage(null)
    const { inputId, start, step, contextRetry } = reading
    bridge
      .request('context/turn-evidence', {
        sessionId,
        receipt: { inputId, start, step, ...(contextRetry === 1 && { contextRetry }) },
        query,
      })
      .then(
        (value) => {
          if (active) setPage(value ?? { kind: 'unavailable' })
        },
        () => {
          if (active) setPage({ kind: 'unavailable' })
        },
      )
    return () => {
      active = false
    }
  }, [bridge, sessionId, reading.inputId, reading.start, reading.step, reading.contextRetry, query])
  const listAt = (n) => {
    setCursor(n)
    setSelectedRecord(null)
    select({ ...list, cursor: n })
  }
  if (!page) return <p role="status">正在讀取會話紀錄…</p>
  if (page.kind === 'unavailable')
    return (
      <div>
        {selectedRecord && (
          <p>
            呼叫 <code>{selectedRecord.callId}</code> · 當時結果{' '}
            {selectedRecord.isError ? (selectedRecord.errorCode ?? '工具失敗') : '已完成'}
          </p>
        )}
        <p role="status">目前無法核對原文。保留當時記錄的結果，沒有重新執行工具。</p>
        {query.kind === 'read' && (
          <button type="button" className="neo-action" onClick={() => listAt(cursor)}>
            返回工具清單
          </button>
        )}
      </div>
    )
  if (page.kind === 'read')
    return (
      <div className="neo-evidence-page">
        <button type="button" className="neo-action" onClick={() => listAt(cursor)}>
          返回工具清單
        </button>
        <small>
          {page.tool} · {page.field === 'arguments' ? '呼叫參數' : '原始結果'} · 紀錄{' '}
          {page.field === 'arguments' ? page.request : page.resultRevision}
        </small>
        <div className="neo-evidence-identity">
          呼叫 <code>{page.callId}</code> · 當時結果{' '}
          {page.isError ? (page.errorCode ?? '工具失敗') : '已完成'}
        </div>
        {page.fieldSha256 && (
          <details className="neo-evidence-integrity">
            <summary>原文已讀取 · {format(page.fieldBytes)} bytes</summary>
            <p>
              完整原文 SHA-256 <code>{page.fieldSha256}</code>
            </p>
            <p>
              會話紀錄 <code>{page.field === 'arguments' ? page.requestAnchor : page.resultAnchor}</code>
            </p>
          </details>
        )}
        <pre tabIndex="0" aria-label="工具紀錄原文">
          {page.text}
        </pre>
        {page.nextOffset != null && (
          <button
            type="button"
            className="neo-action"
            onClick={() => select({ ...query, offset: page.nextOffset })}
          >
            下一段
          </button>
        )}
      </div>
    )
  return (
    <div>
      <ol className="neo-evidence-rows">
        {page.records.map((r) => (
          <li key={r.request + '/' + r.callId}>
            <div>
              <strong>{r.tool}</strong>
              <small>
                {' '}
                紀錄 {r.resultRevision} · {r.isError ? (r.errorCode ?? '工具失敗') : '已完成'}
              </small>
              <code className="neo-evidence-call" aria-label="工具呼叫識別碼">
                {r.callId}
              </code>
            </div>
            <div>
              {[
                ['arguments', '參數'],
                ['result', '原始結果'],
              ].map(([field, label]) => (
                <button
                  type="button"
                  className="neo-action"
                  key={field}
                  onClick={() => {
                    setSelectedRecord(r)
                    select({
                      kind: 'read',
                      request: r.request,
                      callId: r.callId,
                      field,
                      offset: 0,
                      limit: 2048,
                    })
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </li>
        ))}
      </ol>
      {cursor > 0 && (
        <button className="neo-action" type="button" onClick={() => listAt(Math.max(0, cursor - list.limit))}>
          上一頁
        </button>
      )}
      {page.nextCursor != null && (
        <button className="neo-action" type="button" onClick={() => listAt(page.nextCursor)}>
          下一頁
        </button>
      )}
    </div>
  )
}

export function ActiveTurnEvidence({ bridge, view }) {
  const [open, setOpen] = useState(false)
  const row = view?.lastReading,
    cut = row?.activeContext
  if (!cut || (view.live && view.live.inputId !== row.inputId)) return null
  const atCut = row.step === cut.step && row.contextRetry === cut.contextRetry
  return (
    <section className="neo-input-meter neo-active-evidence" aria-label="本回合工具紀錄">
      <h3>本回合工具紀錄</h3>
      <p>{reasons[cut.reason]}。送給模型的上下文已縮減，原始工具紀錄保留在本機。</p>
      <p>
        {format(cut.coveredBatches)} 批工具呼叫 · {format(cut.coveredCalls)} 筆結果 ·{' '}
        {format(cut.coveredErrors)} 筆失敗
      </p>
      {atCut && Number.isSafeInteger(cut.beforeBodyBytes) && Number.isSafeInteger(row.bodyBytes) && (
        <small>
          請求大小 {format(cut.beforeBodyBytes)} → {format(row.bodyBytes)} bytes
        </small>
      )}
      <button type="button" className="neo-action" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? '收起原始紀錄' : '查看原始紀錄'}
      </button>
      {open && <EvidencePages bridge={bridge} sessionId={view.sessionId} reading={row} />}
    </section>
  )
}
