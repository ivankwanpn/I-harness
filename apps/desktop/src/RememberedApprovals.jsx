import { uiText } from './ui-language.mjs'
import { toolLabel } from './RecordedTool.jsx'
import React, { useEffect, useState } from 'react'
export function RememberedApprovals({ bridge, id }) {
  const [rows, set] = useState([]),
    [error, issue] = useState(''),
    [v, refresh] = useState(0)
  useEffect(() => {
    if (!id) return
    let live = true
    const off = bridge.onEvent((e) => {
      if (e.sessionId === id && e.type === 'approval/grants-changed') refresh((i) => i + 1)
    })
    bridge.request('approval/grants', { sessionId: id }).then(
      (r) => {
        if (live) set(r)
      },
      (e) => {
        if (live) issue(e.message)
      },
    )
    return () => {
      live = false
      off()
    }
  }, [bridge, id, v])
  if (!rows.length && !error) return null
  return (
    <section className="neo-permission-grants">
      <h4>本會話已記住的核準</h4>
      {rows.map((r) => (
        <div className="neo-setting-row" key={r.id}>
          <span>
            <span title={r.tool}>{toolLabel(r.tool)}</span>
            <small>
              {r.remaining == null ? '本視窗開啟期間' : uiText('還可使用 {count} 次', { count: r.remaining })}
            </small>
          </span>
          <button
            type="button"
            onClick={() =>
              bridge.request('approval/revoke', { sessionId: id, grant: r.id }).then(
                () => refresh((i) => i + 1),
                (e) => issue(e.message),
              )
            }
          >
            撤回
          </button>
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
