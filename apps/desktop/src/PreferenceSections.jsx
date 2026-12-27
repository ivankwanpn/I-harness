import React, { useEffect, useId, useRef, useState } from 'react'
import { Activity, GitBranch, Layers, Monitor } from 'lucide-react'
import { QuestionWaitSetting } from './QuestionWaitSetting.jsx'
import { FollowUpSetting } from './FollowUpSetting.jsx'
import { WorkModelPreference, useWorkModelChoices } from './WorkControls.jsx'
import { RoleModelSettings } from './RoleModels.jsx'
import { ReviewerSetting } from './ReviewerSetting.jsx'
import { useSettingsChanges } from './SettingsLeave.jsx'

export function Group({ title, action, children }) {
  return (
    <div className="neo-pref-group">
      <div className="neo-pref-subhead">
        <h4>{title}</h4>
        {action && <div className="neo-setting-actions">{action}</div>}
      </div>
      <div className="neo-pref-card">{children}</div>
    </div>
  )
}

function SubagentCapacity({ bridge }) {
  const id = useId()
  const [saved, setSaved] = useState(null)
  const [draft, edit] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [reload, refresh] = useState(0)
  const lock = useRef(false)

  function accept(next) {
    setSaved(current => current?.revision > next.revision ? current : next)
  }

  useEffect(() => {
    let sequence = 0
    const read = async () => {
      const tag = ++sequence
      try {
        const next = await bridge.request('settings/subagent-capacity')
        if (tag === sequence) accept(next)
      } catch (e) {
        if (tag === sequence) setError(e.message)
      }
    }
    const off = bridge.onEvent?.(event => {
      if (event.type === 'subagent-capacity/changed') void read()
    })
    window.addEventListener('focus', read)
    void read()
    return () => {
      sequence++
      off?.()
      window.removeEventListener('focus', read)
    }
  }, [bridge, reload])

  const value = draft?.value ?? saved?.maxActiveSubagents ?? ''
  const count = Number(value)
  const invalid = !!draft && (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count < 1)
  const changed = !!draft && count !== saved?.maxActiveSubagents
  useSettingsChanges(changed || invalid, saving)
  const stale = !saving && changed && saved.revision !== draft.revision
  const canSave = changed && !stale && !invalid && !error && !saving
  function reset() {
    edit(null)
    setError('')
    if (error || stale) refresh(n => n + 1)
  }
  async function save(event) {
    event.preventDefault()
    if (lock.current || !canSave) return
    lock.current = true
    setSaving(true)
    try {
      accept(await bridge.request('settings/save-subagent-capacity', {
        revision: draft.revision, maxActiveSubagents: count,
      }))
      edit(null)
    } catch (e) {
      setError(e.message)
    } finally {
      lock.current = false
      setSaving(false)
    }
  }
  return (
    <form className="neo-setting-row neo-subagent-capacity" noValidate onSubmit={save} aria-busy={saving}>
      <span>
        <label htmlFor={id}>同時執行的子代理數</label>
        <small id={id + '-hint'}>每個會話的所有角色共用此上限，預設為 8。下次啟動或恢復子代理時生效，執行中的工作不受影響。</small>
        {(error || stale || invalid) && <small role="alert">{error ||
          (stale ? '子代理上限已有變更，請重新讀取。' : '請輸入大於零的整數。')}</small>}
      </span>
      <div className="neo-setting-actions">
        <input type="number" inputMode="numeric" min={1} max={Number.MAX_SAFE_INTEGER} step={1} required
          id={id} aria-label="同時執行的子代理數" aria-describedby={id + '-hint'} aria-invalid={invalid}
          disabled={!saved || saving} value={value}
          onChange={e => edit(e.target.value === String(saved.maxActiveSubagents)
            ? null : { revision: draft?.revision ?? saved.revision, value: e.target.value })}
          onKeyDown={e => {
            if (e.key !== 'Escape' || e.nativeEvent.isComposing || !draft) return
            e.preventDefault()
            e.stopPropagation()
            reset()
          }} />
        {error || stale
          ? <button type="button" disabled={saving} onClick={reset}>重新讀取</button>
          : <button type="submit" disabled={!canSave} aria-label="儲存子代理數量上限">儲存</button>}
      </div>
    </form>
  )
}

