import React, { useEffect, useRef, useState } from 'react'
import { ChevronRight, Search } from 'lucide-react'
import { SearchInput } from '../build/retained.mjs'

const roles = {
  session: '會話',
  user: '使用者',
  assistant: '助理',
  steer: '引導',
  aside: '旁問',
  'aside-answer': '旁問回覆',
}
export function ConversationSearch({ bridge, info, navigation, close }) {
  const [dialog] = useState(() => crypto.randomUUID())
  const [query, setQuery] = useState(''),
    [scope, setScope] = useState(info.sessionScope ? 'workspace' : 'all')
  const [page, setPage] = useState(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const [examined, setExamined] = useState(0)
  const active = useRef(),
    list = useRef(),
    picking = useRef(false)
  const folders = navigation.state?.folders ?? []
  const currentProject = folders.find((f) => f.id === info.sessionScope)?.project
  const effectiveScope = scope === 'project' && !currentProject ? 'workspace' : scope
  const members =
    effectiveScope === 'workspace'
      ? info.sessionScope
      : JSON.stringify(
          folders
            .filter((f) => effectiveScope === 'all' || f.project === currentProject)
            .map((f) => f.id)
            .sort(),
        )
  useEffect(
    () => () => {
      void bridge.request('search/close', { dialog }).catch(() => {})
    },
    [bridge, dialog],
  )
  useEffect(
    () =>
      bridge.onEvent((e) => {
        if (e.type === 'search/progress' && e.dialog === dialog && e.id === active.current)
          setExamined(e.reads + e.reused)
      }),
    [bridge, dialog],
  )
  useEffect(() => {
    const id = crypto.randomUUID(),
      text = query.trim()
    active.current = id
    picking.current = false
    setPage(null)
    setError('')
    setExamined(0)
    setBusy(Boolean(text))
    if (!text) return
    let issued = false
    const timer = setTimeout(async () => {
      issued = true
      try {
        const result = await bridge.request('search/start', {
          dialog,
          id,
          scope: effectiveScope,
          query: text,
        })
        if (active.current === id) setPage(result)
      } catch (e) {
        if (active.current === id) setError(e.message)
      } finally {
        if (active.current === id) setBusy(false)
      }
    }, 160)
    return () => {
      active.current = undefined
      clearTimeout(timer)
      if (issued) void bridge.request('search/cancel', { dialog, id }).catch(() => {})
    }
  }, [bridge, dialog, effectiveScope, members, query])
  const more = async () => {
    const id = active.current
    if (!page?.next || busy || picking.current) return
    setBusy(true)
    try {
      const next = await bridge.request('search/more', { dialog, id, cursor: page.next })
      if (active.current === id)
        setPage((prior) =>
          prior?.next === page.next ? { ...next, hits: [...prior.hits, ...next.hits] } : prior,
        )
    } catch (e) {
      if (active.current === id) setError(e.message)
    } finally {
      if (active.current === id) setBusy(false)
    }
  }
  const choose = async (hit) => {
    const id = active.current
    if (!id || busy || picking.current) return
    picking.current = true
    setBusy(true)
    setError('')
    try {
      await bridge.request('search/open', {
        dialog,
        id,
        folderId: hit.folderId,
        sessionId: hit.sessionId,
        anchor: hit.anchor,
      })
      if (active.current === id) close()
    } catch (e) {
      if (active.current === id) {
        setError(e.message)
        setBusy(false)
        picking.current = false
      }
    }
  }
  const keys = (e) => {
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return
    const buttons = [...(list.current?.querySelectorAll('button[data-hit]') ?? [])]
    const at = buttons.indexOf(document.activeElement)
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!buttons.length || e.target.tagName === 'SELECT') return
      e.preventDefault()
      buttons[
        at < 0
          ? e.key === 'ArrowDown'
            ? 0
            : buttons.length - 1
          : (at + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
      ].focus()
    } else if (e.key === 'Enter' && e.target.type === 'search' && page?.hits.length && !busy) {
      e.preventDefault()
      choose(page.hits[0])
    }
  }
  return (
    <div className="neo-transcript-search" onKeyDown={keys}>
      <div className="neo-search-controls">
        <SearchInput
          autoFocus
          aria-label="搜尋對話原文或會話 ID"
          placeholder="搜尋對話原文或會話 ID"
          clearLabel="清除關鍵字"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onClear={() => setQuery('')}
          maxLength={512}
        />
        <select aria-label="搜尋範圍" value={effectiveScope} onChange={(e) => setScope(e.target.value)}>
          {info.sessionScope && (
            <option value="workspace">
              {folders.find((f) => f.id === info.sessionScope)?.name ||
                info.workspace?.split(/[\\/]/).filter(Boolean).at(-1) ||
                info.workspace}
            </option>
          )}
          {currentProject && (
            <option value="project">
              {navigation.state?.projects?.find((p) => p.id === currentProject)?.name || '所屬專案'}
            </option>
          )}
          <option value="all">所有已加入的工作區</option>
        </select>
      </div>
      {error && (
        <p className="neo-search-message" role="alert">
          {error}
        </p>
      )}
      <div className="neo-search-results" ref={list} aria-label="搜尋結果" aria-busy={busy}>
        {page?.hits.map((hit) => {
          return (
            <button
              type="button"
              data-hit
              className="neo-search-hit"
              key={JSON.stringify([hit.folderId, hit.sessionId, hit.anchor])}
              aria-disabled={busy}
              onClick={() => choose(hit)}
            >
              <span className="neo-hit-location">
                <strong>{hit.title}</strong>
                <span>{roles[hit.role]}</span>
              </span>
              <span className="neo-hit-text">
                {hit.before}
                <mark>{hit.match}</mark>
                {hit.after}
              </span>
              <small className="neo-hit-origin">
                <span title={hit.workspace + ' · ' + hit.sessionId}>
                  {hit.workspace}
                  {hit.title !== hit.sessionId && ' · ' + hit.sessionId}
                </span>
                <code title={'實體目錄 ' + hit.directoryId}>目錄 {hit.directoryId.slice(0, 8)}</code>
              </small>
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          )
        })}
      </div>
      <div className="neo-search-footer">
        <span role="status">
          {busy
            ? examined
              ? '搜尋中 · 已檢查 ' + examined + ' 份紀錄'
              : '搜尋中…'
            : page?.hits.length
              ? '已顯示 ' + page.hits.length + ' 筆'
              : page && !error
                ? '找不到符合的對話。'
                : ''}
        </span>
        {page?.next && (
          <button type="button" disabled={busy} onClick={more}>
            載入更多
          </button>
        )}
      </div>
      {page?.issues.length > 0 && (
        <details className="neo-search-message">
          <summary>部分紀錄無法讀取</summary>
          {page.issues.map((s) => (
            <p key={JSON.stringify([s.folderId, s.code])}>
              {s.workspace} · {s.code}（{s.count}）
            </p>
          ))}
        </details>
      )}
    </div>
  )
}
