import React, { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Globe, RefreshCw, X } from 'lucide-react'

export function ManualBrowser({ bridge, sessionId, id, covered }) {
  const viewport = useRef(null),
    input = useRef(null)
  const [page, setPage] = useState(null),
    [draft, setDraft] = useState(null),
    [error, setError] = useState('')
  const [mount] = useState(() => crypto.randomUUID())
  const request = (kind, p = {}) => bridge.request('browser/' + kind, { sessionId, id, mount, ...p })
  useEffect(() => {
    let active = true,
      delivered = false
    const off = bridge.onEvent((event) => {
      if (event.type === 'browser/state' && event.sessionId === sessionId && event.id === id) {
        delivered = true
        if (active) setPage(event.state)
      }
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
      off()
      void request('detach').catch(() => {})
    }
  }, [bridge, sessionId, id, mount])
  const showing = Boolean(page?.url && !page.error && !covered)
  useEffect(() => {
    const el = viewport.current
    let frame = 0,
      last
    const update = () => {
      frame = 0
      const floating = document.querySelector('[role="dialog"],[role="menu"],.neo-file-menu,.neo-model-menu')
      const box = el.getBoundingClientRect()
      const bounds =
        showing && !floating && box.width > 1 && box.height > 1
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
    peers.observe(document.body, { subtree: true, childList: true })
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, true)
    update()
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
      peers.disconnect()
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, true)
      void request('hide').catch(() => {})
    }
  }, [bridge, sessionId, id, mount, showing])
  async function navigate(event) {
    event.preventDefault()
    const url = (draft ?? page?.url ?? '').trim()
    if (!url) return
    try {
      setError('')
      if (!page) await request('start')
      await request('navigate', { url })
      setDraft(null)
    } catch (e) {
      setError(e.message)
    }
  }
  async function action(kind) {
    try {
      setError('')
      await request(kind)
    } catch (e) {
      setError(e.message)
    }
  }
  return (
    <div className="neo-manual-browser">
      <form className="neo-browser-bar" onSubmit={navigate}>
        <button
          type="button"
          className="neo-icon"
          aria-label="上一個網頁"
          disabled={!page?.canBack}
          onClick={() => action('back')}
        >
          <ArrowLeft size={15} />
        </button>
        <button
          type="button"
          className="neo-icon"
          aria-label="下一個網頁"
          disabled={!page?.canForward}
          onClick={() => action('forward')}
        >
          <ArrowRight size={15} />
        </button>
        <button
          type="button"
          className="neo-icon"
          aria-label={page?.loading ? '停止載入' : '重新載入網頁'}
          disabled={!page?.url}
          onClick={() => action(page?.loading ? 'stop' : 'reload')}
        >
          {page?.loading ? <X size={14} /> : <RefreshCw size={14} />}
        </button>
        <input
          ref={input}
          type="text"
          spellCheck={false}
          aria-label="網頁位址"
          placeholder="輸入網址"
          value={draft ?? page?.url ?? ''}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setDraft(null)
              input.current?.blur()
            }
          }}
        />
      </form>
      {(error || page?.error) && <p role="alert">{error || page?.error}</p>}
      <div className="neo-browser-viewport" ref={viewport}>
        {!page?.url && (
          <button className="neo-browser-empty" onClick={() => input.current?.focus()}>
            <Globe size={23} />
            輸入網址以開啟網頁
          </button>
        )}
      </div>
    </div>
  )
}
