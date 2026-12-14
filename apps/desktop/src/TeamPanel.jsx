import React, { useEffect, useRef, useState } from 'react'
import { Users, ArrowRight, ChevronLeft, CircleCheck, AlertCircle, LoaderCircle, Plus, X } from 'lucide-react'
import { WorkModelControl, ReviewFiles } from './WorkControls.jsx'
import { effortText, sameModel } from './model-choice.mjs'
import { uiText } from './ui-language.mjs'
import { roles, roleName } from './team-labels.mjs'
import { useRoleSettings, ChangeRoleModel, selectedRoute } from './RoleModels.jsx'
import { useReviewRefresh } from './TurnChanges.jsx'
import { adoptionText, completionText } from './team-results.mjs'
import './team.css'

const labels = {
  pending: '待開始',
  claimed: '執行中',
  completed: '已完成',
  failed: '失敗',
  blocked: '受阻',
  active: '執行中',
  partial: '部分完成',
  stopped: '已停止',
  cancelled: '已取消',
  unknown: '結果待確認',
  rejected: '未通過',
}
function selection(route) {
  if (!route) return
  return {
    profile: route.profile ?? null,
    model: route.model,
    ...(route.protocol && { protocol: route.protocol }),
    ...(route.reasoningEffort && { reasoningEffort: route.reasoningEffort }),
  }
}
function recipient(routes, choice) {
  const route = routes.find((r) => sameModel(r, choice))
  return [
    route?.providerLabel || choice?.profile,
    choice?.model,
    choice?.reasoningEffort && effortText(choice.reasoningEffort),
  ]
    .filter(Boolean)
    .join(' · ')
}

function Adoption({ team, task, bridge, view }) {
  const { epoch } = useReviewRefresh()
  const [observation, set] = useState(null)
  const jobId = task.jobId
  const sessionId = view.sessionId
  const change = view.live?.changeRevision ?? view.records?.findLast((r) => r.changeRevision)?.changeRevision
  const key = JSON.stringify([
    jobId,
    sessionId,
    view.birth,
    view.lastRenameRevision,
    view.lastProposalRevision,
    change,
    epoch,
    team.revision,
  ])
  useEffect(() => {
    let active = true
    void bridge.request('coding/preview', { sessionId, id: jobId }).then(
      (value) => {
        if (active) set({ key, value })
      },
      () => {
        if (active) set({ key, value: null })
      },
    )
    return () => {
      active = false
    }
  }, [bridge, key, sessionId, jobId])
  const ready = observation?.key === key
  const result = ready ? observation.value : null
  return (
    <small className="neo-team-adoption" role="status">
      {ready ? adoptionText(result) : '正在核對版本…'}
    </small>
  )
}

