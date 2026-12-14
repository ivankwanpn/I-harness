import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Blocks,
  Bot,
  CodeXml,
  FlaskConical,
  Plus,
  Repeat2,
  RotateCcw,
  ScanSearch,
  Stethoscope,
  Users,
  X,
} from 'lucide-react'
import { WorkModelControl } from './WorkControls.jsx'
import { sameProtocolModel, providerText, effortText } from './model-choice.mjs'
import { roleName, roles } from './team-labels.mjs'
import { uiText } from './ui-language.mjs'
import './role-models.css'

export function selectedRoute(routes, choice) {
  const route = routes.find((r) => sameProtocolModel(choice, r))
  return route && { ...route, reasoningEffort: choice?.reasoningEffort }
}
const modelChoice = (m) =>
  m && {
    profile: m.profile ?? null,
    model: m.model,
    ...(m.protocol && { protocol: m.protocol }),
    ...(m.reasoningEffort && { reasoningEffort: m.reasoningEffort }),
  }
const details = (routes, choice) => {
  const row = selectedRoute(routes, choice)
  return [
    providerText(row, routes) || choice?.profile,
    choice?.model,
    row?.protocol ?? choice?.protocol,
    choice?.reasoningEffort && effortText(choice.reasoningEffort),
  ]
    .filter(Boolean)
    .join(' · ')
}
export function useRoleSettings(bridge, open) {
  const [saved, set] = useState(null),
    [revision, refresh] = useState(0),
    [error, tell] = useState('')
  useEffect(() => {
    if (!open) return
    let alive = true,
      serial = 0
    const load = () => {
      const tag = ++serial
      void bridge.request('settings/role-models').then(
        (v) => {
          if (alive && tag === serial) {
            set((current) => (current?.revision > v.revision ? current : v))
            tell('')
          }
        },
        (e) => {
          if (alive && tag === serial) tell(e.message)
        },
      )
    }
    const off = bridge.onEvent?.((e) => {
      if (e.type === 'role-models/changed') load()
    })
    window.addEventListener('focus', load)
    load()
    return () => {
      alive = false
      off?.()
      window.removeEventListener('focus', load)
    }
  }, [bridge, open, revision])
  return { saved, set, error, retry: () => refresh((n) => n + 1) }
}
const builtIn = ['architect', 'implementer', 'test_engineer', 'reviewer', 'diagnostician']
const roleIcons = {
  architect: Blocks,
  implementer: CodeXml,
  test_engineer: FlaskConical,
  reviewer: ScanSearch,
  diagnostician: Stethoscope,
}

function RolePreference({ role, saved, directory, changing, save }) {
  const shared = role === null
  const own = shared ? saved.shared : Object.hasOwn(saved.byRole, role) ? saved.byRole[role] : null
  const effective = own || saved.shared
  const source = own ? 'direct' : effective ? 'shared' : 'leader'
  const label = shared ? '共用預設' : Object.hasOwn(roles, role) ? roles[role] : role
  const Icon = shared ? Users : Object.hasOwn(roleIcons, role) ? roleIcons[role] : Bot
  const active = selectedRoute(directory.routes, effective)
  const provider = [
    providerText(active, directory.routes) || effective?.profile,
    active?.protocol ?? effective?.protocol,
  ]
    .filter(Boolean)
    .join(' · ')
  const reset = shared ? '跟隨會話模型' : builtIn.includes(role) ? '恢復預設' : '移除指定模型'
  return (
    <div
      className="neo-role-pref"
      data-role-key={role ?? ''}
      data-source={source}
      role="group"
      aria-label={label}
    >
      <div className="neo-role-identity">
        <Icon size={16} aria-hidden="true" />
        <div>
          <div className="neo-role-name">
            <span className="neo-role-title">{label}</span>
            {source === 'shared' && <small className="neo-role-source">共用</small>}
          </div>
          {provider && (
            <small className="neo-role-provider" title={provider}>
              {provider}
            </small>
          )}
          {directory.loaded && effective && !active && (
            <small className="neo-role-unavailable">模型無法使用，請重新選擇。</small>
          )}
        </div>
      </div>
      <WorkModelControl
        follow
        scopeLabel={[label, provider].filter(Boolean).join(' · ')}
        disabled={changing}
        routes={directory.routes}
        refresh={directory.refresh}
        error={directory.error}
        current={active ?? effective}
        select={(m) => save(role, modelChoice(m))}
        selectEffort={(m) => save(role, modelChoice(m), { effortOnly: true })}
      />
      {own && (
        <button
          className="neo-role-reset neo-icon"
          type="button"
          title={reset}
          aria-label={reset + ' · ' + label}
          disabled={changing}
          onClick={() => save(role, null)}
        >
          {shared || builtIn.includes(role) ? <RotateCcw size={15} /> : <X size={15} />}
        </button>
      )}
    </div>
  )
}

