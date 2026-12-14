import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Activity,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Layers,
  Monitor,
  Pencil,
  ShieldCheck,
  Terminal,
} from 'lucide-react'
import { QuestionWaitSetting } from './QuestionWaitSetting.jsx'
import { FollowUpSetting } from './FollowUpSetting.jsx'
import { WorkModelPreference, useWorkModelChoices } from './WorkControls.jsx'
import { RoleModelSettings } from './RoleModels.jsx'
import { unboundDrafts } from './workspace-preferences.mjs'
import { RememberedApprovals } from './RememberedApprovals.jsx'
import { ReviewerSetting } from './ReviewerSetting.jsx'

const basename = (path) => path?.split(/[\\/]/).at(-1) || path
function Group({ title, action, children }) {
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

function WorkspaceLabel({ folder }) {
  return (
    <div className="neo-setting-path neo-pref-place">
      <span className="neo-pref-symbol">
        <FolderOpen size={19} />
      </span>
      <div>
        <strong>{basename(folder)}</strong>
        <small>{folder}</small>
      </div>
    </div>
  )
}

export function GeneralSettings({ bridge, scope, sort, setSort }) {
  const directory = useWorkModelChoices(bridge, scope)
  const [drafts, setDrafts] = useState(null)
  const [error, issue] = useState('')
  function inspect(open) {
    issue('')
    try {
      setDrafts(open ? unboundDrafts(localStorage) : null)
    } catch {
      issue('無法讀取這台裝置上的草稿。')
    }
  }
  return (
    <>
      <Group title="對話">
        <FollowUpSetting />
        <QuestionWaitSetting bridge={bridge} />
        <label className="neo-setting-row">
          <span>側欄會話順序</span>
          <select aria-label="側欄會話順序" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="recent">最近活動</option>
            <option value="name">名稱</option>
          </select>
        </label>
      </Group>
      <Group title="背景工作">
        <WorkModelPreference key={scope} directory={directory} scope={scope} />
      </Group>
      <Group title="子代理的模型偏好">
        <RoleModelSettings key={'role-' + scope} bridge={bridge} directory={directory} />
      </Group>
      <Group title="草稿">
        <details
          className="neo-legacy-drafts"
          onToggle={(e) => {
            if (e.currentTarget === e.target) inspect(e.currentTarget.open)
          }}
        >
          <summary>取回未歸屬的文字草稿</summary>
          <p>只顯示這台裝置上尚未對應到會話的草稿，開啟時不會送出訊息。</p>
          {error && <p role="alert">{error}</p>}
          {drafts?.length === 0 && <small>目前沒有未歸屬的草稿。</small>}
          {drafts?.map((row) => (
            <details key={row.key}>
              <summary>
                {row.workspace} · {row.session}
              </summary>
              <textarea
                readOnly
                aria-label="舊草稿文字"
                value={row.text}
                onFocus={(e) => e.currentTarget.select()}
              />
            </details>
          ))}
        </details>
      </Group>
    </>
  )
}

export function ProjectSettings({ info, nav }) {
  const folders = nav.state?.folders ?? [],
    projects = nav.state?.projects ?? []
  const current = folders.find((f) => f.id === info.sessionScope)
  const [edit, draft] = useState(null),
    [busy, lock] = useState(false),
    [error, issue] = useState('')
  const target = useRef(null)
  function start(button, project) {
    target.current = button
    issue('')
    draft({ project: project?.id, name: project?.name ?? '', revision: nav.state?.revision })
  }
  function close() {
    draft(null)
  }
  useLayoutEffect(() => {
    if (!edit && !busy && target.current) {
      target.current.focus({ preventScroll: true })
      target.current = null
    }
  }, [edit, busy])
  async function apply(command) {
    if (busy) return
    if (edit && edit.revision !== nav.state?.revision) {
      issue('專案清單已在其他視窗更新。請取消編輯後重新選擇專案。')
      return
    }
    lock(true)
    issue('')
    try {
      await nav.edit(command)
      close()
    } catch (e) {
      issue(e.message)
    } finally {
      lock(false)
    }
  }
  const form = edit && (
    <form
      className="neo-project-form neo-pref-form"
      onSubmit={(e) => {
        e.preventDefault()
        if (edit.name.trim())
          void apply({
            action: edit.project ? 'rename' : 'create',
            project: edit.project,
            name: edit.name.trim(),
          })
      }}
    >
      <label htmlFor="neo-project-name">專案名稱</label>
      <input
        id="neo-project-name"
        value={edit.name}
        disabled={busy}
        autoFocus
        maxLength={128}
        onChange={(e) => draft({ ...edit, name: e.target.value })}
      />
      <div className="neo-pref-actions">
        <button type="button" disabled={busy} onClick={close}>
          取消
        </button>
        <button type="submit" className="neo-pref-primary" disabled={busy || !edit.name.trim()}>
          儲存
        </button>
      </div>
    </form>
  )
  return (
    <>
      <Group title="目前工作區">
        <WorkspaceLabel folder={info.workspace} />
        <label className="neo-setting-row">
          <span>
            所屬專案<small>分組只改變側欄的排列，檔案會保留在原位置。</small>
          </span>
          <select
            aria-label="所屬專案"
            disabled={!current || busy || !!edit}
            value={current?.project ?? ''}
            onChange={(e) => apply({ action: 'assign', project: e.target.value || null })}
          >
            <option value="">未分組</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </Group>
      <Group
        title="我的專案"
        action={
          <button
            type="button"
            className="neo-pref-primary"
            disabled={!current || busy || !!edit}
            onClick={(e) => start(e.currentTarget)}
          >
            <FolderPlus size={15} />
            建立專案並加入
          </button>
        }
      >
        {edit && !edit.project && form}
        {!projects.length && !edit && (
          <p className="neo-pref-empty">尚未建立專案。可以把相關工作區放在同一個專案下。</p>
        )}
        {projects.map((p) => {
          const members = folders.filter((f) => f.project === p.id),
            selected = current?.project === p.id
          return (
            <React.Fragment key={p.id}>
              <div className="neo-setting-row">
                <span className="neo-pref-row-name">
                  <span className="neo-pref-symbol">
                    <Folder size={17} />
                  </span>
                  <span>
                    {p.name} {selected && <span className="neo-pref-tag">目前</span>}
                    <small>
                      {members.length ? members.map((f) => basename(f.path)).join('、') : '尚未加入工作區'}
                    </small>
                  </span>
                </span>
                <button
                  type="button"
                  disabled={busy || !!edit || !current}
                  title={'重新命名 ' + p.name}
                  aria-label={'重新命名專案 ' + p.name}
                  onClick={(e) => start(e.currentTarget, p)}
                >
                  <Pencil size={14} />
                  {selected ? '重新命名專案' : '重新命名'}
                </button>
              </div>
              {edit?.project === p.id && form}
            </React.Fragment>
          )
        })}
      </Group>
      {error && <p role="alert">{error}</p>}
    </>
  )
}

export function AccessSettings({ bridge, info, view, approval, modeBusy, setMode }) {
  const local = view?.live ? view.live.approval === 'full-access' : view?.fullAccessActive
  const [runtime, observed] = useState(null)
  useEffect(() => {
    let active = true,
      sequence = 0
    const sessionId = view?.sessionId
    const refresh = () => {
      if (!sessionId) return
      const revision = ++sequence
      void bridge.request('tests/runtime', { sessionId }).then(
        (value) => {
          if (active && revision === sequence) observed(value ?? null)
        },
        () => {
          if (active && revision === sequence) observed(null)
        },
      )
    }
    observed(null)
    refresh()
    const off = bridge.onEvent?.((e) => {
      if (e.type === 'runtime/changed') refresh()
    })
    return () => {
      active = false
      off?.()
    }
  }, [bridge, view?.sessionId])
  return (
    <>
      <Group title="核准模式">
        {approval}
        <ReviewerSetting bridge={bridge} />
      </Group>
      <Group
        title="會話的操作範圍"
        action={
          view && (
            <span className="neo-pref-tag">
              {local ? '完整存取權' : view.writable ? '可編輯提案' : '唯讀'}
            </span>
          )
        }
      >
        <WorkspaceLabel folder={info.workspace} />
        <dl className="neo-pref-facts">
          <dt>
            <GitBranch size={15} />
            模型讀取來源
          </dt>
          <dd>
            {!view ? '尚未開啟會話' : view.fileSourceKind === 'proposal' ? 'Git 提案快照' : '工作區檔案'}
          </dd>
          <dt>
            <ShieldCheck size={15} />
            模型寫入範圍
          </dt>
          <dd>
            {local ? '目前使用者可存取的本機檔案' : view?.writable ? '本會話的 Git 提案' : '唯讀'}
            {local && <small>本機指令直接作用於工作區，可使用網路。切換核准模式即可撤回。</small>}
          </dd>
          <dt>
            <Terminal size={15} />
            測試環境
          </dt>
          <dd>
            {runtime?.source === 'launch' || info.verification
              ? 'Linux Node 已選取 · 啟動參數'
              : runtime?.configured
                ? 'Linux Node 已選取 · 此工作區'
                : runtime
                  ? '尚未選擇 Linux Node'
                  : '尚未核對執行環境'}
            <small>隔離工作使用 Linux 或 WSL2。實際執行結果請查看工作收據。</small>
          </dd>
        </dl>
        {view?.proposal && (
          <label className="neo-setting-row">
            <span>
              允許後續訊息編輯此提案<small>變更會寫入本會話的 Git 提案。</small>
            </span>
            <input
              type="checkbox"
              checked={view.writable}
              disabled={modeBusy}
              onChange={(e) => setMode(e.target.checked ? 'proposal' : 'read')}
            />
          </label>
        )}
      </Group>
      {view && <RememberedApprovals key={view.sessionId} bridge={bridge} id={view.sessionId} />}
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
