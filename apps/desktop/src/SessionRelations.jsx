import { uiText } from './ui-language.mjs'
import React, { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, GitBranch, MessageSquareText, RefreshCw } from 'lucide-react'

const status = {
  accepted: '已受理',
  running: '執行中',
  output: '正在接收輸出',
  draining: '正在結算',
  completed: '已完成',
  failed: '失敗',
  stopped: '已停止',
  incomplete: '未完成',
  unconfirmed: '狀態未核對',
}
const triggers = {
  operator: '手動審閱',
  'approved-tool': '工具委派',
  'approval-review': '權限代審',
  'goal-review': '目標核對',
}
const cut = (r) =>
  r.sourceAnchor.startsWith('0.')
    ? '從空會話建立'
    : (r.boundary === 'before' ? '提問之前' : '至已完成的回答') + ' · 紀錄 ' + r.sourceAnchor.split('.')[0]
const clock = new Intl.DateTimeFormat('zh-Hant', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
})
const evidenceLabel = (e) =>
  e?.kind === 'workspace'
    ? '工作區快照'
    : e?.kind === 'proposal'
      ? '提案 ' +
        e.revision.slice(0, 8) +
        (e.comparison === 'same' ? ' · 目前提交' : e.comparison === 'different' ? ' · 其他提交' : ' · 未比對')
      : ''
const when = (at) =>
  typeof at === 'string' && Number.isFinite(Date.parse(at)) ? clock.format(new Date(at)) : ''
const notice = (e) =>
  e?.code === 'STALE_RELATIONS_CURSOR' ? '清單已變更，請重新整理後繼續。' : e?.message || '無法取得會話關係。'

