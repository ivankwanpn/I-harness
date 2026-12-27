import { uiText } from './ui-language.mjs'
import React, { useEffect, useRef, useState } from 'react'
import { SettingsDialog } from '../build/retained.mjs'

export function BranchDialog({ bridge, sessionId, close, create, showRelations, sharesDirectory, prompt }) {
  const [rows, setRows] = useState([]),
    [next, setNext] = useState(null),
    [selected, setSelected] = useState(prompt?.id ?? ''),
    [mode, setMode] = useState(prompt ? 'before' : 'latest')
  const [loading, setLoading] = useState(!prompt),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const alive = useRef(true),
    lock = useRef(false)
  async function load(before) {
    setLoading(true)
    try {
      const data = await bridge.request('fork/choices', { sessionId, before })
      if (alive.current) {
        setRows((old) => (before == null ? data.rows : [...old, ...data.rows]))
        setNext(data.next)
        if (before == null) setSelected(data.rows[0]?.inputId ?? '')
      }
    } catch (e) {
      if (alive.current) setError(e.message)
    } finally {
      if (alive.current) setLoading(false)
    }
  }
  useEffect(() => {
    alive.current = true
    if (!prompt) void load()
    return () => {
      alive.current = false
    }
  }, [sessionId, prompt])
  async function make() {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      await create(mode === 'latest' ? {} : mode === 'before' ? { before: selected } : { through: selected })
    } catch (e) {
      if (alive.current) setError(e.message)
    } finally {
      lock.current = false
      if (alive.current) setBusy(false)
    }
  }
  const chosen = prompt ?? rows.find((r) => r.inputId === selected)
  return (
    <SettingsDialog
      title="建立會話分支"
      closeLabel="關閉"
      className="neo-picker neo-branch-dialog"
      onClose={close}
      initialFocusSelector={prompt ? '.neo-branch-submit' : 'select'}
    >
      {sharesDirectory && <p>新對話會在同一個目錄工作，共用磁碟上的檔案。這個操作不會建立 Git 分支。</p>}
      <button type="button" className="neo-action" onClick={showRelations}>
        查看相關會話
      </button>
      {prompt ? <blockquote className="neo-branch-prompt">{prompt.text}</blockquote> : <label>
        繼承範圍
        <select value={mode} disabled={busy} onChange={(e) => setMode(e.target.value)}>
          <option value="latest">到最近完成的回答</option>
          <option value="before">在選定的提問之前</option>
          <option value="through">到選定回合的回答</option>
        </select>
      </label>}
      {!prompt && mode !== 'latest' && (
        <>
          <label>
            來源提問
            <select value={selected} disabled={busy || loading} onChange={(e) => setSelected(e.target.value)}>
              {rows.map((r) => (
                <option key={r.inputId} value={r.inputId}>
                  {r.automaticGoal ? uiText('繼續執行目標') : r.text}
                </option>
              ))}
            </select>
          </label>
          {next != null && (
            <button type="button" disabled={loading || busy} onClick={() => load(next)}>
              載入較早的提問
            </button>
          )}
        </>
      )}
      <p>
        {mode === 'before'
          ? chosen?.automaticGoal ? '分支會從這輪目標之前開始，輸入框保持空白。' : '原提問會放進新會話的輸入框，可以修改後送出。'
          : '新會話會保留到選定回答為止的對話，並以空白輸入框開啟。'}
      </p>
      {error && <p role="alert">{error}</p>}
      <button
        className="neo-branch-submit"
        type="button"
        onClick={make}
        disabled={
          busy || loading || (mode === 'before' && !chosen) || (mode === 'through' && !chosen?.completed)
        }
      >
        {busy ? '建立中…' : '建立分支'}
      </button>
    </SettingsDialog>
  )
}
export function InheritedConversation({ bridge, id, count }) {
  const [open, setOpen] = useState(false),
    [data, setData] = useState(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open || data) return
    let current = true
    bridge.request('fork/history', { sessionId: id }).then(
      (value) => {
        if (current) setData(value)
      },
      (e) => {
        if (current) setError(e.message)
      },
    )
    return () => {
      current = false
    }
  }, [open, id, data])
  async function older() {
    setBusy(true)
    try {
      const earlier = await bridge.request('fork/history', { sessionId: id, before: data.next })
      setData({ ...earlier, rows: [...earlier.rows, ...data.rows] })
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <details className="neo-branch-history" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{uiText('繼承的對話 · {count} 輪', { count })}</summary>
      {error && <p role="alert">{error}</p>}
      {data?.next != null && (
        <button type="button" onClick={older} disabled={busy}>
          載入較早的回合
        </button>
      )}
      {data?.rows.map((row) => (
        <div key={JSON.stringify([row.sourceSessionId, row.end])}>
          {row.messages.map((m, i) => (
            <p key={i}>
              <strong>{m.role === 'goal' ? uiText('繼續執行目標') : m.role === 'user' ? '你' : '助理'}</strong>
              {m.content}
            </p>
          ))}
        </div>
      ))}
    </details>
  )
}
