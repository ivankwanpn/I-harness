import { adoptionText } from './team-results.mjs'
import React, { useState, useEffect, useRef } from 'react'
import { Undo2, Check } from 'lucide-react'
import { SettingsDialog } from '../build/retained.mjs'
import { ReviewDiff } from './ReviewDiff.jsx'
import { bridgeErrorCode } from './bridge-errors.mjs'

export function ProposalDecision({
  bridge,
  sessionId,
  revision,
  target,
  writable,
  close,
  refresh,
  suggestionId,
}) {
  const editing = !!suggestionId
  const request = (op, q) =>
    editing
      ? bridge.request('coding/' + op, { sessionId, id: suggestionId, ...q })
      : bridge.request('rewind/' + op, { sessionId, query: q })
  const [preview, setPreview] = useState(null)
  const [path, select] = useState('')
  const [detail, setDetail] = useState(null)
  const [receipt, setReceipt] = useState(null)
  const [error, issue] = useState('')
  const [busy, setBusy] = useState(false)
  const locked = useRef(false)
  useEffect(() => {
    let active = true
    request('preview', editing ? {} : { revision, ...(target && { target }) }).then(
      (p) => {
        if (active) {
          setPreview(p)
          select(p.files[0].path)
        }
      },
      (e) => {
        if (active) issue(bridgeErrorCode(e) === 'NO_CHANGE' ? '目前沒有可復原的提案編輯。' : e.message)
      },
    )
    return () => {
      active = false
    }
  }, [bridge, sessionId, revision, target, suggestionId])
  useEffect(() => {
    if (!preview || !path || receipt) return
    let active = true
    const { revision, target, digest } = preview
    setDetail(null)
    request('detail', { revision, target, digest, path }).then(
      (r) => {
        if (active) setDetail(r)
      },
      (e) => {
        if (active) issue(e.message)
      },
    )
    return () => {
      active = false
    }
  }, [bridge, sessionId, path, preview, receipt])
  async function confirm() {
    if (locked.current || !preview || error || !writable || detail?.path !== path) return
    locked.current = true
    setBusy(true)
    const { revision, target, digest } = preview
    try {
      const applied = await request('apply', { revision, target, digest })
      setReceipt(applied)
      refresh?.()
    } catch (e) {
      issue(e.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <SettingsDialog
      title={
        editing
          ? receipt
            ? '已採納建議'
            : '檢閱子工作建議'
          : target
            ? receipt
              ? '已復原本回合編輯'
              : '復原本回合編輯'
            : receipt
              ? '已復原上次編輯'
              : '復原上次提案編輯'
      }
      closeLabel="關閉變更預覽"
      className="neo-delivery-dialog"
      busy={busy}
      initialFocusSelector=".settings-dialog-close"
      onClose={close}
    >
      {receipt ? (
        <p role="status">
          已新增提交 <code>{receipt.revision.slice(0, 12)}</code>，保留原提交和工作區檔案。
        </p>
      ) : preview ? (
        <>
          <p>
            {editing ? (
              <>
                原提案 <code>{preview.revision.slice(0, 10)}</code> · 子工作{' '}
                <code>{preview.target.slice(0, 10)}</code>。採納後將新增一筆提案提交。
              </>
            ) : (
              <>
                從 <code>{revision.slice(0, 10)}</code> 還原到 <code>{preview.target.slice(0, 10)}</code>{' '}
                的內容。下列 {preview.files.length} 個檔案會一起寫成一筆新的提案提交。
              </>
            )}
            工作區、暫存區和會話紀錄都會保留。
          </p>
          {preview.applied ? (
            <p role="status">{adoptionText(preview)}</p>
          ) : preview.stale ? (
            <p role="status">父提案已變更。這份建議只供檢閱。</p>
          ) : preview.teamReviewRequired ? (
            <p role="status">團隊尚未通過審查。這份建議只供檢閱。</p>
          ) : (
            !writable && <p role="status">請先啟用提案編輯。</p>
          )}
          <div className="neo-delivery-layout">
            <section className="neo-delivery-paths" aria-label="涉及的檔案">
              {preview.files.map((f) => (
                <button
                  className="neo-file-row"
                  type="button"
                  key={f.path}
                  aria-pressed={path === f.path}
                  onClick={() => select(f.path)}
                  disabled={busy}
                >
                  <span>
                    {{ A: '新增', M: '修改', D: '刪除' }[f.status] ?? f.status} · {f.path}
                  </span>
                </button>
              ))}
            </section>
            <section className="neo-delivery-diff" aria-label="檔案差異">
              <header>
                <strong>{path}</strong>
              </header>
              {detail?.path === path ? (
                <ReviewDiff text={detail.diff} />
              ) : (
                !error && <p role="status">讀取差異中…</p>
              )}
            </section>
          </div>
        </>
      ) : (
        !error && <p role="status">正在比對提案…</p>
      )}
      {error && <p role="alert">{error}</p>}
      <footer className="neo-delivery-actions">
        <button type="button" className="neo-action" disabled={busy} onClick={close}>
          {receipt || error ? '關閉' : '取消'}
        </button>
        {!receipt && !error && !preview?.stale && !preview?.applied && !preview?.teamReviewRequired && (
          <button
            className="neo-action"
            disabled={busy || !writable || !preview || detail?.path !== path}
            type="button"
            onClick={confirm}
          >
            {editing ? <Check size={14} /> : <Undo2 size={14} />}
            {busy ? '正在提交…' : editing ? '採納到父提案' : '確認復原提案'}
          </button>
        )}
      </footer>
    </SettingsDialog>
  )
}