export function RoleModelSettings({ bridge, directory }) {
  const { saved, set, error, retry } = useRoleSettings(bridge, true)
  const [adding, add] = useState(false)
  const [custom, name] = useState('')
  const [changing, work] = useState(false)
  const [failure, tell] = useState('')
  const [check, ask] = useState(null)
  const lock = useRef(false)
  const panel = useRef(null)
  const nextFocus = useRef()
  useLayoutEffect(() => {
    const target = nextFocus.current
    if (changing || !target || !panel.current) return
    nextFocus.current = undefined
    if (document.activeElement !== document.body && !panel.current.contains(document.activeElement)) return
    const row = [...panel.current.querySelectorAll('[data-role-key]')].find(
      (element) => element.dataset.roleKey === target.role,
    )
    const button =
      row?.querySelectorAll('.neo-work-route button')[target.effortOnly ? 1 : 0] ??
      row?.querySelector('.neo-work-route button') ??
      panel.current.querySelector('.neo-role-add')
    button?.focus()
  }, [changing, adding, saved])
  const extras = Object.keys(saved?.byRole ?? {}).filter((r) => !builtIn.includes(r))
  const role = custom.trim()
  const duplicate = builtIn.includes(role) || extras.includes(role)
  function cancel() {
    nextFocus.current = {}
    name('')
    add(false)
  }
  async function save(key, selection, { creating, effortOnly } = {}) {
    if (!saved || lock.current || (creating && (!role || duplicate))) return
    lock.current = true
    ask(null)
    nextFocus.current = { role: key ?? '', effortOnly }
    work(true)
    tell('')
    try {
      const update = await bridge.request('settings/save-role-model', {
        revision: saved.revision,
        role: key,
        selection,
        ...(effortOnly && { effortOnly: true }),
      })
      set((current) => (current?.revision > update.revision ? current : update))
      if (creating) {
        name('')
        add(false)
      }
    } catch (e) {
      tell(e.message)
      if (effortOnly && e.code === 'ROLE_ROUTE_CHANGED') {
        // Confirm the saved owner and its original effort. Never replay the
        // rejected effort change or turn a shared role into an override.
        const owner = key !== null && Object.hasOwn(saved.byRole, key) ? key : null
        const pinned = owner === null ? saved.shared : saved.byRole[owner]
        if (pinned) ask({ owner, pinned, revision: saved.revision })
        directory.refresh()
      }
      // A sibling window may have changed a different row. Read the current
      // revision instead of replaying this selection over it.
      try {
        const latest = await bridge.request('settings/role-models')
        set((current) => (current?.revision > latest.revision ? current : latest))
      } catch {}
    } finally {
      work(false)
      lock.current = false
    }
  }
  return (
    <div className="neo-role-settings" aria-busy={changing} ref={panel}>
      <p>只影響此工作區之後的新分工。未指定的角色使用共用模型，未設定共用模型時跟隨主會話。</p>
      {saved &&
        [null, ...builtIn, ...extras].map((key) => (
          <RolePreference
            key={key ?? ''}
            role={key}
            saved={saved}
            directory={directory}
            changing={changing}
            save={save}
          />
        ))}
      {saved && (
        <div className="neo-role-bottom">
          {adding ? (
            <>
              <input
                autoFocus
                value={custom}
                maxLength={128}
                disabled={changing}
                onChange={(e) => name(e.target.value)}
                placeholder="角色 ID"
                aria-label="角色 ID"
              />
              <WorkModelControl
                routes={directory.routes}
                refresh={directory.refresh}
                error={directory.error}
                disabled={!role || duplicate || changing}
                select={(m) => save(role, modelChoice(m), { creating: true })}
              />
              <button type="button" disabled={changing} onClick={cancel}>
                取消
              </button>
              <small role="status">
                {duplicate ? '這個角色已在清單中。' : '輸入角色 ID，選擇模型後自動儲存。'}
              </small>
            </>
          ) : (
            <button
              className="neo-role-add neo-pref-link"
              disabled={changing}
              type="button"
              onClick={() => add(true)}
            >
              <Plus size={15} aria-hidden="true" />
              自訂角色
            </button>
          )}
        </div>
      )}
      {(failure || error) && <p role="alert">{failure || error}</p>}
      {check &&
        !error &&
        check.revision === saved?.revision &&
        selectedRoute(directory.routes, check.pinned) && (
          <div className="neo-role-bottom">
            <small>
              {check.owner === null
                ? '共用預設'
                : Object.hasOwn(roles, check.owner)
                  ? roles[check.owner]
                  : check.owner}
              {' · '}
              {details(directory.routes, check.pinned)}
            </small>
            <small>請先到「供應商與模型」核對連線。重新確認會保留原有強度。</small>
            <button type="button" disabled={changing} onClick={() => save(check.owner, check.pinned)}>
              重新確認連線
            </button>
            <button
              type="button"
              disabled={changing}
              onClick={() => {
                ask(null)
                tell('')
              }}
            >
              取消
            </button>
          </div>
        )}
      {error && (
        <div className="neo-role-bottom">
          <button type="button" onClick={retry}>
            重新讀取角色設定
          </button>
        </div>
      )}
    </div>
  )
}