export function SessionRelations({ bridge, view, navigate }) {
  const { sessionId, birth } = view
  const [page, setPage] = useState(null),
    [loading, setLoading] = useState(false),
    [acting, setActing] = useState(false),
    [problem, issue] = useState(''),
    [review, setReview] = useState(null)
  const listRequest = useRef(0),
    actionRequest = useRef(0)
  const busy = loading || acting
  async function load(cursor) {
    const token = ++listRequest.current
    setLoading(true)
    issue('')
    try {
      const data = await bridge.request('relations/page', {
        sessionId,
        birth,
        ...(cursor && { cursor }),
        limit: 16,
      })
      if (token !== listRequest.current) return
      setPage((prior) => ({ ...data, rows: cursor && prior ? [...prior.rows, ...data.rows] : data.rows }))
    } catch (e) {
      if (token === listRequest.current) issue(notice(e))
    } finally {
      if (token === listRequest.current) setLoading(false)
    }
  }
  useEffect(() => {
    if (birth) void load()
    else {
      setPage(null)
      setLoading(false)
      issue('')
    }
  }, [bridge, sessionId, birth, view.relationsRevision])
  useEffect(
    () => () => {
      listRequest.current++
      actionRequest.current++
    },
    [bridge, sessionId, birth],
  )
  async function open(row, kind) {
    const token = ++actionRequest.current
    setActing(true)
    issue('')
    try {
      if (kind === 'review') {
        const evidence = await bridge.request('relations/review', { sessionId, birth, jobId: row.jobId })
        if (token === actionRequest.current) setReview(evidence)
      } else {
        const dest = await bridge.request('relations/target', {
          sessionId,
          birth,
          target:
            kind === 'review-origin'
              ? { kind, jobId: row.jobId }
              : { kind, sessionId: row.sessionId, birth: row.birth },
        })
        if (token === actionRequest.current) navigate(dest)
      }
    } catch (e) {
      if (token === actionRequest.current) issue(notice(e))
    } finally {
      if (token === actionRequest.current) setActing(false)
    }
  }
  return (
    <section className="neo-side-content neo-session-relations" aria-label="相關會話">
      <header>
        <h3>相關會話</h3>
        <button
          type="button"
          className="neo-icon"
          title="重新整理關係"
          aria-label="重新整理關係"
          disabled={busy || !birth}
          onClick={() => {
            setReview(null)
            void load()
          }}
        >
          <RefreshCw size={15} />
        </button>
      </header>
      {!birth && <p>會話建立後，即可在這裡查看來源、分支和委派審閱。</p>}
      {problem && <p role="alert">{problem}</p>}
      {busy && <small role="status">正在核對紀錄…</small>}
      {review ? (
        <div className="neo-relation-review">
          <button type="button" className="neo-action" onClick={() => setReview(null)}>
            <ArrowLeft size={14} /> 返回清單
          </button>
          <h4>{triggers[review.trigger] ?? '唯讀審閱'}</h4>
          <small>
            {status[review.status] ?? '狀態未核對'} · {review.jobId.slice(0, 12)}
          </small>
          <p>這是唯讀審閱。完成代表已收到審閱結果，工作區檔案不會因此變更。</p>
          {review.relatedAnchor && (
            <button
              type="button"
              className="neo-action"
              disabled={acting}
              onClick={() => open(review, 'review-origin')}
            >
              回到委派的工具呼叫
            </button>
          )}
          {review.trigger === 'approved-tool' && !review.relatedAnchor && (
            <small>原始委派呼叫尚無可核對的回傳紀錄。</small>
          )}
          {review.evidence && <small aria-label="審閱來源">{evidenceLabel(review.evidence)}</small>}
          {review.sources?.length > 0 && (
            <details className="neo-relation-sources">
              <summary>{uiText('送審的檔案片段（{count}）', { count: review.sources.length })}</summary>
              <ul>
                {review.sources.map((s, i) => (
                  <li key={s.path + '/' + s.offset + '/' + i}>
                    <strong>{s.path}</strong>
                    <small>
                      從 byte {s.offset} 起，共 {s.bytes} / {s.totalBytes} bytes
                    </small>
                    {s.blob && (
                      <small>
                        Git blob <code>{s.blob}</code> ·{' '}
                        {s.comparison === 'same'
                          ? '目前內容相同'
                          : s.comparison === 'different'
                            ? '目前內容已變更'
                            : s.comparison === 'unavailable'
                              ? '目前無法取得此檔案'
                              : '未比對目前檔案'}
                      </small>
                    )}
                    {s.excerptSha256 ? (
                      <small>
                        送審片段 SHA-256 <code>{s.excerptSha256}</code>
                      </small>
                    ) : (
                      <small>未記錄送審片段的 SHA-256。</small>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {review.result !== undefined ? (
            <pre aria-label="已記錄的審閱結果">{review.result}</pre>
          ) : (
            <p>尚無可核對的審閱結果。</p>
          )}
          {review.lastObservedStatus && (
            <p>
              上次記錄為「{status[review.lastObservedStatus] ?? review.lastObservedStatus}
              」，目前執行狀態尚未核對。
            </p>
          )}
          {review.incomplete && <p role="status">工作紀錄可能不完整，只顯示已核對的部分。</p>}
          {review.code && <code>{review.code}</code>}
        </div>
      ) : (
        page && (
          <>
            <h4>來源</h4>
            {!page.source ? (
              <p>這個會話沒有分支來源紀錄。</p>
            ) : page.source.kind === 'unavailable' ? (
              <p>來源目前無法核對，已保存的分支歷史仍可閱覽。</p>
            ) : (
              <button
                type="button"
                className="neo-relation-row"
                disabled={acting}
                onClick={() => open(page.source, 'source')}
              >
                <GitBranch size={16} />
                <span>
                  {page.source.title || page.source.sessionId}
                  <small>{cut(page.source)}</small>
                </span>
                <ArrowUpRight size={14} />
              </button>
            )}
            <h4>
              直接分支與審閱 <small>{page.total}</small>
            </h4>
            {page.rows.map((row) =>
              row.kind === 'fork' ? (
                <button
                  type="button"
                  className="neo-relation-row"
                  key={row.birth}
                  disabled={acting}
                  onClick={() => open(row, 'fork')}
                >
                  <GitBranch size={16} />
                  <span>
                    {row.title || row.sessionId}
                    <small>
                      會話分支 · {cut(row)} {row.createdAt && ' · ' + when(row.createdAt)}
                    </small>
                  </span>
                  <ArrowUpRight size={14} />
                </button>
              ) : (
                <button
                  type="button"
                  className="neo-relation-row"
                  key={row.jobId}
                  disabled={acting}
                  onClick={() => open(row, 'review')}
                >
                  <MessageSquareText size={16} />
                  <span>
                    {triggers[row.trigger] ?? '唯讀審閱'}
                    <small>
                      {status[row.status] ?? '狀態未核對'} {row.createdAt && ' · ' + when(row.createdAt)} ·{' '}
                      {row.jobId.slice(0, 12)}
                      {row.evidence && ' · ' + evidenceLabel(row.evidence)}
                    </small>
                  </span>
                </button>
              ),
            )}
            {!page.rows.length && <p>沒有查到直接分支或委派審閱。</p>}
            {page.incomplete && <p role="status">部分紀錄無法核對，清單可能不完整。</p>}
            {page.nextCursor && (
              <button
                type="button"
                className="neo-action"
                disabled={busy}
                onClick={() => load(page.nextCursor)}
              >
                顯示更多
              </button>
            )}
          </>
        )
      )}
    </section>
  )
}
