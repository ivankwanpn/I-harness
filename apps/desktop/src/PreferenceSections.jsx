import React from 'react'
import { Activity, GitBranch, Layers, Monitor } from 'lucide-react'
import { QuestionWaitSetting } from './QuestionWaitSetting.jsx'
import { FollowUpSetting } from './FollowUpSetting.jsx'
import { WorkModelPreference, useWorkModelChoices } from './WorkControls.jsx'
import { RoleModelSettings } from './RoleModels.jsx'
import { ReviewerSetting } from './ReviewerSetting.jsx'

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

function WorkPreferences({ bridge, scope }) {
  const directory = useWorkModelChoices(bridge, scope)
  return (
    <>
      <Group title="背景工作">
        <WorkModelPreference key={scope} directory={directory} scope={scope} />
      </Group>
      <Group title="子代理的模型偏好">
        <RoleModelSettings key={'role-' + scope} bridge={bridge} directory={directory} />
      </Group>
      <ReviewerSetting bridge={bridge} directory={directory} />
    </>
  )
}
export function GeneralSettings({ sort, setSort }) {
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
