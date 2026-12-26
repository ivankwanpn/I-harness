import { conversationFiles } from './conversation-files.mjs'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FolderOpen, GitBranch, ShieldCheck, Terminal, Box, ArrowUpRight, X } from 'lucide-react'
import { RememberedApprovals } from './RememberedApprovals.jsx'
import { approvalDisplay } from './ToolApproval.jsx'
import { Group } from './PreferenceSections.jsx'
import { useProjectSources } from './useProjectSources.jsx'

const basename = (path) => path?.split(/[\\/]/).at(-1) || path
function WorkspaceLabel({ folder }) {
  return (
    <div className="neo-setting-path neo-pref-place">
      <span className="neo-pref-symbol">
        <FolderOpen size={19} />
      </span>
      <div>
        <strong>{basename(folder)}</strong>
        <small title={folder}>{folder}</small>
      </div>
    </div>
  )
}

function AdditionalSources({ bridge, view, workspaceAccess }) {
  const { sources, loading, issue, retry } = useProjectSources(bridge, view)
  return (
    <div className="neo-permission-sources">
      <strong>其他來源資料夾</strong>
      {loading ? (
        <small role="status">正在核對來源…</small>
      ) : issue ? (
        <small role="alert">
          {issue}{' '}
          <button type="button" onClick={retry}>
            重新讀取
          </button>
        </small>
      ) : (
        <ul>
          {sources.map((root) => (
            <li key={root.id}>
              <span title={root.workspace || root.name}>{root.workspace || root.name}</span>
              <small>
                {!root.available
                  ? '無法存取'
                  : workspaceAccess
                    ? workspaceAccess
                    : root.writable && view.writable
                      ? '可編輯提案'
                      : root.writable
                        ? '唯讀提案'
                        : '工作區唯讀'}
              </small>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function ConversationPermissions({
  bridge,
  info,
  view,
  approvalPolicy,
  restorePending = false,
  modeBusy,
  setMode,
  close,
  openSandbox,
}) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    const last = document.activeElement
    if (dialog.showModal) dialog.showModal()
    else dialog.setAttribute('open', '')
    return () => {
      dialog.close?.()
      last?.focus?.({ preventScroll: true })
    }
  }, [])
  const files = conversationFiles(view)
  const policy = view?.live?.approval ?? approvalPolicy ??
    (view?.fullAccessActive ? 'full-access' : files.editDirectory ? 'ask-changes' : 'scoped')
  const local = policy === 'full-access' && !restorePending
  const { label, description, legacy } = approvalDisplay(policy, restorePending)
  const workspaceAccess = files.editDirectory && policy !== 'scoped'
    ? local ? '可直接寫入工作區' : '核准後直接寫入工作區'
    : null
  const [runtime, observed] = useState(null)
  useEffect(() => {
    let active = true,
      sequence = 0
    const sessionId = view?.sessionId
    const refresh = () => {
      if (!sessionId || !files.snapshot) return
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
  }, [bridge, view?.sessionId, files.snapshot])
  return createPortal(
    <dialog
      className="neo-project-editor neo-chat-permissions"
      ref={ref}
      aria-labelledby="permissions-title"
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation()
      }}
      onCancel={(e) => {
        e.preventDefault()
        close?.()
      }}
    >
      <header>
        <h2 id="permissions-title">會話權限</h2>
        <button className="project-action" type="button" aria-label="關閉" onClick={close}>
          <X size={16} />
        </button>
      </header>
      <div className="neo-preferences project-editor-body">
        {view && (
          <Group
            title="會話的操作範圍"
            action={!legacy && <span className="neo-pref-tag" data-full-access={local || undefined}>{label}</span>}
          >
            <WorkspaceLabel folder={info.workspace} />
            <dl className="neo-pref-facts">
              <dt>
                <GitBranch size={15} />
                模型讀取來源
              </dt>
              <dd>{files.snapshot ? 'Git 提案快照' : '工作區檔案'}</dd>
              <dt>
                <ShieldCheck size={15} />
                模型寫入範圍
              </dt>
              <dd>
                {local
                  ? '目前使用者可存取的本機檔案'
                  : workspaceAccess ?? (files.editSnapshot ? '本會話的 Git 提案' : '唯讀')}
              </dd>
            </dl>
            {view.hasProjectSources && (
              <AdditionalSources
                key={JSON.stringify([view.sessionId, view.birth])}
                bridge={bridge}
                view={view}
                workspaceAccess={workspaceAccess}
              />
            )}
            {description && <p className="neo-sandbox-note">{description}</p>}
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
        )}
        {files.snapshot && (
          <Group
            title="沙箱"
            action={
              view?.proposal &&
              openSandbox && (
                <button type="button" onClick={openSandbox}>
                  設定測試環境
                  <ArrowUpRight size={14} />
                </button>
              )
            }
          >
            <dl className="neo-pref-facts">
              <dt>
                <Box size={15} />
                隔離範圍
              </dt>
              <dd>
                提案的隔離指令與測試
                <small>使用 Linux 或 WSL2 的唯讀提案副本，隔離網路。實際狀態以工作收據為準。</small>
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
              </dd>
            </dl>
            <p className="neo-sandbox-note">手動終端機與完整存取權的本機指令在沙箱外執行。</p>
          </Group>
        )}
        {(workspaceAccess || local) && (
          <Group title="本機指令">
            {view?.managedCommandIssue === 'COMMAND_OUTPUT_LOCATION_INVALID' && (
              <p role="status" className="neo-sandbox-note">此資料夾包含 Neo 的私人資料。請開啟較小的專案資料夾以使用代理指令。</p>
            )}
            {!view?.managedCommandIssue && <p className="neo-sandbox-note">
              指令以你的系統帳戶執行，可讀寫工作區外的檔案及使用網路。
              {local && <small>切換核准模式即可撤回完整存取權，已啟動的指令可能繼續執行。</small>}
            </p>}
          </Group>
        )}
        {view && <RememberedApprovals key={view.sessionId} bridge={bridge} id={view.sessionId} />}
      </div>
    </dialog>,
    document.body,
  )
}
