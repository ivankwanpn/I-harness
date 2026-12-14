import { uiText } from './ui-language.mjs'
import React, { useEffect, useState } from 'react'
import { FileSearch, FileText } from 'lucide-react'
export function GoalSources({ bridge, sessionId, run, openSource }) {
  const [open, toggle] = useState(false),
    [pages, stack] = useState([null]),
    [page, show] = useState(null),
    [error, issue] = useState('')
  const before = pages.at(-1)
  useEffect(() => {
    let active = true,
      queued = false,
      reading = false
    if (!open) return
    show(null)
    issue('')
    const refresh = async () => {
      if (reading) {
        queued = true
        return
      }
      reading = true
      try {
        do {
          queued = false
          const p = await bridge.request('goal-run/sources', {
            sessionId,
            runId: run.runId,
            ...(before != null && { before }),
          })
          if (active) {
            show(p)
            issue('')
          }
        } while (active && queued)
      } catch (e) {
        if (active) issue(e.message)
      } finally {
        reading = false
      }
    }
    const off = bridge.onEvent((e) => {
      if (
        before == null &&
        e.sessionId === sessionId &&
        e.record?.fact.type === 'tool/result' &&
        e.record.fact.inputId === run.current
      )
        void refresh()
    })
    void refresh()
    return () => {
      active = false
      off()
    }
  }, [bridge, sessionId, run.runId, run.round, run.phase, run.current, open, before])
  return (
    <details className="neo-goal-sources" onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>本次工作讀過的來源</summary>
      {open && (
        <>
          {error ? (
            <p role="alert">{error}</p>
          ) : !page ? (
            <small role="status">讀取來源紀錄…</small>
          ) : (
            <>
              {page.items.length === 0 && <small>尚無可定位的讀檔或搜尋紀錄。</small>}
              {page.items.map((e) => (
                <button
                  className="neo-goal-source"
                  type="button"
                  key={e.id}
                  onClick={() => openSource(e.source)}
                >
                  {['search', 'references'].includes(e.coverage?.kind) ? (
                    <FileSearch size={15} />
                  ) : (
                    <FileText size={15} />
                  )}
                  <span>{e.label}</span>
                  <small>{uiText('第 {round} 輪', { round: e.round })}</small>
                </button>
              ))}
              {(pages.length > 1 || page.next) && (
                <div className="neo-price-actions">
                  {pages.length > 1 && (
                    <button type="button" onClick={() => stack((v) => v.slice(0, -1))}>
                      上一頁
                    </button>
                  )}
                  {page.next && (
                    <button type="button" onClick={() => stack((v) => [...v, page.next])}>
                      較早的來源
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </details>
  )
}
