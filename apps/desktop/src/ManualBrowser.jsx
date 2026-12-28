import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, ChevronDown, ChevronUp, Copy, ExternalLink, Globe, MessageSquare, RefreshCw, Search, X } from 'lucide-react'
import { uiText, useLanguage } from './ui-language.mjs'
import { bridgeErrorCode } from './bridge-errors.mjs'
import { documentLink } from './document-links.mjs'

function Button({ label, keys, icon: Icon, ...props }) {
  const name = uiText(label)
  return <button type="button" className="neo-icon" aria-label={name} title={keys ? name + ' (' + keys + ')' : name}
    {...props}><Icon size={15} aria-hidden="true" /></button>
}

function obscured() {
  const surfaces = 'dialog[open],[role="dialog"],[role="alertdialog"],[role="menu"],.neo-file-menu,.neo-model-menu'
  return [...document.querySelectorAll(surfaces)].some(node =>
    !node.closest('[hidden],[aria-hidden="true"],dialog:not([open])'))
}

export function ManualBrowser({
  bridge, sessionId, id, covered, openLink, returnToChat, onTabAction, workspace, openDocument, chooseDocument, memory,
}) {
  useLanguage()
  const viewport = useRef(null),
    input = useRef(null),
    findInput = useRef(null),
    trigger = useRef(null),
    guestFocus = useRef(false),
    shortcut = useRef(null),
    search = useRef({ token: 0 }),
    live = useRef(false)
  const [page, setPage] = useState(null),
    [draft, setDraft] = useState(() => memory?.address ?? null),
    [query, setQuery] = useState(null),
    [result, setResult] = useState(null),
    [copied, setCopied] = useState(''),
    [error, setError] = useState('')
  const [mount] = useState(() => crypto.randomUUID())
  const request = (kind, p = {}) => bridge.request('browser/' + kind, { sessionId, id, mount, ...p })
  const url = page?.url
  const finding = query !== null
  const showing = Boolean(url && !page.error && !covered)
  const editingAddress = draft !== null && draft.trim() !== url
  useLayoutEffect(() => {
    if (!memory) return
    if (draft === null) delete memory.address
    else memory.address = draft
  }, [memory, draft])

  function invalidateSearch() {
    clearTimeout(search.current.timer)
    return ++search.current.token
  }
  function find(text, forward = true, delay = false) {
    const token = invalidateSearch()
    setResult(null)
    if (!text) return void request('stop-find').catch(() => {})
    const run = () => {
      if (token !== search.current.token || !live.current || obscured()) return
      void request('find', { query: text, forward, token }).catch(e => {
        if (token === search.current.token) setError(e.message)
      })
    }
    if (delay) search.current.timer = setTimeout(run, 120)
    else run()
  }
  function closeFind(restore = true) {
    invalidateSearch()
    setQuery(null)
    setResult(null)
    void request('stop-find').catch(() => {})
    if (!restore) return
    if (guestFocus.current) void request('focus').catch(() => {})
    else trigger.current?.focus({ preventScroll: true })
  }
  function runShortcut(action, guest = false) {
    if (covered || obscured()) return
    if (action === 'choose') return chooseDocument?.()
    if (action === 'back' && page?.canBack) return void navigatePage('back')
    if (action === 'forward' && page?.canForward) return void navigatePage('forward')
    if (['new', 'close', 'reopen'].includes(action)) onTabAction?.(action)
    else if (action === 'address') {
      input.current.focus()
      input.current.select()
    } else if (action === 'reload' && url) void navigatePage('reload')
    else if (action === 'chat') returnToChat?.()
    else if (action === 'close-find' && finding) closeFind()
    else if (showing && ['find', 'next', 'previous'].includes(action)) {
      if (!finding) {
        guestFocus.current = guest
        setQuery('')
      } else if (action === 'find' || !query) {
        findInput.current.focus()
        findInput.current.select()
      } else find(query, action === 'next')
    }
  }
  useLayoutEffect(() => {
    shortcut.current = event => {
      if (event.action === 'link') {
        if (showing && !obscured()) openLink?.(event.url)
      } else runShortcut(event.action, true)
    }
  })
  useLayoutEffect(() => {
    if (finding) closeFind(false)
  }, [page?.navigation, page?.error])
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(''), 1800)
    return () => clearTimeout(timer)
  }, [copied])
  useLayoutEffect(() => {
    live.current = true
    let active = true,
      delivered = false
    const off = bridge.onEvent((event) => {
      if (!active || event.sessionId !== sessionId || event.id !== id) return
      if (event.type === 'browser/state') {
        delivered = true
        setPage(event.state)
      } else if (event.mount === mount && event.type === 'browser/shortcut') shortcut.current(event)
      else if (event.mount === mount && event.type === 'browser/found' && event.token === search.current.token)
        setResult({ active: event.active, total: event.total })
    })
    void request('attach')
      .then((value) => {
        if (active && !delivered) setPage(value)
        if (active && !value?.url && document.activeElement?.closest('.neo-tool-sidebar'))
          input.current?.focus()
      })
      .catch((e) => {
        if (active) setError(e.message)
      })
    return () => {
      active = false
      live.current = false
      invalidateSearch()
      off()
      void request('detach').catch(() => {})
    }
  }, [bridge, sessionId, id, mount])
  useLayoutEffect(() => {
    const el = viewport.current
    let frame = 0,
      last
    const update = () => {
      frame = 0
      const box = el.getBoundingClientRect()
      const bounds =
        showing && !obscured() && box.width > 1 && box.height > 1
          ? { x: box.left, y: box.top, width: box.width, height: box.height }
          : null
      const key = JSON.stringify(bounds)
      if (key === last) return
      last = key
      void (bounds ? request('show', { bounds }) : request('hide')).catch((e) => setError(e.message))
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    const resize = new ResizeObserver(schedule)
    resize.observe(el)
    const peers = new MutationObserver(schedule)
    peers.observe(document.body, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['open', 'hidden', 'aria-hidden', 'role'] })
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, true)
    update()
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
      peers.disconnect()
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, true)
    }
  }, [bridge, sessionId, id, mount, showing, finding])
  async function navigate(event) {
    event.preventDefault()
    const next = (draft ?? url ?? '').trim()
    if (!next) return
    try {
      setError('')
      // Local paths never enter a network guest. Open the document through
      // the conversation's verified file viewer, retaining browser history.
      if (openDocument && /^(?:file:|[a-z]:[\\/]|\.[\\/]|\/)/i.test(next)) {
        const file = documentLink(next, workspace)
        if (!file?.path) return setError('請選擇目前工作區內的檔案。')
        if (memory) delete memory.address
        setDraft(null)
        return openDocument(file.path, file.location)
      }
      if (!page) await request('start')
      if (!live.current) return
      await request('navigate', { url: next, typed: true })
      if (memory?.address === draft) delete memory.address
      setDraft(value => value === draft ? null : value)
    } catch (e) {
      setError(bridgeErrorCode(e) === 'INVALID_BROWSER_URL' ? '請輸入完整的 HTTP 或 HTTPS 網址。' : e.message)
    }
  }
  async function navigatePage(kind) {
    try {
      setError('')
      await request(kind)
    } catch (e) {
      setError(e.message)
    }
  }
  async function shareAddress(copy) {
    if (!url || editingAddress || covered || obscured()) return
    setError('')
    try {
      if (copy) {
        await bridge.request('window/copy-text', { text: url })
        setCopied(url)
      } else await bridge.request('window/open-url', { url, sessionId })
    } catch (e) {
      setError(copy ? '複製失敗' : e.message)
    }
  }
  function keyDown(event) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
        covered || obscured()) return
    let action
    if (event.altKey) {
      if (event.shiftKey || event.ctrlKey || event.metaKey) return
      action = event.key === 'ArrowLeft' ? 'back' : event.key === 'ArrowRight' ? 'forward' : undefined
    } else if (event.ctrlKey || event.metaKey) {
      if (event.shiftKey) return
      action = ({ l: 'address', r: 'reload', f: 'find', o: chooseDocument && 'choose' })[event.key.toLowerCase()]
    } else if (event.key === 'F3' || (event.target === findInput.current && event.key === 'Enter'))
      action = event.shiftKey ? 'previous' : 'next'
    else if (event.key === 'Escape') {
      if (finding) action = 'close-find'
      else if (draft !== null) {
        setDraft(null)
        setError('')
        action = 'address'
      } else action = 'chat'
    }
    if (!action) return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) runShortcut(action)
  }
  return (
    <div className="neo-manual-browser" onKeyDown={keyDown}>
      <form className="neo-browser-bar" onSubmit={navigate}>
        <Button label="上一個網頁" icon={ArrowLeft} keys="Alt+←" disabled={!page?.canBack} onClick={() => navigatePage('back')} />
        <Button label="下一個網頁" icon={ArrowRight} keys="Alt+→" disabled={!page?.canForward} onClick={() => navigatePage('forward')} />
        <Button label={page?.loading ? '停止載入' : '重新載入網頁'} icon={page?.loading ? X : RefreshCw}
          keys={page?.loading ? undefined : 'Ctrl+R'} disabled={!url} onClick={() => navigatePage(page.loading ? 'stop' : 'reload')} />
        <input
          ref={input}
          type="text"
          autoComplete="off"
          spellCheck={false}
          aria-label={uiText('網頁位址')}
          title={uiText('網頁位址') + ' (Ctrl+L)'}
          placeholder={uiText('輸入網址')}
          value={draft ?? url ?? ''}
          onChange={(e) => { setDraft(e.target.value); setError('') }}
        />
        <Button label="複製網址" icon={url && copied === url ? Check : Copy} disabled={!url || editingAddress}
          onClick={() => shareAddress(true)} />
        <Button label="在系統瀏覽器開啟" icon={ExternalLink} disabled={!url || editingAddress} onClick={() => shareAddress(false)} />
        <Button label="在網頁中尋找" icon={Search} keys="Ctrl+F" ref={trigger} aria-expanded={finding}
          disabled={!showing} onClick={() => finding ? closeFind() : runShortcut('find')} />
        <Button label="回到對話" icon={MessageSquare} onClick={() => runShortcut('chat')} />
      </form>
      {url && copied === url && <span className="neo-browser-copied" role="status">{uiText('已複製網址')}</span>}
      {finding && <div className="neo-browser-find" role="search" aria-label={uiText('在網頁中尋找')}>
        <input ref={findInput} autoFocus type="text" maxLength={512} autoComplete="off" spellCheck={false}
          aria-label={uiText('在網頁中尋找')} placeholder={uiText('在網頁中尋找')} value={query}
          onCompositionEnd={event => find(event.currentTarget.value, true, true)}
          onChange={event => {
            setQuery(event.target.value)
            if (!event.nativeEvent.isComposing) find(event.target.value, true, true)
          }} />
        <span role="status">{result ? result.active + ' / ' + result.total : query && uiText('搜尋中…')}</span>
        <Button label="上一個搜尋結果" icon={ChevronUp} keys="Shift+F3" disabled={!query} onClick={() => find(query, false)} />
        <Button label="下一個搜尋結果" icon={ChevronDown} keys="F3" disabled={!query} onClick={() => find(query)} />
        <Button label="關閉搜尋" icon={X} keys="Esc" onClick={() => closeFind()} />
      </div>}
      {(error || page?.error) && <p role="alert">{uiText(error || page.error)}</p>}
      <div className="neo-browser-viewport" ref={viewport}>
        {!page?.url && (
          <button className="neo-browser-empty" onClick={() => input.current?.focus()}>
            <Globe size={23} />
            {uiText('輸入網址以開啟網頁')}
          </button>
        )}
      </div>
    </div>
  )
}