export function ChangeRoleModel({ bridge, team, task, leader, approval, routes, refresh, sessionId }) {
  const [proposal, pick] = useState(),
    [check, review] = useState(null),
    [open, expand] = useState(false)
  const [busy, setBusy] = useState(false),
    [issue, report] = useState(''),
    [notice, notify] = useState('')
  const change = team.changes?.find((c) => c.operationId === task.operationId)
  const current = task.selection ?? team.roles[task.role]?.selection
  const candidate = selectedRoute(routes, proposal ?? current)
  const reviewing = check?.tasks.some((t) => t.status === 'claimed')
  const eligible = team.running && ['pending', 'claimed'].includes(task.status)
  if (!eligible) return null
  async function send() {
    if (busy || !candidate) return
    setBusy(true)
    report('')
    try {
      const params = { sessionId, id: team.id, role: task.role, selection: modelChoice(candidate) }
      if (!check) {
        review(await bridge.request('team/preview-model', params))
        return
      }
      const result = await bridge.request('team/change-model', {
        ...params,
        digest: check.digest,
        leader: modelChoice(leader),
        approval,
      })
      review(null)
      expand(false)
      pick(undefined)
      notify(
        result.review === 'unavailable'
          ? '主代理未收到要求，進行中的工作會繼續。'
          : result.review === 'requested'
            ? '已請主代理評估，原工作照常進行。'
            : '已更新尚未派出的任務。',
      )
    } catch (e) {
      review(null)
      report(e.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="neo-team-change">
      {change ? (
        <small role="status">
          {change.decided ? '正在核對原工作的停止收據…' : '主代理評估中 · 原工作繼續執行'}
        </small>
      ) : open ? (
        <div className="neo-role-transfer">
          <header>
            <b>{roleName(team, task.role)}</b>
            <button
              type="button"
              aria-label="取消更換"
              onClick={() => {
                expand(false)
                review(null)
                pick(undefined)
                report('')
              }}
            >
              <X size={15} />
            </button>
          </header>
          {!check && (
            <WorkModelControl
              routes={routes}
              current={candidate}
              select={(m) => pick(modelChoice(m))}
              refresh={refresh}
            />
          )}
          <small>
            {details(routes, current)} → {details(routes, check?.selection ?? candidate)}
          </small>
          {check && (
            <>
              {check.tasks.map((entry) => (
                <div key={entry.operationId}>
                  <b>{entry.brief}</b>
                  {entry.files.map((f) => (
                    <small key={f.path}>
                      {f.path} · {f.bytes.toLocaleString()} B
                    </small>
                  ))}
                  {entry.dependsOn.length > 0 && <small>會附上已核對的前置任務結果。</small>}
                </div>
              ))}
              <p>僅變更這支團隊的分工。新模型會收到任務說明和上列內容，用量分開計算。</p>
              {reviewing && (
                <p>
                  進行中的工作交由主代理決定是否停止。評估可能產生模型費用。未確認停止前，原工作不會重派。
                </p>
              )}
            </>
          )}
          {issue && <p role="alert">{issue}</p>}
          <button type="button" disabled={busy || !proposal || !candidate} onClick={send}>
            {!check ? '核對變更' : reviewing ? '請主代理評估' : '套用至待派任務'}
          </button>
        </div>
      ) : (
        <>
          <button
            type="button"
            onClick={() => {
              expand(true)
              notify('')
            }}
          >
            <Repeat2 size={12} /> 更換模型
          </button>
          {notice && <small role="status">{notice}</small>}
        </>
      )}
    </div>
  )
}
