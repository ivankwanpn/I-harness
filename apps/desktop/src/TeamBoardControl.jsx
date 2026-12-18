import { useEffect, useId, useRef, useState } from 'react'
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
// This control never mutates tasks and stays absent unless Team mode's board is active.
export function TeamBoardControl({ bridge, sessionId, view, compact = false }) {
  useLanguage()
  const headingId = useId()
  const listId = useId()
  const [board, setBoard] = useState(null)
  const [loading, setLoading] = useState(true)
  const [readFailed, setReadFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const requestId = useRef(0)
  const currentSession = useRef(sessionId)
  currentSession.current = sessionId

  useEffect(() => {
    let active = true
    const sequence = ++requestId.current
    setLoading(true)
    const load = () => {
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
  }, [bridge, sessionId, view, reload])

  const enabled = board?.supported === true && board?.enabled === true
  if (!enabled && !readFailed) return null
  const invalid = board?.reasonCode === 'board-invalid'
  const showError = readFailed || invalid
  const tasks = board?.tasks ?? []

  let summary
  if (loading) summary = uiText('正在讀取共享任務…')
  else summary = uiText('共 {count} 項任務', { count: tasks.length })

  return (
    <section
      className={'neo-team-board' + (compact ? ' compact' : '')}
      aria-labelledby={headingId}
      aria-busy={loading || undefined}
      data-session={sessionId}
    >
      <div className="neo-team-board-head">
        <div>
          <h3 id={headingId}>{uiText('共享任務板')}</h3>
          <p className="neo-team-board-desc">
            {uiText('唯讀：顯示目前即時隊友的共享任務，不能在此新增、認領或重新指派。')}
          </p>
        </div>
        <span className="neo-team-board-revision">
          {uiText('修訂 {revision}', { revision: board?.revision ?? 0 })}
        </span>
      </div>
      <p className="neo-team-board-summary" role="status" aria-live="polite">
        {summary}
      </p>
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
        <ul className="neo-team-board-list" id={listId} aria-label={uiText('共享任務')}>
          {tasks.map((task) => (
            <li key={task.id} className="neo-team-board-task" data-status={task.status}>
              <div className="neo-team-board-task-head">
                <strong className="neo-team-board-title">{task.title}</strong>
                <span className="neo-team-board-status" data-status={task.status}>
                  {statusLabel(task.status)}
                </span>
              </div>
              <p className="neo-team-board-meta">
                <code>{task.id}</code>
                <span>
                  {uiText('負責人：{owner}', {
                    owner: task.ownerName ?? task.ownerId ?? uiText('未指派'),
                  })}
                </span>
              </p>
              {task.details && <p className="neo-team-board-details">{task.details}</p>}
              {Array.isArray(task.blockedBy) && task.blockedBy.length > 0 && (
                <p className="neo-team-board-line">
                  {uiText('依賴：{deps}', { deps: task.blockedBy.join(', ') })}
                </p>
              )}
              {Array.isArray(task.writeScopes) && task.writeScopes.length > 0 && (
                <p className="neo-team-board-line">
                  {uiText('寫入範圍：{scopes}', { scopes: task.writeScopes.join(', ') })}
                </p>
              )}
              {Array.isArray(task.writeScopeWarnings) && task.writeScopeWarnings.length > 0 && (
                <ul className="neo-team-board-warnings" aria-label={uiText('寫入範圍重疊警告')}>
                  {task.writeScopeWarnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
