import React, { useEffect, useState } from 'react'
import { phaseText } from './view.mjs'

export function SideQuestions({ items, stop }) {
  const [chosen, setChosen] = useState(null),
    [collapsed, setCollapsed] = useState(false)
  const latest = items.at(-1)
  useEffect(() => {
    if (latest) {
      setChosen(latest.asideId)
      setCollapsed(false)
    }
  }, [latest?.asideId])
  if (!latest) return null
  const item = items.find((q) => q.asideId === chosen) ?? latest
  const status =
    item.status === 'asking'
      ? item.listening
        ? (phaseText[item.phase] ?? '等待模型')
        : '結果待確認'
      : item.status === 'completed'
        ? '已回答'
        : item.status === 'stopped'
          ? '已停止'
          : '回答失敗'
  return (
    <aside className="neo-side-question" aria-label="旁問回覆">
      <header>
        <button type="button" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
          旁問 · {status}
        </button>
        {items.length > 1 && (
          <select
            aria-label="選擇旁問紀錄"
            value={item.asideId}
            onChange={(e) => {
              setChosen(e.target.value)
              setCollapsed(false)
            }}
          >
            {items.map((q) => (
              <option key={q.asideId} value={q.asideId}>
                {q.text.slice(0, 62)}
              </option>
            ))}
          </select>
        )}
        {item.status === 'asking' && item.listening && (
          <button type="button" onClick={() => stop(item.asideId)}>
            停止旁問
          </button>
        )}
      </header>
      {!collapsed && (
        <div className="neo-side-body">
          <strong>{item.text}</strong>
          <small>依據當時已提交的紀錄 {item.through}，回答僅保存在旁問。</small>
          {(item.answer || item.preview || item.code) && <p>{item.answer || item.preview || item.code}</p>}
        </div>
      )}
    </aside>
  )
}
