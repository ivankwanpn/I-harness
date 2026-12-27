import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight, Search } from 'lucide-react'
import { SearchInput } from '../build/retained.mjs'
import { ui, uiText } from './ui-language.mjs'
import { positionOf, positionKey as keyOf, sessionMatchLimit } from './conversation-positions.mjs'
import './conversation-find.css'

const roles = {
  session: '會話',
  user: '使用者',
  assistant: '助理',
  steer: '引導',
  aside: '旁問',
  'aside-answer': '旁問回覆',
}
export function ConversationSearch(props) {
  const { info, sessionId, birth } = props
  return <SearchResults key={JSON.stringify([info.sessionScope, sessionId, birth])} {...props} />
}

function SearchResults({ bridge, info, navigation, close, sessionId, birth, memory }) {
  const saved = memory?.current
  const local = Boolean(info.sessionScope && sessionId)
  const folders = navigation.state?.folders ?? []
  const currentProject = folders.find((f) => f.id === info.sessionScope)?.project
  const [resume] = useState(() => {
    if (!saved || saved.sessionScope !== info.sessionScope) return
    if (saved.directoryId && saved.directoryId !== info.directoryId) return
    if ((saved.scope === 'session' || saved.positions?.length || saved.sessionId) &&
        (!local || saved.sessionId !== sessionId || saved.birth !== birth)) return
    if (saved.project && saved.project !== currentProject) return
    return saved
  })
  const selected = resume?.positions?.[resume.index]
  const restore = useRef(selected)
  const [dialog] = useState(() => crypto.randomUUID())
  const fallback = local && saved?.scope === 'session' ? 'session' : info.sessionScope ? 'workspace' : 'all'
  const [query, setQuery] = useState(resume?.query ?? ''),
    [scope, setScope] = useState(resume?.scope ?? fallback)
  const [composing, setComposing] = useState(false)
  const [revision, refresh] = useState(0)
  const [chosen, setChosen] = useState(selected && keyOf(selected))
  const [page, setPage] = useState(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const [examined, setExamined] = useState(0)
  const active = useRef(),
    list = useRef(),
    picking = useRef(false)
  const effectiveScope = scope === 'project' && !currentProject ? 'workspace' : scope
  const current = effectiveScope === 'session'
  const members =
    current || effectiveScope === 'workspace'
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
        if (!current || picking.current || e.sessionId !== sessionId || e.type !== 'committed') return
        const fact = e.record?.fact
        if (!fact) return
        if (['turn/end', 'input/admitted', 'steer/admitted', 'aside/admitted', 'aside/end'].includes(fact.type) ||
          (fact.type === 'tool/request' && fact.text) || (fact.type === 'steer/applied' && fact.priorAnswer))
          refresh(n => n + 1)
      }),
    [bridge, current, dialog, sessionId],
  )
  useEffect(() => {
    const id = crypto.randomUUID(),
      text = query.trim()
    active.current = id
    picking.current = false
    setPage(null)
    setError('')
    setExamined(0)
    const search = Boolean(text) && !composing && (!current || !!birth)
    setBusy(search)
    if (!search) return
    let issued = false
    const timer = setTimeout(async () => {
      issued = true
      try {
        const limit = current ? sessionMatchLimit : 30
        let result = await bridge.request('search/start', {
          dialog,
          id,
          scope: effectiveScope,
          query: text,
          ...(current && { sessionId, birth, limit }),
        })
        // Revalidate by re-running the search, never by reusing old result
        // text or an expired worker cursor. Recover a hit on a later page.
        if (restore.current && result.next) {
          const hits = [...result.hits]
          let found = hits.some(hit => keyOf(hit) === chosen)
          // One new answer can add more than a page of matches before
          // the old selection. Its verified session anchor still applies.
          while (active.current === id && restore.current && result.next &&
            (current ? hits.length < resume.loaded || !found : !found && hits.length < resume.loaded + limit)) {
            result = await bridge.request('search/more', { dialog, id, cursor: result.next })
            hits.push(...result.hits)
            found ||= result.hits.some(hit => keyOf(hit) === chosen)
          }
          result = { ...result, hits }
        }
        if (active.current === id) {
          if (current && result.issues?.some(item => ['WORKSPACE_CHANGED', 'STALE_HISTORY_CURSOR'].includes(item.code)))
            setError(ui('搜尋結果的來源已變更，請重新搜尋。'))
          setPage(result)
        }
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
  }, [bridge, dialog, effectiveScope, members, query, composing, revision, sessionId, birth])
  useLayoutEffect(() => {
    if (!page || !restore.current || busy) return
    restore.current = null
    const button = list.current?.querySelector('[aria-current="true"]')
    if (!button) {
      setChosen(undefined)
      setError(ui('搜尋結果的來源已變更，請重新搜尋。'))
      return
    }
    button.focus({ preventScroll: true })
    button.scrollIntoView?.({ block: 'nearest' })
  }, [page, busy])
  const reset = () => {
    restore.current = null
    setChosen(undefined)
    setPage(null)
  }
  const changeQuery = text => {
    reset()
    setQuery(text)
    if (memory && !text) memory.current = null
  }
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
    const prior = memory?.current
    if (memory) {
      // Window-local navigation only. No transcript, workspace path, search
      // worker session or query is written to persistent storage.
      memory.current = {
        sessionScope: hit.folderId, directoryId: hit.directoryId, scope: effectiveScope, query,
        ...(effectiveScope === 'project' && { project: currentProject }),
        sessionId: hit.sessionId, birth: current ? birth : hit.birth,
        origin: hit.anchor, positions: current ? page.hits.map(positionOf) : [positionOf(hit)],
        index: current ? page.hits.indexOf(hit) : 0,
        loaded: page.hits.length, more: Boolean(page.next),
      }
    }
    try {
      const result = await bridge.request('search/open', {
        dialog,
        id,
        folderId: hit.folderId,
        sessionId: hit.sessionId,
        anchor: hit.anchor,
      })
      if (result?.opened === false) throw Error(ui('搜尋結果的來源已變更，請重新搜尋。'))
      if (active.current === id) close()
    } catch (e) {
      if (active.current === id) {
        if (memory) memory.current = prior
        setError(e.message)
        setBusy(false)
        picking.current = false
      }
    }
  }
  const keys = (e) => {
    if (e.defaultPrevented || composing || e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey) return
    if (e.ctrlKey || e.metaKey) {
      if (!e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        const input = e.currentTarget.querySelector('input[type=search]')
        input?.focus()
        input?.select()
      }
      return
    }
    const buttons = [...(list.current?.querySelectorAll('button[data-hit]') ?? [])]
    const at = buttons.indexOf(document.activeElement)
    if (at >= 0 && (e.key === 'Home' || e.key === 'End')) {
      e.preventDefault()
      buttons[e.key === 'Home' ? 0 : buttons.length - 1].focus()
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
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
      choose(e.shiftKey ? page.hits.at(-1) : page.hits[0])
    }
  }
  return (
    <div className="neo-transcript-search" onKeyDown={keys}>
      <div className="neo-search-controls">
        <SearchInput
          autoFocus
          autoComplete="off"
          spellCheck={false}
          aria-label={current ? ui('搜尋目前會話') : ui('搜尋對話原文或會話 ID')}
          placeholder={current ? ui('搜尋目前會話') : ui('搜尋對話原文或會話 ID')}
          clearLabel="清除關鍵字"
          value={query}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={e => { setQuery(e.currentTarget.value); setComposing(false) }}
          onChange={e => changeQuery(e.target.value)}
          onClear={() => changeQuery('')}
          maxLength={512}
        />
        <select aria-label="搜尋範圍" value={effectiveScope} onChange={e => { reset(); setScope(e.target.value) }}>
          {local && <option value="session">{ui('目前會話')}</option>}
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
        {page?.hits.map((hit, index) => {
          return (
            <button
              type="button"
              data-hit
              className="neo-search-hit"
              key={keyOf(hit)}
              aria-disabled={busy}
              aria-current={chosen === keyOf(hit) || undefined}
              onClick={() => choose(hit)}
            >
              <span className="neo-hit-location">
                {current && <span className="neo-hit-number">{index + 1}</span>}
                <strong title={current ? undefined : hit.title}>{current ? roles[hit.role] : hit.title}</strong>
                {current && hit.heading && <span className="neo-hit-heading" dir="auto" title={hit.heading}>{hit.heading}</span>}
                <span>{current ? uiText('紀錄 {revision}', { revision: hit.revision }) : roles[hit.role]}</span>
              </span>
              <span className="neo-hit-text">
                {hit.before}
                <mark>{hit.match}</mark>
                {hit.after}
              </span>
              {!current && <small className="neo-hit-origin">
                <span title={hit.workspace + ' · ' + hit.sessionId}>
                  {hit.workspace.split(/[\\/]/).filter(Boolean).at(-1) || hit.workspace}
                  {hit.title !== hit.sessionId && ' · ' + hit.sessionId.slice(0, 8)}
                </span>
                <code title={'實體目錄 ' + hit.directoryId}>目錄 {hit.directoryId.slice(0, 8)}</code>
              </small>}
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
            : current && !birth
              ? ui('目前會話尚無可搜尋的訊息。')
              : page?.hits.length
                ? '已顯示 ' + page.hits.length + ' 筆'
                : page && !error
                  ? current ? ui('目前會話找不到符合的訊息。') : '找不到符合的對話。'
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
