import { uiText } from './ui-language.mjs'
import React, { useEffect, useRef, useState } from 'react'
export function RelatedCodeSearch({ bridge, sessionId, showJob }) {
  const [text, setText] = useState(''),
    [directory, setDirectory] = useState(''),
    [error, issue] = useState(''),
    [busy, pending] = useState(false)
  const intent = useRef(null),
    alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  async function search(e) {
    e.preventDefault()
    if (!text.trim() || busy) return
    const query = { text: text.trim(), ...(directory.trim() && { directory: directory.trim() }) },
      key = JSON.stringify(query)
    if (intent.current?.key !== key) intent.current = { key, id: crypto.randomUUID() }
    pending(true)
    issue('')
    try {
      const j = await bridge.request('related/start', { sessionId, operationId: intent.current.id, query })
      if (alive.current) {
        intent.current = null
        showJob(j.id)
      }
    } catch (e) {
      if (alive.current) issue(e.message)
    } finally {
      if (alive.current) pending(false)
    }
  }
  return (
    <form className="neo-related-form" onSubmit={search} aria-label="相關程式碼搜尋">
      <label>
        詞語或識別字
        <input
          aria-label="程式碼檢索詞"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="例如 invoice total"
        />
      </label>
      <label>
        限制目錄（選填）
        <input
          aria-label="檢索目錄"
          value={directory}
          onChange={(e) => setDirectory(e.target.value)}
          placeholder="src"
        />
      </label>
      <button className="neo-action" type="submit" disabled={busy || !text.trim()}>
        查找相關程式碼
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  )
}
export function RelatedResults({ bridge, sessionId, id, choose }) {
  const [cursor, setCursor] = useState(null),
    previous = useRef([]),
    [p, show] = useState(null),
    [err, issue] = useState('')
  useEffect(() => {
    let active = true
    show(null)
    issue('')
    bridge.request('related/page', { sessionId, query: { id, ...(cursor && { cursor }) } }).then(
      (p) => {
        if (active) show(p)
      },
      (e) => {
        if (active) issue(e.message)
      },
    )
    return () => {
      active = false
    }
  }, [bridge, sessionId, id, cursor])
  if (!p || p.status !== 'completed')
    return <p role={err ? 'alert' : 'status'}>{err || p?.message || '正在讀取原檢索結果…'}</p>
  const c = p.coverage
  return (
    <section className="neo-ref-results" aria-label="相關程式碼結果">
      <h3>
        相關程式碼 <small>{p.total}</small>
      </h3>
      <p>
        {p.text} ·{' '}
        {p.source === 'proposal' ? 'Git 提案 ' + p.revision.slice(0, 10) : '工作區，各檔案依讀取時的版本'}
        {p.directory && ' · ' + p.directory}
      </p>
      <p>
        依識別字、路徑與內容排序。已索引 {c.indexed}／{c.considered} 個一般檔案。
      </p>
      {c.oversized ||
      c.binary ||
      c.unreadable ||
      c.changedDuringRead ||
      c.unsupported ||
      c.skippedNames ||
      c.unreadableDirectories ? (
        <small>
          未納入：過大 {c.oversized}、二進位或非文字 {c.binary}、無法讀取 {c.unreadable}、讀取時變更{' '}
          {c.changedDuringRead}、特殊檔案 {c.unsupported}、無法表示的名稱 {c.skippedNames}、無法列出的目錄{' '}
          {c.unreadableDirectories}。
        </small>
      ) : null}
      {!p.total && <p>在這次已索引的範圍內找不到相關片段。</p>}
      <ul>
        {p.hits.map((h) => (
          <li key={h.path + ':' + h.startByte}>
            <button
              type="button"
              className="neo-action"
              onClick={() =>
                choose(h.path, p.revision ?? undefined, true, {
                  path: h.path,
                  version: h.version,
                  line: h.startLine,
                  offset: h.startByte,
                  matchBytes: h.endByte - h.startByte,
                  previewOffset: h.startByte,
                  preview: h.text,
                })
              }
            >
              {h.path} · {uiText('第 {start}–{end} 行', { start: h.startLine, end: h.endLine })}
            </button>
            <small>
              {h.symbol || '原始碼片段'} · {h.version.slice(0, 10)} · 位元組 {h.startByte}–{h.endByte}
            </small>
            <pre>
              <code>{h.text}</code>
            </pre>
          </li>
        ))}
      </ul>
      {(cursor || p.nextCursor) && (
        <div className="neo-recorded-paging">
          {cursor && <button onClick={() => setCursor(previous.current.pop() ?? null)}>上一頁</button>}
          <span>
            {p.start + 1}–{p.start + p.hits.length} / {p.total}
          </span>
          {p.nextCursor && (
            <button
              onClick={() => {
                previous.current.push(cursor)
                setCursor(p.nextCursor)
              }}
            >
              下一頁
            </button>
          )}
        </div>
      )}
    </section>
  )
}
