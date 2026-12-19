import React, { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, RefreshCw, Search, Settings2, Cable } from 'lucide-react'
import { listenForegroundEscape } from '../build/retained.mjs'
import { effortText, sameProtocolModel, providerText } from './model-choice.mjs'

// Keep punctuation that distinguishes model versions. Treat word separators
// uniformly and let a query span provider, display name and model ID.
const normalize = (value) =>
  (value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_‐‑–—-]+/gu, ' ')
    .trim()
function modelMatches(item, query) {
  if (!query) return true
  const fields = [item.profile, item.providerLabel, item.model, item.label].map(normalize)
  return query.split(' ').every((term) => fields.some((field) => field.includes(term)))
}

export function ModelPicker({
  kind,
  trigger,
  directory,
  current,
  levels,
  loading,
  error,
  refresh,
  choose,
  chooseEffort,
  close,
  menuId,
  manage,
  team,
}) {
  const effort = kind === 'effort'
  const panel = useRef(null)
  const search = useRef(null)
  const [query, setQuery] = useState('')
  const term = normalize(query)
  const groups = new Map()
  for (const item of directory?.choices ?? []) {
    if (!modelMatches(item, term)) continue
    if (!groups.has(item.profile)) groups.set(item.profile, [])
    groups.get(item.profile).push(item)
  }

  useLayoutEffect(() => {
    const anchor = trigger.current
    const menu = panel.current
    if (!anchor || !menu) return
    const initialHeight = Math.max(menu.offsetHeight, menu.scrollHeight)
    const position = () => {
      const rect = anchor.getBoundingClientRect()
      const width = menu.offsetWidth
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width))
      menu.style.left = left + 'px'
      // An upward picker must not move its search box as the list shrinks.
      const above = rect.top - 14,
        below = window.innerHeight - rect.bottom - 14,
        up = above >= initialHeight || above > below
      menu.style.bottom = up ? window.innerHeight - rect.top + 6 + 'px' : 'auto'
      menu.style.top = up ? 'auto' : rect.bottom + 6 + 'px'
      const space = Math.max(0, up ? above : below)
      menu.style.maxHeight = space + 'px'
      if (!effort) menu.style.minHeight = up ? Math.min(space, initialHeight) + 'px' : ''
    }
    position()
    if (search.current) search.current.focus()
    else menu.querySelector('[aria-pressed="true"]')?.focus()
    const outside = (e) => {
      if (!menu.contains(e.target) && !anchor.contains(e.target)) close()
    }
    const escape = listenForegroundEscape(menu, () => {
      close()
      anchor.focus()
    })
    const resize = new ResizeObserver(position)
    resize.observe(anchor)
    resize.observe(anchor.parentElement)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      resize.disconnect()
      escape()
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [trigger, close, effort])

  const navigate = (e) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return
    const options = [...panel.current.querySelectorAll('button[data-option]')]
    if (!options.length) return
    if (e.key === 'Enter') {
      if (e.target === search.current && term && options.length === 1) {
        e.preventDefault()
        options[0].click()
      }
      return
    }
    e.preventDefault()
    const i = options.indexOf(document.activeElement)
    const next = e.key === 'ArrowDown' ? i + 1 : (i < 0 ? 0 : i) - 1
    options[(next + options.length) % options.length].focus()
  }

  return createPortal(
    <div
      ref={panel}
      id={menuId ?? (effort ? 'neo-effort-menu' : 'neo-model-menu')}
      role="dialog"
      aria-label={effort ? '思考強度' : '選擇模型'}
      className={
        'model-picker-panel ih-menu-surface ' +
        (effort ? 'model-effort-panel neo-effort-menu' : 'neo-model-menu')
      }
      onKeyDown={navigate}
    >
      {effort ? (
        <div className="model-effort-options">
          {[undefined, ...levels].map((value) => (
            <button
              key={value ?? 'default'}
              type="button"
              data-option
              className="ih-menu-item"
              aria-pressed={current?.reasoningEffort === value}
              onClick={() => chooseEffort(value)}
            >
              <span>{effortText(value)}</span>
              {current?.reasoningEffort === value && <Check size={14} aria-hidden="true" />}
            </button>
          ))}
        </div>
      ) : (
        <>
          <div className="neo-model-search">
            <label className="model-picker-search">
              <Search size={14} aria-hidden="true" />
              <input
                ref={search}
                type="search"
                aria-label="搜尋模型或供應商"
                placeholder="搜尋模型或供應商"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <button
              type="button"
              className="neo-icon"
              title="重新讀取模型清單"
              aria-label="重新讀取模型清單"
              disabled={loading}
              onClick={refresh}
            >
              <RefreshCw size={14} />
            </button>
          </div>
          {error && (
            <p role="alert" className="model-picker-error">
              {error}
            </p>
          )}
          {loading && !directory && (
            <p role="status" className="model-picker-empty">
              正在讀取模型…
            </p>
          )}
          <div className="model-picker-list">
            {[...groups].map(([profile, items]) => {
              const provider = providerText(items[0], directory.choices) || '模型'
              return (
                <section className="model-picker-group" key={profile ?? ''} aria-label={provider}>
                  <div className="model-picker-group-title">{provider}</div>
                  {items.map((item) => (
                    <button
                      type="button"
                      data-option
                      key={JSON.stringify([item.protocol, item.model])}
                      className="model-picker-option ih-menu-item"
                      title={modelLabel(item)}
                      aria-label={modelLabel(item)}
                      aria-pressed={sameProtocolModel(current, item)}
                      onClick={() => choose(item)}
                    >
                      <span>{item.label || item.model}</span>
                      {sameProtocolModel(current, item) && <Check size={14} aria-hidden="true" />}
                    </button>
                  ))}
                </section>
              )
            })}
            {!loading && !error && !groups.size && (
              <div role="status" className="model-picker-empty">
                {directory?.choices?.length ? (
                  '沒有符合的模型。'
                ) : (
                  <>
                    <Cable size={19} aria-hidden="true" />
                    <strong>尚未連接模型</strong>
                    <span>
                      {manage ? '使用 ChatGPT 訂閱或新增 API 連線。' : '請到「供應商與模型」新增連線。'}
                    </span>
                  </>
                )}
              </div>
            )}
          </div>
          {manage && (
            <div className="neo-model-manage">
              {team}
              {!directory?.choices?.length && (
                <button type="button" className="ih-menu-item" onClick={() => manage('coding-plans')}>
                  <Cable size={14} /> ChatGPT 訂閱
                </button>
              )}
              <button type="button" className="ih-menu-item" onClick={() => manage('providers')}>
                <Settings2 size={14} /> 供應商與模型
              </button>
            </div>
          )}
        </>
      )}
    </div>,
    document.body,
  )
}

function modelLabel(item) {
  return [...new Set([item.label, item.model, item.providerLabel, item.profile].filter(Boolean))].join(' · ')
}
