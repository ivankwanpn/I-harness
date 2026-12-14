import React, { useEffect, useState } from 'react'

const format = (value) => (value == null ? '' : String(value))

export function DefinitionWaitSettings({ bridge, workspace }) {
  const [entry, change] = useState(null),
    [error, issue] = useState(''),
    [saving, save] = useState(false)
  const [version, reload] = useState(0)
  useEffect(() => {
    let live = true,
      latest = 0
    function refresh(force) {
      const request = ++latest
      bridge.request('services/definition-wait').then(
        (next) => {
          if (!live || latest !== request) return
          change((prev) => {
            if (!force && prev && prev.revision > next.revision) return prev
            if (!force && prev && prev.text !== format(prev.timeoutMs)) {
              return { ...prev, stale: prev.revision !== next.revision }
            }
            return { ...next, text: format(next.timeoutMs), stale: false }
          })
          issue('')
        },
        (e) => {
          if (live && latest === request) issue(e.message)
        },
      )
    }
    refresh(true)
    const off = bridge.onEvent((event) => {
      if (event.type === 'services/definition-wait-changed') refresh(false)
    })
    return () => {
      live = false
      off()
    }
  }, [bridge, workspace, version])

  async function submit(event) {
    event.preventDefault()
    if (!entry || saving || entry.stale) return
    save(true)
    try {
      const next = await bridge.request('services/definition-wait/set', {
        revision: entry.revision,
        timeoutMs: entry.text === '' ? null : Number(entry.text),
      })
      change({ ...next, text: format(next.timeoutMs), stale: false })
      issue('')
    } catch (e) {
      issue(e.message)
    } finally {
      save(false)
    }
  }

  return (
    <details className="neo-definition-wait">
      <summary>尋找定義的等候時間</summary>
      <p>套用於這個工作區的下一次查詢。留白可持續等候。變更不會重啟語言服務。</p>
      {entry && (
        <form onSubmit={submit}>
          <label>
            尋找定義等候期限（毫秒）
            <input
              type="number"
              min="1"
              max="2147483647"
              step="1"
              placeholder="持續等候"
              value={entry.text}
              disabled={saving}
              onChange={(event) => {
                const text = event.target.value
                change((e) => ({ ...e, text }))
              }}
            />
          </label>
          <button type="submit" disabled={saving || entry.stale || entry.text === format(entry.timeoutMs)}>
            儲存等候期限
          </button>
        </form>
      )}
      {entry?.stale && <p role="status">其他視窗已變更期限。重新載入後可再修改。</p>}
      {error && <p role="alert">{error}</p>}
      {(entry?.stale || error) && (
        <button type="button" onClick={() => reload((n) => n + 1)}>
          重新載入等候期限
        </button>
      )}
    </details>
  )
}
