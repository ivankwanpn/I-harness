import React, { useEffect, useRef, useState } from 'react'
import { Check, Copy, FolderOpen, GitBranch, GitFork } from 'lucide-react'
import { SettingsDialog } from '../build/retained.mjs'
import { uiText } from './ui-language.mjs'

function unavailable(reason) {
  switch (reason) {
    case 'folder': return null
    case 'unborn': return uiText('完成第一次 Git 提交後，就可以建立工作樹。')
    case 'subdirectory': return uiText('如需建立工作樹，請先開啟 Git 專案的根目錄。')
    case 'unsupported': return uiText('這個專案使用自訂檢出設定，請用 Git 建立工作樹後再開啟該資料夾。')
    case 'large': return uiText('變更清單過大，無法確認工作樹的起始狀態。')
    case 'location': return uiText('找不到合適的工作樹位置，請檢查目錄與路徑長度。')
    default: return uiText('無法讀取 Git 狀態。仍可在目前資料夾工作。')
  }
}

function LocalChanges({ changes }) {
  if (!changes.paths) return <p>目前沒有未提交的變更。</p>
  return (
    <div className="neo-location-changes">
      <p>未提交的變更會留在原目錄，不會帶入新工作樹。</p>
      <div>
        {[
          ['staged', uiText('已暫存')], ['unstaged', uiText('未暫存')],
          ['untracked', uiText('未追蹤')], ['conflicts', uiText('未合併')],
        ].map(([key, label]) => changes[key] > 0 && (
          <span key={key}>{label} <b>{changes[key]}</b></span>
        ))}
      </div>
    </div>
  )
}

function valid(data, directory) {
  return data?.available === true && data.source === directory && data.target && data.target !== directory &&
    /^[a-f0-9]{64}$/.test(data.digest) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.head) &&
    ['paths', 'staged', 'unstaged', 'untracked', 'conflicts'].every((k) =>
      Number.isSafeInteger(data.changes?.[k]) && data.changes[k] >= 0)
}

// Opening a folder is independent of Git. Only the explicit location dialog
// requests a plan. No model, terminal, branch or new session is started here.
export function WorkspaceLocation({ bridge, workspace, view, close, selection, disabled = false }) {
  const [plan, showPlan] = useState(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [issue, setIssue] = useState('')
  const [generation, refresh] = useState(0)
  const [failed, setFailed] = useState(false)
  const lock = useRef(false)
  const { sessionId } = view
  const blocked = Boolean(disabled || view.live || view.unconfirmed || view.pending?.length)
  useEffect(() => {
    let active = true
    showPlan(null)
    setFailed(false)
    setIssue('')
    bridge.request('worktree/preview', { sessionId }).then((data) => {
      if (!active) return
      showPlan(valid(data, workspace) ? data : { available: false, reason: data?.reason })
    }, (e) => {
      if (active) {
        setIssue(e.message)
        showPlan({ available: false, reason: 'error' })
      }
    })
    return () => { active = false }
  }, [bridge, workspace, sessionId, generation])

  async function folder(action) {
    try {
      await bridge.request('workspace/' + action)
      setCopied(action === 'copy')
    } catch (e) {
      setIssue(e.message)
    }
  }
  async function create() {
    if (!plan?.available || lock.current || blocked || failed) return
    lock.current = true
    setBusy(true)
    setIssue('')
    try {
      const result = await bridge.request('navigation/worktree', {
        sessionId, digest: plan.digest, ...(selection && { selection }),
      })
      if (!result?.opened)
        throw Error(result?.created
          ? uiText('工作樹已建立。請從「開啟工作區」選取下方位置。')
          : uiText('無法切換工作位置，請重新核對。'))
      close()
    } catch (e) {
      setIssue(e.message)
      setFailed(true)
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  const note = !plan || plan.available || issue ? null : unavailable(plan.reason)
  return (
    <SettingsDialog
      title="工作位置"
      closeLabel="關閉工作位置"
      className="neo-location-dialog"
      onClose={close}
      busy={busy}
      initialFocusSelector=".settings-dialog-close"
    >
      <div className="neo-location-current">
        <bdi dir="ltr">{workspace}</bdi>
        <button type="button" className="neo-icon" title="複製工作區路徑"
          aria-label="複製工作區路徑" disabled={busy} onClick={() => folder('copy')}>
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </button>
        <button type="button" className="neo-icon" title="在檔案總管中開啟工作區"
          aria-label="在檔案總管中開啟工作區" disabled={busy} onClick={() => folder('reveal')}>
          <FolderOpen size={16} />
        </button>
      </div>
      {copied && <p role="status">已複製路徑</p>}
      <p>此對話直接讀寫上方目錄中的檔案。</p>
      {issue && <p role="alert">{issue}</p>}
      {!plan && <p role="status">正在核對工作位置…</p>}
      {note && <p role="note">{note}</p>}
      {plan?.available && (
        <section>
          <h3><GitFork size={16} aria-hidden="true" /> 建立 Git 工作樹</h3>
          <p>從目前提交建立獨立目錄，並在那裡開啟新對話。原對話和分支會保留。</p>
          <div className="neo-location-rev">
            <GitBranch size={14} aria-hidden="true" />
            <bdi>{plan.branch ?? uiText('分離的 HEAD')}</bdi>
            <code title={plan.head}>{plan.head.slice(0, 10)}</code>
          </div>
          <LocalChanges changes={plan.changes} />
          <div className="neo-location-target">
            <span>新工作樹位置</span>
            <bdi dir="ltr">{plan.target}</bdi>
          </div>
          <p>新工作樹會保留在磁碟上。如需保留提交，請在新目錄中建立分支。</p>
          {blocked && <p role="status">請等對話中的工作結束後再建立工作樹。</p>}
        </section>
      )}
      <footer>
        <button type="button" className="neo-action" disabled={busy} onClick={close}>關閉</button>
        {failed ? (
          <button type="button" className="neo-action" onClick={() => refresh((n) => n + 1)}>重新核對</button>
        ) : plan?.available && (
          <button type="button" className="neo-location-submit" disabled={busy || blocked} onClick={create}>
            {busy ? '正在建立工作樹…' : '建立並開啟工作樹'}
          </button>
        )}
      </footer>
    </SettingsDialog>
  )
}
