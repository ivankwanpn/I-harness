import React, { useEffect, useRef, useState } from 'react'
import { Check, FileDiff, RefreshCw } from 'lucide-react'
import { SettingsDialog } from '../build/retained.mjs'
import { ReviewDiff } from './ReviewDiff.jsx'

const stateLabel = { ready: '可套用', matching: '已相符', conflict: '衝突' }
const actionLabel = { create: '新增', modify: '修改', delete: '刪除' }
const outcomeLabel = {
  applied: '已套用並核對',
  'not-applied': '未套用',
  partial: '部分檔案已相符',
  unconfirmed: '結果待核對',
}
const diskLabel = {
  'matches-result': '與預期結果相符',
  original: '仍是原有內容',
  different: '有其他變更',
  unavailable: '無法讀取',
}
const short = (s) => s?.slice(0, 12) ?? '—'

function DeliveryReceipt({ bridge, sessionId, initial }) {
  const [record, setRecord] = useState(initial),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [exported, setExported] = useState('')
  const observations = record.current ?? record.observations ?? []
  useEffect(() => {
    if (initial.phase !== 'issued' || initial.current) return
    let active = true
    setBusy(true)
    void bridge
      .request('delivery/receipt', { sessionId, id: initial.id, observe: true })
      .then(
        (value) => {
          if (active && value) setRecord(value)
        },
        (e) => {
          if (active) setError(e.message)
        },
      )
      .finally(() => {
        if (active) setBusy(false)
      })
    return () => {
      active = false
    }
  }, [bridge, sessionId, initial])
  const check = async () => {
    setBusy(true)
    setError('')
    try {
      const next = await bridge.request('delivery/receipt', { sessionId, id: record.id, observe: true })
      if (next) setRecord(next)
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }
  const save = async (file) => {
    setBusy(true)
    setError('')
    try {
      const result = await bridge.request('delivery/save-original', { sessionId, id: record.id, path: file })
      if (result.saved) {
        setExported(result.path)
        if (result.cleanup) setError(result.cleanup)
      }
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="neo-delivery-receipt">
      <div className="neo-delivery-summary">
        <strong>{outcomeLabel[record.status] ?? record.status}</strong>
        <button className="neo-action" disabled={busy} onClick={check}>
          <RefreshCw size={14} />
          核對目前工作檔
        </button>
      </div>
      {record.phase === 'issued' && <p role="status">寫入意圖已記錄，完成收據未記錄。</p>}
      {record.conflict && (
        <section className="neo-delivery-diff" aria-label="工作檔衝突差異">
          <strong>{record.conflict.path} · 套用時的首處差異</strong>
          <pre>{record.conflict.diff}</pre>
        </section>
      )}
      {record.recoveryPath && <p role="alert">請核對保留的復原檔案 {record.recoveryPath}</p>}
      <dl>
        <dt>工作區</dt>
        <dd>{record.workspace}</dd>
        <dt>收據中的目標</dt>
        <dd>
          {record.branch ?? 'detached HEAD'} · {short(record.head)}
        </dd>
        <dt>提案版本</dt>
        <dd>{record.revision}</dd>
        <dt>套用識別碼</dt>
        <dd>{record.id}</dd>
        <dt>最後提交時間</dt>
        <dd>{record.receipt?.at ?? '未記錄'}</dd>
        <dt>收據</dt>
        <dd>{record.receipt?.sha256}</dd>
      </dl>
      <strong>{record.current ? '目前工作檔' : '套用當時的核對'}</strong>
      <ul>
        {record.files.map((f) => {
          const observed = observations.find((o) => o.path === f.path)
          return (
            <li key={f.path}>
              <details open={record.phase === 'issued' || undefined}>
                <summary>
                  {f.path} · {diskLabel[observed?.state] ?? '尚未記錄'}
                </summary>
                <dl>
                  <dt>原檔 SHA-256</dt>
                  <dd>{f.before?.sha256 ?? '原本不存在'}</dd>
                  <dt>預期結果</dt>
                  <dd>{f.after?.sha256 ?? '檔案移除'}</dd>
                  <dt>實測 SHA-256</dt>
                  <dd>
                    {observed?.current === null ? '檔案不存在' : (observed?.current?.sha256 ?? '未記錄')}
                  </dd>
                  <dt>核對時間</dt>
                  <dd>{observed?.observedAt ?? '未記錄'}</dd>
                </dl>
              </details>
              {f.before && f.state === 'ready' && (
                <button className="neo-action" disabled={busy} onClick={() => save(f.path)}>
                  另存原檔
                </button>
              )}
            </li>
          )
        })}
      </ul>
      {(record.code || record.observationCode || record.cleanupCode) && (
        <p role="status">{record.observationCode ?? record.cleanupCode ?? record.code}</p>
      )}
      {exported && <p role="status">原檔已另存至 {exported}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
export function ProposalDelivery({
  bridge,
  sessionId,
  review,
  first,
  initialReceipt,
  close,
  onSettled,
  refreshSource,
}) {
  const [dialog] = useState(() => crypto.randomUUID())
  const [chosen, setChosen] = useState(() => (first ? [first] : [])),
    [focus, setFocus] = useState(first),
    [epoch, reload] = useState(0)
  const [response, setResponse] = useState(null),
    [detail, setDetail] = useState(null),
    [receipt, setReceipt] = useState(initialReceipt)
  const [failure, setFailure] = useState(''),
    [applying, setApplying] = useState(false)
  const busy = useRef(false),
    alive = useRef(true)
  const paths = chosen.slice().sort(),
    key = JSON.stringify([review?.version, paths, epoch])
  const preview = response?.key === key ? response.value : null
  const file = paths.includes(focus) ? focus : paths[0]
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      void bridge.request('delivery/close', { sessionId, dialog }).catch(() => {})
    }
  }, [bridge, dialog, sessionId])
  useEffect(() => {
    let active = true
    setResponse(null)
    setFailure('')
    if (receipt) {
      void bridge.request('delivery/close', { sessionId, dialog }).catch(() => {})
      return
    }
    if (!paths.length) {
      void bridge.request('delivery/close', { sessionId, dialog }).catch(() => {})
      return
    }
    const selection = paths.length === review.files.length && !review.skippedNames ? { all: true } : { paths }
    void bridge
      .request('delivery/preview', { sessionId, dialog, version: review.version, ...selection })
      .then(
        (value) => {
          if (active) setResponse({ key, value })
        },
        (e) => {
          if (active) setFailure(e.message)
        },
      )
    return () => {
      active = false
    }
  }, [bridge, sessionId, dialog, key, receipt])
  useEffect(() => {
    let active = true
    setDetail(null)
    if (!preview || !file || receipt || preview.files.find((f) => f.path === file)?.state !== 'ready') return
    void bridge
      .request('delivery/detail', {
        sessionId,
        dialog,
        token: preview.token,
        confirm: preview.id,
        path: file,
      })
      .then(
        (diff) => {
          if (active) setDetail({ id: preview.id, file, diff })
        },
        (e) => {
          if (active) setDetail({ id: preview.id, file, error: e.message })
        },
      )
    return () => {
      active = false
    }
  }, [bridge, dialog, sessionId, preview, file, receipt])
  async function apply() {
    if (busy.current || !preview?.canApply) return
    busy.current = true
    setApplying(true)
    setFailure('')
    try {
      const result = await bridge.request('delivery/confirm', {
        sessionId,
        dialog,
        token: preview.token,
        confirm: preview.id,
      })
      if (alive.current) {
        setReceipt(result)
        onSettled(result)
      }
    } catch (e) {
      if (alive.current) {
        setFailure(e.message)
        setResponse(null)
        try {
          const saved = await bridge.request('delivery/receipt', { sessionId, id: preview.id, observe: true })
          if (alive.current && saved) {
            setReceipt(saved)
            onSettled(saved)
          }
        } catch (checkError) {
          if (alive.current) setFailure(e.message + ' · ' + checkError.message)
        }
      }
    } finally {
      busy.current = false
      if (alive.current) setApplying(false)
    }
  }
  const selected = preview?.files.find((f) => f.path === file),
    shown = detail?.id === preview?.id && detail?.file === file ? detail : null
  return (
    <SettingsDialog
      title={receipt ? '工作區套用收據' : '套用提案到工作區'}
      closeLabel="關閉套用提案"
      className="neo-delivery-dialog"
      busy={applying}
      initialFocusSelector=".settings-dialog-close"
      onClose={close}
    >
      {receipt ? (
        <DeliveryReceipt bridge={bridge} sessionId={sessionId} initial={receipt} />
      ) : (
        <>
          <div className="neo-delivery-layout">
            <section aria-label="選取要交付的檔案">
              <div className="neo-delivery-summary">
                <strong>選取檔案</strong>
                <button
                  className="neo-action"
                  disabled={applying}
                  onClick={() =>
                    setChosen(chosen.length === review.files.length ? [] : review.files.map((f) => f.path))
                  }
                >
                  {chosen.length === review.files.length ? '取消全選' : '全選'}
                </button>
              </div>
              <div className="neo-delivery-paths">
                {review.files.map((row) => {
                  const state = preview?.files.find((f) => f.path === row.path)
                  return (
                    <div key={row.path} className={row.path === file ? 'current' : ''}>
                      <input
                        type="checkbox"
                        aria-label={'選取 ' + row.path}
                        checked={chosen.includes(row.path)}
                        disabled={applying}
                        onChange={(e) => {
                          const checked = e.target.checked
                          setChosen((old) =>
                            checked ? [...old, row.path] : old.filter((f) => f !== row.path),
                          )
                          if (checked) setFocus(row.path)
                        }}
                      />
                      <button
                        className="neo-delivery-path"
                        title={row.path}
                        disabled={applying}
                        onClick={() => {
                          if (!chosen.includes(row.path)) setChosen((old) => [...old, row.path])
                          setFocus(row.path)
                        }}
                      >
                        <span>{row.path}</span>
                        {state && <small>{stateLabel[state.state]}</small>}
                      </button>
                    </div>
                  )
                })}
              </div>
            </section>
            <section className="neo-delivery-diff" aria-label="工作檔套用預覽">
              <header>
                <FileDiff size={15} />
                <strong>{file ?? '選擇要套用的檔案'}</strong>
              </header>
              {selected && (
                <p>
                  {actionLabel[selected.action]} ·{' '}
                  {selected.merged ? '已合併本機差異' : stateLabel[selected.state]}
                </p>
              )}
              {selected?.message && <p role="status">{selected.message}</p>}
              {shown?.diff && <ReviewDiff text={shown.diff} />}
              {shown?.error && <p role="alert">{shown.error}</p>}
              {paths.length > 0 && !failure && (!preview || (selected?.state === 'ready' && !shown)) && (
                <p role="status">正在核對工作檔…</p>
              )}
            </section>
          </div>
          {preview && (
            <div className="neo-delivery-target">
              <small>寫入工作區</small>
              <span>{preview.workspace}</span>
              <small>目前分支</small>
              <span>
                {preview.branch ?? 'detached HEAD'} · {short(preview.head)}
              </span>
              <small>提案版本</small>
              <span>{short(preview.revision)}</span>
            </div>
          )}
          {failure && (
            <p role="alert">
              <span style={{ whiteSpace: 'pre-wrap' }}>{failure}</span>{' '}
              <button className="neo-action" onClick={refreshSource}>
                重新檢閱提案
              </button>
            </p>
          )}
          <footer>
            <span>套用到工作檔，保留原有暫存內容。</span>
            <button
              className="neo-action"
              disabled={applying || !paths.length}
              onClick={() => reload((n) => n + 1)}
            >
              重新預覽
            </button>
            <button
              className="neo-delivery-primary"
              disabled={
                applying ||
                !preview?.canApply ||
                Boolean(shown?.error) ||
                (selected?.state === 'ready' && !shown)
              }
              onClick={apply}
            >
              <Check size={15} />
              {applying
                ? '正在套用…'
                : '確認套用 ' + (preview?.files.filter((f) => f.state === 'ready').length ?? 0) + ' 個檔案'}
            </button>
          </footer>
        </>
      )}
    </SettingsDialog>
  )
}
