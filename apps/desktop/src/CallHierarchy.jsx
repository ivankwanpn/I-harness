import React, { useEffect, useRef, useState } from 'react'
import { ArrowDownLeft, ArrowUpRight, X } from 'lucide-react'

const directions = [
  ['incoming', '誰呼叫它', ArrowDownLeft],
  ['outgoing', '它呼叫誰', ArrowUpRight],
]
const describe = (hit) => hit.path + ':' + hit.line + ':' + hit.column

export function CallHierarchy({ bridge, sessionId, instanceId, file, point, choose }) {
  const [direction, setDirection] = useState(null)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [shown, setShown] = useState(20)
  const serial = useRef(0)
  useEffect(
    () => () => {
      serial.current++
    },
    [],
  )
  function close() {
    serial.current++
    setDirection(null)
    setError('')
    setResult(null)
  }
  async function query(next, rootKey) {
    const mine = ++serial.current
    setDirection(next)
    setShown(20)
    setError('')
    setResult(null)
    try {
      const answer = await bridge.request('services/calls', {
        sessionId,
        query: {
          instanceId,
          path: file.path,
          version: file.version,
          offset: point.offset,
          direction: next,
          ...(rootKey && { rootKey }),
        },
      })
      if (mine === serial.current) setResult(answer)
    } catch (e) {
      if (mine === serial.current) setError(e.message)
    }
  }
  const go = (hit) => choose(hit.path, undefined, true, hit)
  return (
    <>
      {directions.map(([key, label, Icon]) => (
        <button
          type="button"
          key={key}
          className="neo-action"
          aria-pressed={direction === key}
          onClick={() => (direction === key ? close() : void query(key, result?.rootKey))}
        >
          <Icon size={14} />
          {label}
        </button>
      ))}
      {direction && (
        <section className="neo-calls" aria-label="呼叫階層">
          <header>
            <strong>{point.text}</strong>
            {result?.rootKey && <small>{result.calls.length} 個符號</small>}
            <button type="button" className="neo-icon" aria-label="關閉呼叫階層" onClick={close}>
              <X size={14} />
            </button>
          </header>
          {error ? (
            <p role="alert">{error}</p>
          ) : !result ? (
            <p role="status">正在查詢語言服務…</p>
          ) : (
            <>
              {result.roots.length > 1 && (
                <select
                  aria-label="選擇符號"
                  value={result.rootKey ?? ''}
                  onChange={(e) => void query(direction, e.target.value)}
                >
                  <option value="" disabled>
                    選擇要追蹤的符號
                  </option>
                  {result.roots.map((r) => (
                    <option key={r.key} value={r.key}>
                      {r.name} · {describe(r.location)}
                    </option>
                  ))}
                </select>
              )}
              {!result.roots.length && <p role="status">語言服務未辨識出可追蹤的符號。</p>}
              {result.rootKey && !result.calls.length && (
                <p role="status">語言服務在工作區內找不到相符的呼叫。</p>
              )}
              {result.calls.slice(0, shown).map(({ name, detail, location, sites }, index) => (
                <div className="neo-call-item" key={index}>
                  <button type="button" title={detail || name} onClick={() => go(location)}>
                    <span>{name}</span>
                    <small>{describe(location)}</small>
                  </button>
                  {!!sites.length && (
                    <details>
                      <summary>呼叫位置 · {sites.length}</summary>
                      {sites.map((hit, i) => (
                        <button type="button" key={i} onClick={() => go(hit)}>
                          {describe(hit)}
                        </button>
                      ))}
                    </details>
                  )}
                </div>
              ))}
              {shown < result.calls.length && (
                <button className="neo-action" type="button" onClick={() => setShown((n) => n + 20)}>
                  顯示更多
                </button>
              )}
            </>
          )}
        </section>
      )}
    </>
  )
}
