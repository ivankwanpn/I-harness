import React, { useEffect, useRef, useState } from 'react'
import { CircleCheck, Undo2 } from 'lucide-react'
import { SettingsDialog } from '../build/retained.mjs'
import { ReviewDiff } from './ReviewDiff.jsx'

function message(error) {
  return error.message.replace(/^(?:RESTORE_\w+|ALREADY_RESTORED|INVALID_RESTORE|NO_CHANGE|FILE_BUSY|SESSION_BUSY|VIEW_REPLACED) · /, '')
}

// The dialog submits only the verified locator and its digest. The host reads
// the original spans from the journal again before writing a single file.
export function WorkspaceRestore({ bridge, request, enabled, close, onRestored }) {
  const [preview, show] = useState(null)
  const [error, issue] = useState('')
  const [busy, pending] = useState(false)
  const [done, finish] = useState(false)
  const lock = useRef(false)
  useEffect(() => {
    let active = true
    bridge.request('turn/restore-preview', request).then((data) => {
      if (!active) return
      if (data?.path !== request.path || !['restore', 'remove'].includes(data.action) ||
          !/^[a-f0-9]{64}$/.test(data.digest) || typeof data.diff !== 'string' ||
          (!data.diff && (data.action !== 'remove' || data.currentBytes !== 0))) {
        issue('無法核對復原預覽，請重新檢閱。')
        return
      }
      show(data)
    }, (e) => { if (active) issue(message(e)) })
    return () => { active = false }
  }, [bridge, request])

  const removing = preview?.action === 'remove'
  const allowed = enabled && !busy && !error && !done && preview && !preview.truncated
  async function confirm() {
    if (!allowed || lock.current) return
    lock.current = true
    pending(true)
    try {
      const receipt = await bridge.request('turn/restore-file', { ...request, digest: preview.digest })
      if (!receipt?.restored || receipt.digest !== preview.digest || receipt.path !== request.path ||
          receipt.action !== preview.action)
        throw Error('無法確認復原結果。請先核對工作目錄，避免重複操作。')
      finish(true)
      onRestored()
    } catch (e) {
      issue(message(e))
    } finally {
      pending(false)
    }
  }
  return (
    <SettingsDialog
      title={done ? '已復原此檔案的編輯' : removing ? '移除此回合新增的檔案' : '復原這個檔案'}
      closeLabel="關閉復原預覽"
      className={'neo-delivery-dialog neo-restore-dialog' + (done || error ? ' neo-restore-result' : '')}
      initialFocusSelector=".settings-dialog-close"
      busy={busy}
      onClose={close}
    >
      <div className="neo-restore-target">
        {done ? <CircleCheck size={17} /> : <Undo2 size={16} />}
        <bdi dir="ltr">{request.path}</bdi>
      </div>
      {error ? <p role="alert">{error}</p> : done ? (
        <p role="status">{removing ? '已移除此回合建立的檔案，其他檔案與資料夾保持原狀。' : '已復原預覽中的編輯，其他檔案保持原狀。'}</p>
      ) : !preview ? <p role="status">正在核對磁碟上的版本…</p> : (
        <>
          <p>{removing ? '確認後會從工作目錄移除這個新檔。對話紀錄和其他檔案會保留。'
            : '只會復原下方列出的檔案編輯。命令和外部程式造成的變更不在復原範圍內。'}</p>
          <div className="neo-restore-preview">
            {preview.diff ? <ReviewDiff text={preview.diff} /> : <p>這是空檔案。</p>}
          </div>
          {preview.truncated && <p role="alert">差異過長，無法完整核對，未開放復原。</p>}
          {!enabled && <p role="status">請等對話中的工作結束後再復原。</p>}
        </>
      )}
      <footer className="neo-delivery-actions">
        <button type="button" className="neo-action" disabled={busy} onClick={close}>{done || error ? '關閉' : '取消'}</button>
        {!done && !error && preview && !preview.truncated && (
          <button type="button" className="neo-action neo-confirm-restore" data-removing={removing} disabled={!allowed} onClick={confirm}>
            {busy ? '正在復原…' : removing ? '確認移除新檔' : '確認復原此檔案'}
          </button>
        )}
      </footer>
    </SettingsDialog>
  )
}
