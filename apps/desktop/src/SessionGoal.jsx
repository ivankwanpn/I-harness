import { uiText } from './ui-language.mjs'
import React, { useEffect, useRef, useState } from 'react'
import { Play, Pause, Target } from 'lucide-react'
import { WorkModelControl } from './WorkControls.jsx'
import { GoalSources } from './GoalSources.jsx'
import { GoalProof } from './GoalProof.jsx'
import { useGoal } from './GoalDock.jsx'
export const goalPhase = (p) =>
  ({
    ready: '準備下一輪',
    reserved: '執行中',
    waiting: '等待背景工作',
    verifying: '核對本輪結果',
    blocked: '需要處理',
    paused: '已暫停',
    complete: '已完成',
    'budget-exhausted': '預算已用完',
    superseded: '已被後續執行取代',
  })[p] ?? p
const states = { active: '已啟用', paused: '已暫停', complete: '已完成', 'budget-exhausted': '預算已用完' }
export function SessionGoal({ bridge, sessionId, writable, approval, useObjective, openSource, openJob }) {
  const {
    goal,
    run,
    choice,
    active,
    ready,
    busy,
    error,
    issue,
    start,
    update,
    pause,
    retry,
    editRequest,
    requestEdit,
  } = useGoal()
  const [routes, setRoutes] = useState([]),
    [route, pick] = useState(null)
  const [form, change] = useState(null),
    [objective, write] = useState(''),
    [proof, evidence] = useState(''),
    [budget, cap] = useState('')
  const [nonce, refresh] = useState(0)
  const editor = useRef(null)
  useEffect(() => {
    let mounted = true
    bridge.request('models').then(
      (m) => {
        if (mounted) {
          setRoutes(m.choices)
          pick((cur) => cur ?? run?.anchor?.selection ?? choice ?? m.preferred)
        }
      },
      () => {},
    )
    return () => {
      mounted = false
    }
  }, [bridge, sessionId, nonce])
  function modify() {
    write(goal.objective)
    cap(goal.budgetTokens?.toString() ?? '')
    change('edit')
    requestAnimationFrame(() => editor.current?.focus())
  }
  useEffect(() => {
    if (editRequest && editRequest === goal?.ref.id) {
      requestEdit(null)
      modify()
    }
  }, [editRequest, goal?.ref.id])
  useEffect(() => {
    if (!goal) {
      change(null)
      write('')
      cap('')
    }
  }, [goal?.ref.id])
  function modelFor() {
    if (!route || !routes.some((i) => i.profile === route.profile && i.model === route.model)) {
      issue('請選擇這次持續工作使用的模型。')
      return null
    }
    return route
  }
  async function edit(type, extra = {}, launch = false) {
    const selected = launch ? modelFor() : undefined
    if (launch && !selected) return
    if (await update(type, extra, selected)) change(null)
  }
  function save(start) {
    const n = budget === '' ? null : Number(budget)
    if (n !== null && (!Number.isSafeInteger(n) || n < 1)) {
      issue('預算須是正整數。')
      return
    }
    return edit(
      form === 'edit' ? 'change' : 'create',
      {
        objective: objective.trim(),
        ...(n !== null ? { budgetTokens: n } : form === 'edit' ? { budgetTokens: null } : {}),
      },
      start,
    )
  }
  const canRun = ready && !busy && !!route
  return (
    <section className="neo-side-content neo-feature-form neo-goal-panel" aria-label="會話目標">
      {goal && (
        <>
          <header>
            <Target size={16} />
            <strong>會話目標</strong>
            <small>{run?.goalId === goal.ref.id ? goalPhase(run.phase) : states[goal.status]}</small>
          </header>
          <p>{goal.objective}</p>
        </>
      )}
      {run?.goalId === goal?.ref.id && run && (
        <div className="neo-goal-summary">
          <strong>
            {uiText('第 {round} 輪', { round: run.round })} ·{' '}
            {run.waitingFor === 'user-input' ? '先處理你的訊息' : goalPhase(run.phase)}
          </strong>
          {run.reason && <p>{run.reason}</p>}
          {run.nextAction && <small>下一步 · {run.nextAction}</small>}
          <small>
            已核對 {run.usage?.knownTokens?.toLocaleString() ?? goal?.usedTokens ?? 0} tokens
            {goal?.budgetTokens ? ' ／ ' + goal.budgetTokens.toLocaleString() : ''}
            {run.usage && !run.usage.complete ? ' · 有用量待核對' : ''}
          </small>
          {run.wait?.length > 0 && <small>等待 {run.wait.length} 筆背景工作收據</small>}
          {run.requiresResume && <small>這個視窗未持有原執行權。若原主機已離開，請核對後再恢復。</small>}
        </div>
      )}
      {run?.goalId === goal?.ref.id && run?.round > 0 && (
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
          {run?.goalId === goal.ref.id && run.completion?.facts && goal.completion.actor === 'host' ? (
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
      {!ready ? (
        error ? (
          <button type="button" onClick={retry}>
            重新讀取目標
          </button>
        ) : (
          <p role="status">正在讀取目標…</p>
        )
      ) : !goal || form === 'edit' || (goal.status === 'complete' && form === 'new') ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void save(false)
          }}
        >
          <label>
            {form === 'edit' ? '修改目標' : '新增會話目標'}
            <textarea
              ref={editor}
              required
              value={objective}
              rows={3}
              onChange={(e) => write(e.target.value)}
            />
          </label>
          <label>
            模型 token 預算（選填）
            <input
              type="number"
              min="1"
              step="1"
              placeholder="不設上限"
              value={budget}
              onChange={(e) => cap(e.target.value)}
            />
          </label>
          <WorkModelControl
            current={
              route && {
                ...routes.find((v) => v.profile === route.profile && v.model === route.model),
                ...route,
              }
            }
            routes={routes}
            select={pick}
            refresh={() => refresh((v) => v + 1)}
          />
          <small>持續工作使用這個模型及目前核準方式，按實際請求計量。儲存目標不會呼叫模型。</small>
          <div className="neo-price-actions">
            <button type="submit" disabled={busy || !objective.trim()}>
              {form === 'edit' ? '儲存修改' : '僅儲存目標'}
            </button>
            <button type="button" disabled={!canRun || !objective.trim()} onClick={() => save(true)}>
              <Play size={13} />
              {form === 'edit' ? '儲存並開始' : '建立並開始'}
            </button>
            {form && (
              <button type="button" onClick={() => change(null)}>
                取消
              </button>
            )}
          </div>
        </form>
      ) : form === 'complete' ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void edit('complete', {
              evidence: proof
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean),
            })
          }}
        >
          <label>
            完成依據
            <textarea required value={proof} onChange={(e) => evidence(e.target.value)} />
          </label>
          <div>
            <button disabled={busy || !proof.trim()}>確認完成</button>{' '}
            <button type="button" onClick={() => change(null)}>
              取消
            </button>
          </div>
        </form>
      ) : (
        <>
          {goal.status === 'active' && !active && (
            <>
              <WorkModelControl
                current={
                  route && {
                    ...routes.find((v) => v.profile === route.profile && v.model === route.model),
                    ...route,
                  }
                }
                routes={routes}
                select={pick}
                refresh={() => refresh((v) => v + 1)}
              />
              <small>
                本次範圍 ·{' '}
                {approval === 'full-access' ? '完整存取權' : writable ? '會話 Git 提案' : '唯讀工作區'}
                。完成核對使用同一模型，不自動更換路由。
              </small>
              <button
                disabled={!canRun}
                onClick={() => {
                  const selection = modelFor()
                  if (selection) void start(selection)
                }}
              >
                <Play size={14} />
                {run?.goalId === goal.ref.id ? '核對並恢復持續工作' : '開始持續工作'}
              </button>
            </>
          )}
          {active && (
            <button disabled={busy} onClick={pause}>
              <Pause size={14} />
              暫停持續工作
            </button>
          )}
          {goal.status === 'complete' ? (
            <button
              onClick={() => {
                write('')
                cap('')
                change('new')
              }}
            >
              建立新目標
            </button>
          ) : (
            <div className="neo-price-actions">
              {goal.status === 'active' && !active && (
                <button disabled={!useObjective} onClick={() => useObjective(goal.objective)}>
                  帶入訊息草稿
                </button>
              )}
              {goal.status === 'paused' && (
                <button disabled={busy} onClick={() => edit('resume')}>
                  恢復目標
                </button>
              )}
              {goal.status === 'active' && !active && (
                <button disabled={busy} onClick={() => edit('pause')}>
                  暫停目標
                </button>
              )}
              <button disabled={busy} onClick={modify}>
                修改目標
              </button>
              <button
                disabled={busy}
                onClick={() => {
                  evidence('')
                  change('complete')
                }}
              >
                手動標為完成
              </button>
            </div>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
