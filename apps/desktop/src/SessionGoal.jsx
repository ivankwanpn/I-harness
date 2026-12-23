import React, { useEffect, useRef, useState } from 'react'
import { Play, Pause, Target } from 'lucide-react'
import { GoalSources } from './GoalSources.jsx'
import { GoalProof } from './GoalProof.jsx'
import { GoalRemoval, useGoal } from './GoalDock.jsx'
import { uiText } from './ui-language.mjs'

export function SessionGoal({ bridge, sessionId, writable, approval, openSource, openJob }) {
  const {
    goal, run, choice, selection, active, finished, exhausted, label,
    ready, busy, error, start, update, pause, retry, editRequest, requestEdit,
  } = useGoal()
  const [form, change] = useState(null)
  const [objective, write] = useState('')
  const remove = useRef(null)
  const editing = goal && !finished && form === 'edit'
  const creating = !goal || (finished && form === 'new')
  const canStart = !active && !finished && !exhausted

  function modify() {
    write(goal.objective)
    change('edit')
  }
  useEffect(() => {
    change(null)
    write('')
  }, [goal?.ref.id])
  useEffect(() => {
    if (editRequest && editRequest === goal?.ref.id) {
      requestEdit(null)
      if (!finished) modify()
    }
  }, [editRequest, goal?.ref.id, finished])

  async function save(event) {
    event.preventDefault()
    const text = objective.trim()
    if (!text || busy || (creating && !choice?.model)) return
    // Omit budgetTokens on change: even null would remove the saved limit.
    if (await update(editing ? 'change' : 'create', { objective: text })) change(null)
  }

  return (
    <section className="neo-side-content neo-feature-form neo-goal-panel" aria-label="會話目標">
      {goal && (
        <>
          <header>
            <Target size={16} />
            <strong>會話目標</strong>
            <small>{uiText(label)}{run?.round > 0 && ' · ' + uiText('第 {round} 輪', { round: run.round })}</small>
          </header>
          <p dir="auto">{goal.objective}</p>
          {run?.phase === 'blocked' && !exhausted && run.reason && <p dir="auto">{run.reason}</p>}
        </>
      )}
      {run?.round > 0 && (
        <GoalSources
          key={sessionId + ' ' + run.runId}
          bridge={bridge}
          sessionId={sessionId}
          run={run}
          openSource={openSource}
        />
      )}
      {goal?.completion && (
        <details className="neo-goal-proof">
          <summary>查看完成依據</summary>
          {run?.completion?.facts && goal.completion.actor === 'host' ? (
            <>
              <small>由 {run.anchor.selection.model} 另一次唯讀請求核對，主機已比對來源。</small>
              <GoalProof facts={run.completion.facts} openSource={openSource} openJob={openJob} />
            </>
          ) : (
            <ul>
              {goal.completion.evidence.map((v, i) => (
                <li key={i}>{v}</li>
              ))}
            </ul>
          )}
        </details>
      )}
      {ready && !editing && form !== 'remove' && (creating || canStart) && (
        <small>
          本次範圍 ·{' '}
          {approval === 'full-access' ? '完整存取權' : writable ? '會話 Git 提案' : '唯讀工作區'}
        </small>
      )}
      {!ready ? (
        error ? (
          <button type="button" onClick={retry}>重新讀取目標</button>
        ) : (
          <p role="status">正在讀取目標…</p>
        )
      ) : creating || editing ? (
        <form onSubmit={save}>
          <label>
            {editing ? '修改目標' : '新增會話目標'}
            <textarea
              autoFocus
              required
              readOnly={busy}
              dir="auto"
              value={objective}
              rows={3}
              onChange={(e) => write(e.target.value)}
            />
          </label>
          <div className="neo-price-actions">
            <button type="submit" disabled={busy || !objective.trim() || (creating && !choice?.model)}>
              {creating && <Play size={13} />}
              {editing ? '儲存修改' : '建立並開始'}
            </button>
            {form && <button type="button" disabled={busy} onClick={() => change(null)}>取消</button>}
          </div>
        </form>
      ) : form === 'remove' ? (
        <GoalRemoval dismiss={() => {
          change(null)
          requestAnimationFrame(() => remove.current?.focus())
        }} />
      ) : (
        <div className="neo-price-actions">
          {active && (
            <button type="button" disabled={busy} onClick={pause}>
              <Pause size={14} /> 暫停持續工作
            </button>
          )}
          {canStart && (
            <button type="button" disabled={busy || !selection?.model} onClick={start}>
              <Play size={14} />
              {run || goal.status === 'paused' ? '恢復持續工作' : '開始持續工作'}
            </button>
          )}
          {finished ? (
            <button type="button" disabled={busy} onClick={() => { write(''); change('new') }}>
              建立新目標
            </button>
          ) : (
            <button type="button" disabled={busy} onClick={modify}>修改目標</button>
          )}
          <button ref={remove} type="button" disabled={busy} onClick={() => change('remove')}>移除目標</button>
        </div>
      )}
      {ready && !editing && form !== 'remove' && (creating ? !choice?.model : canStart && !selection?.model) && (
        <p role="status">請選擇這次持續工作使用的模型。</p>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