function TeamResults({
  teams,
  run,
  busy,
  showReceipt,
  routes,
  bridge,
  view,
  choice,
  approvalPolicy,
  refresh,
  focusJob,
}) {
  const [diagnoses, set] = useState({})
  const row = useRef(null)
  useEffect(() => {
    if (focusJob && row.current) row.current.scrollIntoView?.({ block: 'nearest' })
  }, [focusJob, teams.length])
  if (!teams.length) return null
  return (
    <section className="neo-team-history">
      <h3>團隊紀錄</h3>
      {teams.map((team) => {
        const complete = team.tasks.filter((t) => t.status === 'completed').length
        const unknown = team.phase === 'active' && !team.running
        const held =
          view.heldReports?.includes(team.id) ||
          (team.fromChat &&
            team.phase === 'completed' &&
            team.tasks.some(
              (task) =>
                task.jobId && view.jobs?.some((job) => job.id === task.jobId && job.trigger === 'operator'),
            ))
        return (
          <article key={team.id} className="neo-team-result">
            <header>
              <strong>{team.tasks[0]?.brief}</strong>
              <span>
                {uiText('已完成 {count} / {total} 項任務', { count: complete, total: team.tasks.length })}
              </span>
            </header>
            {held && <small role="status">結果保留在這裡，沒有自動送回主代理。</small>}
            {team.fromChat && (unknown || team.phase === 'blocked') && (
              <small>繼續執行可能產生模型費用。結果只會留在這裡。</small>
            )}
            <ul>
              {team.tasks.map((t) => {
                const on = team.running && t.status === 'claimed'
                const again =
                  !team.running &&
                  team.phase === 'blocked' &&
                  ['stopped', 'partial', 'failed'].includes(t.status)
                return (
                  <li key={t.operationId} ref={focusJob && t.jobId === focusJob ? row : null}>
                    <button
                      type="button"
                      className="neo-team-evidence"
                      disabled={!t.jobId}
                      onClick={() => showReceipt(t.jobId)}
                    >
                      {on ? (
                        <LoaderCircle size={14} className="neo-team-spinner" />
                      ) : t.status === 'completed' ? (
                        <CircleCheck size={14} />
                      ) : t.status === 'pending' ? (
                        <span />
                      ) : (
                        <AlertCircle size={14} />
                      )}
                      <span>
                        <b>{roleName(team, t.role)}</b>
                        <small>{recipient(routes, t.selection ?? team.roles[t.role]?.selection)}</small>
                      </span>
                      <small>
                        {unknown && t.status === 'claimed'
                          ? '結果待確認'
                          : t.receipt?.approved
                            ? '複核通過'
                            : (labels[t.status] ?? t.status)}
                      </small>
                    </button>
                    {t.code && <small>{t.code}</small>}
                    <ChangeRoleModel
                      bridge={bridge}
                      team={team}
                      task={t}
                      leader={choice}
                      approval={approvalPolicy}
                      routes={routes}
                      refresh={refresh}
                      sessionId={view.sessionId}
                    />
                    {t.permission === 'propose' && t.status === 'completed' && t.jobId && (
                      <Adoption team={team} task={t} bridge={bridge} view={view} />
                    )}
                    {again && (
                      <div className="neo-team-retry">
                        {t.needsDiagnosis && (
                          <input
                            placeholder="失敗原因與已改變的條件"
                            aria-label="重試說明"
                            value={diagnoses[t.operationId] ?? ''}
                            onChange={(e) => set((s) => ({ ...s, [t.operationId]: e.target.value }))}
                          />
                        )}
                        <button
                          type="button"
                          disabled={busy || (t.needsDiagnosis && !diagnoses[t.operationId]?.trim())}
                          onClick={() =>
                            run('resume', {
                              id: team.id,
                              command: {
                                revision: team.revision,
                                operationId: t.operationId,
                                diagnosis: diagnoses[t.operationId],
                              },
                            })
                          }
                        >
                          重試此任務
                        </button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
            <footer>
              <span>{unknown ? '等待核對' : (completionText(team) ?? labels[team.phase])}</span>
              {unknown && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => run('resume', { id: team.id, command: { revision: team.revision } })}
                >
                  核對並繼續
                </button>
              )}
              {(unknown || team.running || team.phase === 'blocked') && (
                <button type="button" disabled={busy} onClick={() => run('cancel', { id: team.id })}>
                  停止這支團隊
                </button>
              )}
            </footer>
          </article>
        )
      })}
    </section>
  )
}

function approval(preview, routes) {
  return (
    <section className="neo-team-preview">
      <h3>確認分工與傳送範圍</h3>
      <p>{preview.tasks[0].brief}</p>
      <ul>
        {preview.tasks.map((t) => (
          <li key={t.id}>
            <b>{roleName(preview, t.role)}</b>
            <small>
              {recipient(routes, preview.roles[t.role].selection)} · {preview.roles[t.role].protocol}
            </small>
            {t.dependsOn.length > 0 && (
              <small>
                {uiText('接收 {names} 的結果', {
                  names: t.dependsOn
                    .map((id) => roleName(preview, preview.tasks.find((s) => s.id === id).role))
                    .join(' · '),
                })}
              </small>
            )}
          </li>
        ))}
      </ul>
      {preview.revision && <small>Git 提案 · {preview.revision.slice(0, 10)}</small>}
      {preview.tasks[0].sources.map((f) => (
        <div key={f.path}>
          {f.path} · {f.bytes.toLocaleString()} B
        </div>
      ))}
      <p>每位成員會收到任務說明和所選檔案全文。複核者也會收到前置任務的結果。每次模型請求可能產生費用。</p>
      {preview.tasks.some((t) => t.permission === 'propose') && (
        <small>通過複核後仍需你手動採納編輯建議。</small>
      )}
    </section>
  )
}

export function TeamPanel({
  bridge,
  view,
  ctx,
  choice,
  routes,
  refresh,
  showReceipt,
  approval: approvalPolicy,
  focusJob,
}) {
  const sessionId = view.sessionId
  const preferences = useRoleSettings(bridge, true)
  const [teams, show] = useState([]),
    [brief, write] = useState(''),
    [files, pick] = useState([])
  const [editing, toggle] = useState(false),
    [overrides, route] = useState({}),
    [extra, custom] = useState([])
  const [check, setCheck] = useState(null),
    [error, issue] = useState(''),
    [busy, setBusy] = useState(false)
  const epoch = useRef(0),
    lock = useRef(false)
  const canEdit = Boolean(view.writable && ctx?.revision)
  const [manual, expandManual] = useState(false)
  const roleKey = (key) => extra.find((r) => r.key === key)?.name.trim() ?? key
  const members = [
    ...(editing ? ['implementer'] : ['architect', 'test_engineer']),
    ...extra.map((r) => r.key),
    'reviewer',
  ]
  const leader = selection(choice)
  const roleIds = members.map(roleKey)
  const duplicateRole =
    new Set(roleIds).size !== members.length ||
    extra.some((t) => Object.hasOwn(roles, t.name.trim()) || t.name.trim() === '__proto__')
  useEffect(() => {
    let active = true,
      serial = 0
    const load = () => {
      const tag = ++serial
      bridge.request('team/list', { sessionId }).then(
        (rows) => {
          if (active && tag === serial) show(rows)
        },
        (err) => {
          if (active && tag === serial) issue(err.message)
        },
      )
    }
    const off = bridge.onEvent?.((e) => {
      if (e.type === 'team/changed' && e.sessionId === sessionId && (!view.birth || view.birth === e.birth))
        load()
    })
    load()
    return () => {
      active = false
      epoch.current++
      off?.()
    }
  }, [bridge, sessionId, view.birth])
  function definition() {
    const tasks = members.map((key) => ({
      id: key,
      role: roleKey(key),
      brief: brief.trim(),
      files,
      dependsOn: key === 'reviewer' ? members.slice(0, -1) : [],
    }))
    return {
      id: crypto.randomUUID(),
      leader,
      roles: Object.fromEntries(
        extra.map((t) => [t.name.trim(), { name: t.name.trim(), description: t.description.trim() }]),
      ),
      accessByRole: { reviewer: 'review', ...(editing && { implementer: 'propose' }) },
      overrides: Object.fromEntries(
        members.filter((key) => overrides[key]).map((key) => [roleKey(key), selection(overrides[key])]),
      ),
      tasks,
      policy: { concurrency: members.length - 1, requireReview: true },
    }
  }
  async function run(action, params = {}) {
    if (lock.current) return
    const tag = epoch.current
    lock.current = true
    setBusy(true)
    issue('')
    try {
      const value = await bridge.request('team/' + action, { sessionId, ...params })
      if (epoch.current !== tag) return
      if (action === 'preview') setCheck({ definition: params.definition, preview: value })
      else {
        if (action === 'start') {
          setCheck(null)
          write('')
          pick([])
          expandManual(false)
        }
        show((previous) =>
          previous.some((t) => t.id === value.id && t.revision >= value.revision)
            ? previous
            : [value, ...previous.filter((s) => s.id !== value.id)],
        )
      }
    } catch (err) {
      if (epoch.current === tag) {
        issue(err.message)
        if (action === 'start') setCheck(null)
      }
    } finally {
      lock.current = false
      if (epoch.current === tag) setBusy(false)
    }
  }
  const update = (key, attrs) =>
    custom((items) => items.map((item) => (item.key === key ? { ...item, ...attrs } : item)))
  const selected = (key) => {
    const byRole = preferences.saved?.byRole ?? {}
    const role = roleKey(key)
    const current =
      overrides[key] ??
      (Object.hasOwn(byRole, role) ? byRole[role] : null) ??
      preferences.saved?.shared ??
      leader
    return selectedRoute(routes, current)
  }
  return (
    <div className="neo-team">
      {!check && (
        <TeamResults
          teams={teams}
          busy={busy}
          run={run}
          showReceipt={showReceipt}
          routes={routes}
          bridge={bridge}
          view={view}
          choice={choice}
          approvalPolicy={approvalPolicy}
          refresh={refresh}
          focusJob={focusJob}
        />
      )}
      {preferences.error && <p role="alert">{preferences.error}</p>}
      {!teams.length && !check && (
        <p>
          {approvalPolicy === 'scoped'
            ? '目前可手動分工。若要在對話中提出分工，請使用可詢問的核准模式。'
            : '在主會話說明要分頭處理的工作。核准委派後，可在這裡查看進度和結果。'}
        </p>
      )}
      {check ? (
        <>
          {approval(check.preview, routes)}
          <div className="neo-team-actions">
            <button type="button" disabled={busy} onClick={() => setCheck(null)}>
              <ChevronLeft size={14} />
              返回編輯
            </button>
            <button
              type="button"
              disabled={busy}
              className="neo-team-primary"
              onClick={() => run('start', { definition: check.definition, digest: check.preview.digest })}
            >
              啟動團隊 <ArrowRight size={14} />
            </button>
          </div>
        </>
      ) : (
        <details
          className="neo-manual-team"
          open={manual}
          onToggle={(e) => expandManual(e.currentTarget.open)}
        >
          <summary>
            <Users size={16} /> 手動分工
          </summary>
          <div className="neo-manual-team-body">
            {!ctx?.exists ? (
              <p>請先送出一則訊息，再從這個會話建立團隊。</p>
            ) : (
              <>
                {canEdit && (
                  <div className="neo-work-kinds" role="group" aria-label="協作方式">
                    <button type="button" aria-pressed={!editing} onClick={() => toggle(false)}>
                      平行分析
                    </button>
                    <button type="button" aria-pressed={editing} onClick={() => toggle(true)}>
                      提案與複核
                    </button>
                  </div>
                )}
                <label>
                  共同任務
                  <textarea
                    rows={3}
                    value={brief}
                    onChange={(e) => write(e.target.value)}
                    placeholder="說明目標、限制和驗收條件"
                  />
                </label>
                <ReviewFiles
                  bridge={bridge}
                  id={sessionId}
                  paths={files}
                  change={pick}
                  revision={ctx.revision ?? null}
                  sourceChanged={refresh}
                />
                <p>
                  {editing
                    ? '在獨立提案建立建議，再交給另一名成員複核。'
                    : '成員各自分析後，複核者會比對所有結果。全程唯讀。'}
                </p>
                <ol className="neo-team-roles">
                  {members.map((key, index) => {
                    const user = extra.find((r) => r.key === key)
                    const current = selected(key)
                    return (
                      <li key={key}>
                        <header>
                          <span>{index + 1}</span>
                          <b>{roles[key] ?? '自訂角色'}</b>
                          {overrides[key] && (
                            <button type="button" onClick={() => route((prev) => ({ ...prev, [key]: null }))}>
                              使用預設
                            </button>
                          )}
                          {user && (
                            <button
                              type="button"
                              aria-label="移除角色"
                              onClick={() => custom((prev) => prev.filter((r) => r.key !== key))}
                            >
                              <X size={14} />
                            </button>
                          )}
                        </header>
                        {user && (
                          <>
                            <input
                              aria-label="角色名稱"
                              placeholder="角色名稱"
                              value={user.name}
                              maxLength={128}
                              onChange={(e) => update(key, { name: e.target.value })}
                            />
                            <small>名稱也是角色 ID，可沿用設定中的模型偏好。</small>
                            <textarea
                              aria-label="角色職責"
                              placeholder="說明這位成員應檢查什麼"
                              rows={2}
                              value={user.description}
                              onChange={(e) => update(key, { description: e.target.value })}
                            />
                          </>
                        )}
                        <WorkModelControl
                          routes={routes}
                          current={current}
                          select={(m) => route((prev) => ({ ...prev, [key]: selection(m) }))}
                          refresh={refresh}
                        />
                        <small>
                          {current
                            ? [current.providerLabel, current.protocol].filter(Boolean).join(' · ')
                            : '請選擇可用的模型'}
                        </small>
                      </li>
                    )
                  })}
                </ol>
                {duplicateRole && <p role="alert">請為每個角色使用不同的名稱。</p>}
                <div className="neo-team-actions">
                  <button
                    type="button"
                    onClick={() =>
                      custom((prev) => [
                        ...prev,
                        { key: 'role-' + crypto.randomUUID(), name: '', description: '' },
                      ])
                    }
                  >
                    <Plus size={14} />
                    新增角色
                  </button>
                  <button
                    className="neo-team-primary"
                    type="button"
                    disabled={
                      busy ||
                      duplicateRole ||
                      !brief.trim() ||
                      members.some((k) => !selected(k)) ||
                      (editing && (!files.length || !canEdit)) ||
                      extra.some((item) => !item.name.trim() || !item.description.trim())
                    }
                    onClick={() => run('preview', { definition: definition() })}
                  >
                    預覽分工 <ArrowRight size={14} />
                  </button>
                </div>
              </>
            )}
          </div>
        </details>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