function WorkPreferences({ bridge, scope }) {
  const directory = useWorkModelChoices(bridge, scope)
  return (
    <>
      <Group title="背景工作">
        <WorkModelPreference key={scope} directory={directory} scope={scope} />
      </Group>
      <Group title="子代理的模型偏好">
        <SubagentCapacity bridge={bridge} />
        <RoleModelSettings key={'role-' + scope} bridge={bridge} directory={directory} />
      </Group>
      <ReviewerSetting bridge={bridge} directory={directory} />
    </>
  )
}
function BackgroundPreference({ bridge }) {
  const [value, setValue] = useState(null)
  const [error, setError] = useState('')
  const [saving, save] = useState(false)
  useEffect(() => {
    let current = true
    bridge.request('window/background').then(
      (status) => { if (current) setValue(status) },
      (e) => { if (current) setError(e.message) },
    )
    return () => { current = false }
  }, [bridge])
  async function change(enabled) {
    if (saving) return
    save(true)
    setError('')
    try {
      setValue(await bridge.request('window/background', { enabled }))
    } catch (e) {
      setError(e.message)
    } finally {
      save(false)
    }
  }
  return (
    <Group title="視窗">
      <label className="neo-setting-row">
        <span>
          關閉視窗後繼續在背景執行
          <small>{value?.available === false
            ? '無法建立系統匣圖示。關閉視窗時會結束程式。'
            : value?.enabled === false
              ? '關閉視窗時會結束程式。若要讓工作繼續，請按最小化。'
              : '點一下工作列系統匣的圖示可返回主視窗。要完全退出，請按右鍵選擇「結束程式」。'}</small>
        </span>
        <input type="checkbox" role="switch" aria-label="關閉視窗後繼續在背景執行"
          className="neo-background-switch" checked={!!value?.enabled}
          disabled={saving || !value?.available} onChange={(event) => change(event.target.checked)} />
      </label>
      {error && <p role="alert">{error}</p>}
    </Group>
  )
}

export function GeneralSettings({ bridge, sort, setSort }) {
  return (
    <>
      <Group title="對話">
        <FollowUpSetting />
        <label className="neo-setting-row">
          <span>側欄會話順序</span>
          <select aria-label="側欄會話順序" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="recent">最近活動</option>
            <option value="name">名稱</option>
          </select>
        </label>
      </Group>
      {globalThis.window?.neo?.windowsTray && <BackgroundPreference bridge={bridge} />}
    </>
  )
}
export function AgentSettings({ bridge, scope, targetPicker }) {
  return (
    <>
      {targetPicker}
      {scope && (
        <Group title="問題卡">
          <QuestionWaitSetting key={scope} bridge={bridge} />
        </Group>
      )}
      {scope && <WorkPreferences key={scope} bridge={bridge} scope={scope} />}

    </>
  )
}

export function AboutSettings({ build, showDiagnostics }) {
  return (
    <>
      {build && (
        <Group
          title="版本資訊"
          action={
            <span className="neo-pref-tag">
              {build.installed ? '已安裝' : build.packaged ? 'Portable' : 'Dev'}
              {build.source?.version && ` v${build.source.version}`}
            </span>
          }
        >
          <dl className="neo-pref-facts">
            <dt>
              <GitBranch size={15} />
              原始碼提交
            </dt>
            <dd>
              <code>{build.source?.commit ?? '未提供'}</code>
              {build.source?.dirty ? '（含本機修改）' : ''}
            </dd>
            <dt>
              <Layers size={15} />
              Node
            </dt>
            <dd>{build.node}</dd>
            <dt>
              <Monitor size={15} />
              Electron
            </dt>
            <dd>{build.electron}</dd>
          </dl>
        </Group>
      )}
      {showDiagnostics && (
        <Group title="疑難排解">
          <div className="neo-setting-row">
            <span>
              會話診斷<small>檢查目前訊息、佇列和執行狀態。可先預覽報告，再選擇是否儲存。</small>
            </span>
            <button type="button" onClick={showDiagnostics}>
              <Activity size={15} />
              會話診斷
            </button>
          </div>
        </Group>
      )}
    </>
  )
}
