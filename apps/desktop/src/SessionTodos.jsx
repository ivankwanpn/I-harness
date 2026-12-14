import { uiText } from './ui-language.mjs'
import React, { useEffect, useState } from 'react'
import {
  CheckCircle2,
  Circle,
  CircleDot,
  ChevronDown,
  ListTodo,
  PanelRightOpen,
  RefreshCw,
  LoaderCircle,
} from 'lucide-react'

const states = {
  pending: [Circle, '待處理'],
  in_progress: [CircleDot, '進行中'],
  completed: [CheckCircle2, '已完成'],
}

function useTodoSnapshot(bridge, sessionId) {
  const [list, setList] = useState(null)
  const [error, setError] = useState('')
  const [refresh, update] = useState(0)
  useEffect(() => {
    if (!sessionId) return
    let active = true,
      received = false
    setError('')
    const accept = (snapshot) => {
      if (active && snapshot.sessionId === sessionId) {
        received = true
        setError('')
        setList((older) =>
          older?.sessionId !== sessionId || older.revision < snapshot.revision ? snapshot : older,
        )
      }
    }
    const stop = bridge.onEvent((event) => {
      if (event.type === 'todos/changed' && event.sessionId === sessionId) accept(event.snapshot)
    })
    void bridge.request('todos', { sessionId }).then(accept, (cause) => {
      if (active && !received) setError(cause.message)
    })
    return () => {
      active = false
      stop()
    }
  }, [bridge, sessionId, refresh])
  return { list: list?.sessionId === sessionId ? list : null, error, retry: () => update((n) => n + 1) }
}
export function SessionTodos({ bridge, sessionId, compact = false, running = false, showAll }) {
  const { list, error, retry } = useTodoSnapshot(bridge, sessionId)
  const [expanded, choose] = useState(null)
  const listId = React.useId()
  if (error)
    return (
      <div className="neo-todo-issue" role="alert">
        <span>無法讀取待辦進度</span>
        <button type="button" className="neo-icon" aria-label="重新讀取待辦" onClick={retry}>
          <RefreshCw size={13} />
        </button>
        <details>
          <summary>詳情</summary>
          {error}
        </details>
      </div>
    )
  if (!list?.items.length && compact) return null
  if (!list) return <p role="status">正在讀取待辦清單…</p>
  if (!list.items.length)
    return (
      <div className="neo-todo-empty">
        <ListTodo size={24} />
        <h3>目前沒有待辦</h3>
        <p>代理整理工作步驟後，清單會顯示在這裡。</p>
      </div>
    )
  const total = list.items.length,
    done = list.items.filter((i) => i.status === 'completed').length,
    current = list.items.find((i) => i.status === 'in_progress'),
    active = running && current,
    allDone = done === total,
    open = !compact || (expanded ?? true)
  // Completed steps remain in the full tab. At completion retain the
  // entire check list here too, respecting the operator's own disclosure.
  const visible = compact && !allDone ? list.items.filter((i) => i.status !== 'completed') : list.items
  const title = allDone ? '待辦已完成' : !open ? (current ?? visible[0]).content : '待辦'
  const summary = (
    <>
      {allDone ? (
        <CheckCircle2 className="neo-todo-done" size={15} aria-hidden="true" />
      ) : active && !open ? (
        <LoaderCircle className="neo-progress-running" size={14} aria-hidden="true" />
      ) : (
        <ListTodo size={15} aria-hidden="true" />
      )}
      <strong title={title}>{title}</strong>
      <span aria-label={uiText('{done} 項完成，共 {total} 項', { done, total })}>
        {done} / {total}
      </span>
    </>
  )
  return (
    <section
      aria-label="待辦進度"
      className={'neo-todo-progress' + (compact ? ' compact' : '')}
      data-running={Boolean(active)}
    >
      <header>
        {compact ? (
          <button type="button" aria-controls={listId} aria-expanded={open} onClick={() => choose(!open)}>
            {summary}
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        ) : (
          <div>{summary}</div>
        )}
        {showAll && (
          <button
            type="button"
            className="neo-icon"
            onClick={showAll}
            title="在右欄開啟待辦"
            aria-label="在右欄開啟待辦"
          >
            <PanelRightOpen size={14} aria-hidden="true" />
          </button>
        )}
      </header>
      <div id={listId} hidden={!open}>
        <progress value={done} max={total} aria-label="待辦完成比例" />
        <ul className="neo-tasks" aria-label="會話待辦清單">
          {visible.map((item) => {
            const [Icon, normal] = states[item.status]
            const label = item.status === 'in_progress' && !running ? '尚未完成' : normal
            return (
              <li key={item.id} data-status={item.status}>
                <span role="img" title={label} aria-label={label}>
                  {item.status === 'in_progress' && running ? (
                    <LoaderCircle
                      size={compact ? 13 : 15}
                      className="neo-progress-running"
                      aria-hidden="true"
                    />
                  ) : (
                    <Icon size={compact ? 13 : 15} aria-hidden="true" />
                  )}
                </span>
                <span title={compact ? item.content : undefined}>{item.content}</span>
                {!compact && <small>{label}</small>}
              </li>
            )
          })}
        </ul>
        {!compact && (
          <p className="neo-todo-caption">
            {done === total
              ? '全部完成'
              : !running && current
                ? '回合已結束，保留上次記錄的進度。'
                : uiText('剩餘 {count} 項', { count: total - done })}
          </p>
        )}
      </div>
    </section>
  )
}
