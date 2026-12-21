import React, { useEffect, useId, useRef, useState } from 'react'
import { uiText, useLanguage } from './ui-language.mjs'

const statusLabel = (status) =>
  status === 'pending'
    ? uiText('待開始')
    : status === 'in_progress'
      ? uiText('執行中')
      : status === 'completed'
        ? uiText('已完成')
        : status

// Read-only human projection of the durable live teammate task board.
// The team overlay may explain an inactive board. Merely inspecting it never enables Team.
export function TeamBoardControl({ bridge, sessionId, view, showInactive = false, openTask, selectedId }) {
  useLanguage()
  const headingId = useId()
  const listId = useId()
  const [board, setBoard] = useState(null)
  const [loading, setLoading] = useState(true)
  const [readFailed, setReadFailed] = useState(false)
  const requestId = useRef(0)
  const currentSession = useRef(sessionId)
  currentSession.current = sessionId

  useEffect(() => {
    let active = true
    setBoard(null)
    setLoading(true)
    const load = () => {
      const sequence = ++requestId.current
      if (!sessionId || !bridge?.request) {
        if (active && sequence === requestId.current && currentSession.current === sessionId) {
          setBoard(null)
          setReadFailed(false)
          setLoading(false)
        }
        return Promise.resolve()
      }
      return bridge.request('team-board/read', { sessionId }).then(
        (result) => {
          if (!active || sequence !== requestId.current || currentSession.current !== sessionId) return
          setBoard({
            supported: result?.supported === true,
            enabled: result?.enabled === true,
            revision: Number.isSafeInteger(result?.revision) ? result.revision : 0,
            maxTasks: Number.isSafeInteger(result?.maxTasks) ? result.maxTasks : 0,
            tasks: Array.isArray(result?.tasks) ? result.tasks : [],
            ...(result?.reasonCode ? { reasonCode: result.reasonCode } : {}),
          })
          setReadFailed(false)
          setLoading(false)
        },
        () => {
          if (!active || sequence !== requestId.current || currentSession.current !== sessionId) return
          setBoard(null)
          setReadFailed(true)
          setLoading(false)
        },
      )
    }
    void load()
    const off = bridge?.onEvent?.((event) => {
      if (!event || event.sessionId !== sessionId) return
      if (event.birth && view?.birth && event.birth !== view.birth) return
      if (event.type !== 'team-board/changed' && event.type !== 'teammates/mode/changed') return
      setLoading(true)
      void load()
    })
    return () => {
      active = false
      off?.()
    }
  }, [bridge, sessionId, view?.birth, view?.selectionVersion])

  const enabled = board?.supported === true && board?.enabled === true
  const invalid = ['board-invalid', 'mode-invalid'].includes(board?.reasonCode)
  if (showInactive && !enabled && !invalid && !readFailed) {
    return (
      <section className="neo-team-board" data-inactive="true" aria-labelledby={headingId}>
        <div className="neo-team-kicker"><h3 id={headingId}>{uiText('共享任務板')}</h3></div>
        <p className="neo-team-board-empty" role="status">{loading ? uiText('正在讀取共享任務…') :
          uiText(board?.reasonCode === 'team-mode-disabled'
            ? '在頂端「工具」旁開啟 Team，主代理就能建立共享任務。'
            : '此會話不支援共享任務。')}</p>
      </section>
    )
  }
  if (!selectedId && !enabled && !readFailed && !invalid) return null
  const showError = readFailed || invalid
  const tasks = showError ? [] : (board?.tasks ?? []).filter((task) => task.status !== 'deleted')
  const byId = new Map(tasks.map((task) => [task.id, task]))
  if (selectedId) {
    const task = byId.get(selectedId)
    if (loading && !task) return <p role="status">正在讀取共享任務…</p>
    if (!task || showError) return <p role="alert">無法讀取這項任務，請返回團隊總覽。</p>
    return (
      <article className="neo-task-page">
        <h2>{task.title}</h2>
        <p className="neo-task-meta">
          <i className="neo-task-dot" data-state={task.status} aria-hidden="true" />
          {task.status === 'pending' && task.ready === false && task.blockedBy?.length
            ? uiText('等待前置任務') : statusLabel(task.status)}
        </p>
        <p>{uiText('負責人：{owner}', { owner: task.ownerName ?? task.ownerId ?? uiText('未指派') })}</p>
        {task.blockedBy?.length > 0 && <p>{uiText('依賴：{deps}', {
          deps: task.blockedBy.map((id) => byId.get(id)?.title ?? id).join(', '),
        })}</p>}
        {task.writeScopes?.length > 0 && <p>{uiText('寫入範圍：{scopes}', { scopes: task.writeScopes.join(', ') })}</p>}
        {task.writeScopeWarnings?.length > 0 && (
          <ul className="neo-team-board-warnings" aria-label={uiText('寫入範圍重疊警告')}>
            {task.writeScopeWarnings.map((item) => <li key={item}>{item}</li>)}
          </ul>
        )}
        {task.details && <p className="neo-task-details" dir="auto">{task.details}</p>}
      </article>
    )
  }

  let summary
  if (loading) summary = uiText('正在讀取共享任務…')
  else summary = uiText('共 {count} 項任務', { count: tasks.length })

  return (
    <section
      className="neo-team-board"
      aria-labelledby={headingId}
      aria-busy={loading || undefined}
      data-session={sessionId}
    >
      <div className="neo-team-kicker">
        <h3 id={headingId}>{uiText('共享任務板')}</h3>
        <span role="status" title={uiText('修訂 {revision}', { revision: board?.revision ?? 0 })}>
          {!showError && summary}
        </span>
      </div>
      {showError && (
        <p className="neo-team-board-error" role="alert">
          {invalid
            ? uiText('共享任務板紀錄無效，暫時無法顯示。')
            : uiText('無法讀取共享任務板，請稍後再試。')}
        </p>
      )}
      {!loading && !showError && tasks.length === 0 && (
        <p className="neo-team-board-empty" role="status">
          {uiText('目前沒有共享任務。')}
        </p>
      )}
      {tasks.length > 0 && (
        <ul className="neo-team-board-list neo-activity-scroll" id={listId} tabIndex={0} aria-label={uiText('共享任務')}>
          {tasks.map((task) => (
            <li key={task.id} className="neo-team-board-task" data-status={task.status}>
              <button className="neo-member" type="button" onClick={() => openTask?.(task)}
                title={uiText('在右側開啟 {name}', { name: task.title })}>
                <i className="neo-task-dot" data-state={task.status} aria-hidden="true" />
                <span>{task.title}</span>
                <small data-state={task.status}>{task.status === 'pending' && task.ready === false && task.blockedBy?.length
                  ? uiText('等待前置任務') : statusLabel(task.status)}</small>
                {task.writeScopeWarnings?.length > 0 ? <span className="neo-task-alert" role="img"
                  aria-label={uiText('寫入範圍重疊警告')}>!</span> : <span aria-hidden="true" className="neo-task-arrow">›</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
