import { uiText } from './ui-language.mjs'
import React, { useEffect, useState } from 'react'
import {
  CheckCircle2,
  Circle,
  CircleDot,
  ChevronLeft,
  ChevronRight,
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

export function useTodoSnapshot(bridge, sessionId, birth) {
  const [state, setState] = useState(null)
  const [refresh, update] = useState(0)
  const scope = React.useMemo(() => ({ bridge, sessionId, birth }), [bridge, sessionId, birth])
  useEffect(() => {
    const { bridge, sessionId, birth } = scope
    if (!sessionId) return
    let active = true,
      received = false
    const accept = (list) => {
      if (!active || list.sessionId !== sessionId) return
      received = true
      setState((older) => older?.scope === scope && older.list?.revision >= list.revision
        ? older : { scope, list })
    }
    const stop = bridge.onEvent((event) => {
      if (event.type !== 'todos/changed' || event.sessionId !== sessionId) return
      if (!event.birth || !birth || event.birth === birth) accept(event.snapshot)
    })
    void bridge.request('todos', { sessionId, ...(birth && { birth }) }).then(accept, (cause) => {
      if (active && !received) setState({ scope, error: cause.message })
    })
    return () => {
      active = false
      stop()
    }
  }, [scope, refresh])
  const current = state?.scope === scope ? state : null
  return { list: current?.list ?? null, error: current?.error ?? '', retry: () => update((n) => n + 1) }
}

// Ownership controls live indicators only. A teammate wake or a short
// history window cannot clear the conversation's last saved plan.
export function belongsToLatestTurn(list, view) {
  const turn = list.turn
  if (!turn?.inputId || !Number.isSafeInteger(turn.start)) return false
  if (view.live) return turn.start === view.live.start && turn.inputId === view.live.inputId
  const last = view.records?.findLast((r) => r.fact.type === 'turn/start')
  return last?.revision === turn.start && last.fact.inputId === turn.inputId
}

export function SessionTodos(props) {
  return props.snapshot ? <TodoList {...props} /> : <TodoReader {...props} />
}

function TodoReader(props) {
  const snapshot = useTodoSnapshot(props.bridge, props.view.sessionId, props.view.birth)
  return <TodoList {...props} snapshot={snapshot} />
}

function TodoList({ view, compact = false, showAll, snapshot: { list, error, retry } }) {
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
  if (compact && !list?.items.length)
    return (
      <section className="neo-todo-progress compact" data-empty aria-label="待辦進度">
        <div className="neo-team-kicker"><strong>待辦</strong><span>{list ? 0 : '…'}</span></div>
        <p className="neo-activity-empty">{uiText(list ? '目前沒有待辦' : '正在讀取待辦清單…')}</p>
      </section>
    )
  if (!list) return <p role="status">正在讀取待辦清單…</p>
  if (!list.items.length)
    return (
      <div className="neo-todo-empty">
        <ListTodo size={24} />
        <h3>目前沒有待辦</h3>
        <p>代理整理工作步驟後，清單會顯示在這裡。</p>
      </div>
    )
  const owner = JSON.stringify([view.sessionId, view.birth, list.turn?.inputId, list.turn?.start])
  return <TodoItems key={owner} {...{ list, view, compact, showAll }} />
}

// An explicit clear unmounts this component, even if the next list belongs
// to the same turn. Ordinary status updates keep both choices intact.
function TodoItems({ list, view, compact, showAll }) {
  const [collapsed, collapse] = useState(false)
  const [manual, choose] = useState(null)
  const listId = React.useId()
  const latest = belongsToLatestTurn(list, view)
  const running = latest && Boolean(view.live)
  const total = list.items.length,
    done = list.items.filter((i) => i.status === 'completed').length,
    current = list.items.find((i) => i.status === 'in_progress'),
    active = running && current,
    allDone = done === total
  const open = !compact || !collapsed
  const pageSize = 5
  const pages = Math.ceil(total / pageSize)
  const activeIndex = list.items.findIndex((item) => item.status === 'in_progress')
  const nextIndex = list.items.findIndex((item) => item.status === 'pending')
  const automatic = Math.floor(Math.max(0, activeIndex === -1 ? nextIndex : activeIndex) / pageSize)
  const page = Math.min(pages - 1, manual ?? automatic)
  const visible = list.items.slice(page * pageSize, (page + 1) * pageSize)
  let title = '待辦'
  if (!latest && (view.live || !allDone)) title = '先前的待辦'
  else if (allDone) title = '待辦已完成'
  else if (!open) {
    title = current && !running
      ? uiText('尚未完成：{task}', { task: current.content })
      : (current ?? visible[0]).content
  }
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
      data-complete={allDone || undefined}
      data-paged={pages > 1 || undefined}
    >
      <header>
        {compact ? (
          <button
            type="button"
            aria-controls={listId}
            aria-expanded={open}
            onClick={() => collapse(!collapsed)}
          >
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
      <div id={listId} className="neo-todo-body" hidden={!open}>
        <progress value={done} max={total} aria-label="待辦完成比例" />
        <ul key={page} className="neo-tasks neo-activity-scroll" tabIndex={0} aria-label="會話待辦清單">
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
        {pages > 1 && (
          <nav className="neo-todo-pages" aria-label="待辦分頁">
            <button type="button" disabled={page === 0} onClick={() => choose(page - 1)}>
              <ChevronLeft size={13} aria-hidden="true" />上一頁
            </button>
            <span role="status" aria-live="polite">{page + 1} / {pages}</span>
            <button type="button" disabled={page + 1 >= pages} onClick={() => choose(page + 1)}>
              下一頁<ChevronRight size={13} aria-hidden="true" />
            </button>
          </nav>
        )}
        {!compact && (
          <p className="neo-todo-caption">
            {!latest && view.live
              ? '這是先前的清單，本回合尚未更新待辦。'
              : allDone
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
