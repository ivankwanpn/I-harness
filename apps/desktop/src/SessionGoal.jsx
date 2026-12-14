import { uiText } from './ui-language.mjs'
import React, { useEffect, useRef, useState } from 'react'
import { Play, Pause, Target } from 'lucide-react'
import { WorkModelControl } from './WorkControls.jsx'
import { GoalSources } from './GoalSources.jsx'
import { GoalProof } from './GoalProof.jsx'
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
const liveRun = (r) => r?.owned && ['ready', 'reserved', 'waiting', 'verifying'].includes(r.phase)
export function SessionGoal({
  bridge,
  sessionId,
  sessionScope,
  choice,
  writable,
  approval,
  run: sourceRun,
  useObjective,
  openSource,
  openJob,
}) {
  const [goal, setGoal] = useState(null),
    [run, setRun] = useState(sourceRun ?? null),
    [routes, setRoutes] = useState([]),
    [route, pick] = useState(null)
  const [form, change] = useState(null),
    [objective, write] = useState(''),
    [proof, evidence] = useState(''),
    [budget, cap] = useState(''),
    [busy, work] = useState(false),
    [ready, loaded] = useState(false),
    [error, issue] = useState(''),
    [nonce, refresh] = useState(0)
  const pending = useRef(false),
    epoch = useRef(0),
    op = useRef(null),
    original = useRef(null)
  const key = JSON.stringify(['goal-run-intent', sessionScope, sessionId])
  useEffect(() => {
    setRun(sourceRun ?? null)
  }, [sourceRun])
  useEffect(() => {
    let mounted = true,
      tag = 0
    const read = async () => {
      const t = ++tag
      try {
        const [g, r] = await Promise.all([
          bridge.request('goal/read', { sessionId }),
          bridge.request('goal-run/read', { sessionId }),
        ])
        if (mounted && t === tag) {
          setGoal(g)
          setRun(r)
          loaded(true)
        }
      } catch (e) {
        if (mounted && t === tag) {
          issue(e.message)
          loaded(true)
        }
      }
    }
    const off = bridge.onEvent((e) => {
      if (e.sessionId === sessionId && ['goal/changed', 'goal-run/changed'].includes(e.type)) void read()
    })
    void read()
    bridge.request('models').then(
      (m) => {
        if (mounted) {
          setRoutes(m.choices)
          pick((cur) => cur ?? sourceRun?.anchor?.selection ?? choice ?? m.preferred)
        }
      },
      () => {},
    )
    try {
      original.current = JSON.parse(localStorage.getItem(key))
    } catch {
      original.current = null
    }
    return () => {
      mounted = false
      epoch.current++
      off()
    }
  }, [bridge, sessionId, key, nonce])
  async function act(fn) {
    if (pending.current) return
    pending.current = true
    work(true)
    issue('')
    const n = epoch.current
    try {
      await fn(() => epoch.current === n)
    } catch (e) {
      if (n === epoch.current) issue(e.message)
    } finally {
      pending.current = false
      if (n === epoch.current) work(false)
    }
  }
  function modelFor() {
    const r = route ?? choice
    if (!r || !routes.some((i) => i.profile === r.profile && i.model === r.model))
      throw Error('請選擇這次持續工作使用的模型。')
    return {
      profile: r.profile ?? null,
      model: r.model,
      ...(r.reasoningEffort && { reasoningEffort: r.reasoningEffort }),
    }
  }
  async function arm(g, r, live) {
    const sig = JSON.stringify({
      expected: g.ref,
      selection: modelFor(),
      mode: writable ? 'proposal' : 'read',
      approval: approval ?? 'scoped',
      ...(r?.goalId === g.ref.id && { resume: { runId: r.runId, version: r.version } }),
    })
    const intent =
      original.current?.signature === sig
        ? original.current
        : { signature: sig, request: { ...JSON.parse(sig), operationId: crypto.randomUUID() } }
    localStorage.setItem(key, JSON.stringify(intent))
    original.current = intent
    const a = await bridge.request('goal-run/start', { sessionId, request: intent.request })
    if (live()) setRun(a)
  }
  async function edit(type, extra = {}, start = false) {
    await act(async (live) => {
      const expected = goal?.ref ?? null,
        args = { type, expected, ...extra },
        signature = JSON.stringify(args)
      if (op.current?.signature !== signature) op.current = { signature, id: crypto.randomUUID() }
      const g = await bridge.request('goal/edit', {
        sessionId,
        command: { ...args, actor: 'user', commandId: op.current.id },
      })
      if (!live()) return
      setGoal(g)
      change(null)
      op.current = null
      if (start) await arm(g, run, live)
    })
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
  const active = liveRun(run),
    canRun = ready && !busy && !!route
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
        <p role="status">正在讀取目標…</p>
      ) : !goal || form === 'edit' || (goal.status === 'complete' && form === 'new') ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void save(false)
          }}
        >
          <label>
            {form === 'edit' ? '修改目標' : '新增會話目標'}
            <textarea required value={objective} rows={3} onChange={(e) => write(e.target.value)} />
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
              <button disabled={!canRun} onClick={() => act((live) => arm(goal, run, live))}>
                <Play size={14} />
                {run?.goalId === goal.ref.id ? '核對並恢復持續工作' : '開始持續工作'}
              </button>
            </>
          )}
          {active && (
            <button
              disabled={busy}
              onClick={() =>
                act(async (live) => {
                  const r = await bridge.request('goal-run/pause', { sessionId, runId: run.runId })
                  if (live()) setRun(r)
                })
              }
            >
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
              <button
                disabled={busy}
                onClick={() => {
                  write(goal.objective)
                  cap(goal.budgetTokens?.toString() ?? '')
                  change('edit')
                }}
              >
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
