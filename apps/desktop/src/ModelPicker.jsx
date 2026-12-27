import React, { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, RefreshCw, Search, Settings2, Cable, Star, X } from 'lucide-react'
import { listenForegroundEscape } from '../build/retained.mjs'
import { effortText, sameProtocolModel, providerText } from './model-choice.mjs'
import { pickerGroups, pickerPreferences, routeKey, updatePickerPreferences } from './model-picker-preferences.mjs'
import { uiText } from './ui-language.mjs'
import './model-picker.css'

// Keep punctuation that distinguishes model versions. Treat word separators
// uniformly and let a query span provider, display name and model ID.
const normalize = (value) =>
  (value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_‐‑–—-]+/gu, ' ')
    .trim()
// The subscription profile is an opaque account-derived route key. Use
// only its public name in the search box, tooltip and accessible label.
const subscription = item => /^codex-sub-[0-9a-f]{16}$/.test(item.profile)
const providerNames = item => subscription(item) ? [uiText('ChatGPT 訂閱')] : [item.providerLabel, item.profile]

function modelMatches(item, query) {
  if (!query) return true
  const fields = [...providerNames(item), item.model, item.label, item.protocol].map(value => normalize(value).replaceAll(' ', ''))
  return query.split(' ').every(term => fields.some(field => field.includes(term)))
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
}) {
  const effort = kind === 'effort'
  const panel = useRef(null)
  const search = useRef(null)
  const composing = useRef(false)
  const movedStar = useRef(null)
  const [query, setQuery] = useState('')
  const [preferences, setPreferences] = useState(pickerPreferences)
  const [saveFailed, setSaveFailed] = useState(false)
  const term = normalize(query)
  const choices = effort ? [] : directory?.choices ?? []
  const groups = pickerGroups(choices.filter(item => modelMatches(item, term)), preferences, term)
  const names = new Set(), duplicates = new Set(), providers = new Map()
  for (const item of choices) {
    for (const name of new Set([normalize(item.label || item.model), normalize(item.model)])) {
      if (names.has(name)) duplicates.add(name)
      names.add(name)
    }
    if (!providers.has(item.profile)) {
      const provider = subscription(item) ? uiText('ChatGPT 訂閱') : providerText(item, choices)
      providers.set(item.profile, provider || uiText('模型'))
    }
  }

  function select(item) {
    choose(item)
    updatePickerPreferences(routeKey(item))
  }

  function mark(key, favorite) {
    const next = updatePickerPreferences(key, favorite)
    setSaveFailed(!next)
    if (next) {
      movedStar.current = key
      setPreferences(next)
    }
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
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229 ||
        e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return
    const inSearch = e.target === search.current
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter'].includes(e.key)) return
    if (inSearch && (e.key === 'Home' || e.key === 'End')) return
    const options = [...panel.current.querySelectorAll('button[data-option]')]
    if (!options.length) return
    if (e.key === 'Enter') {
      if (inSearch || options.includes(e.target)) {
        e.preventDefault()
        if (!e.repeat && inSearch && term && options.length === 1) options[0].click()
        else if (!e.repeat && !inSearch) e.target.click()
      }
      return
    }
    e.preventDefault()
    if (e.key === 'Home') return options[0].focus()
    if (e.key === 'End') return options.at(-1).focus()
    const option = e.target.closest('.neo-model-row')?.querySelector('[data-option]') ?? e.target
    const i = options.indexOf(option)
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
                onCompositionStart={() => { composing.current = true }}
                onCompositionEnd={() => { composing.current = false }}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            {query && (
              <button type="button" className="neo-icon" aria-label={uiText('清除搜尋')} title={uiText('清除搜尋')}
                onClick={() => { setQuery(''); search.current?.focus() }}>
                <X size={14} aria-hidden="true" />
              </button>
            )}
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
          {saveFailed && <p className="model-picker-error" role="alert">{uiText('無法儲存常用模型。')}</p>}
          {loading && !directory && (
            <p role="status" className="model-picker-empty">
              正在讀取模型…
            </p>
          )}
          <div className="model-picker-list">
            {groups.map(({ kind, profile, items }, groupIndex) => {
              const heading = kind === 'favorites' ? uiText('常用模型')
                : kind === 'recent' ? uiText('最近選用') : providers.get(profile)
              return (
                <section className="model-picker-group" key={kind + ':' + (profile ?? '')} aria-label={heading}>
                  <div className="model-picker-group-title">{heading}</div>
                  {items.map((item, index) => {
                    const key = routeKey(item)
                    const name = item.label || item.model
                    const label = modelLabel(item)
                    const ambiguous = duplicates.has(normalize(name)) || duplicates.has(normalize(item.model))
                    const detail = [
                      (kind !== 'provider' || ambiguous) && providers.get(item.profile),
                      normalize(name) !== normalize(item.model) && item.model,
                    ].filter(Boolean).join(' · ')
                    const starred = preferences.favorites.includes(key)
                    const action = starred ? uiText('從常用模型移除') : uiText('加入常用模型')
                    const optionId = (menuId ?? 'neo-model-menu') + '-' + groupIndex + '-' + index
                    const selected = sameProtocolModel(current, item)
                    return (
                      <div className="neo-model-row" key={key}>
                        <button type="button" data-option id={optionId} className="model-picker-option ih-menu-item"
                          title={label} aria-label={label} aria-pressed={selected}
                          onClick={() => select(item)}>
                          <span className="neo-model-name">{name}{detail && <small>{detail}</small>}</span>
                          {selected && <Check size={14} aria-hidden="true" />}
                        </button>
                        <button type="button" className="neo-icon neo-model-star"
                          aria-label={action} title={action} aria-describedby={optionId} aria-pressed={starred}
                          ref={node => {
                            if (node && movedStar.current === key) {
                              movedStar.current = null
                              node.focus()
                            }
                          }}
                          onClick={() => mark(key, !starred)}>
                          <Star size={14} aria-hidden="true" fill={starred ? 'currentColor' : 'none'} />
                        </button>
                      </div>
                    )
                  })}
                </section>
              )
            })}
            {!loading && !error && !groups.length && (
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
  return [...new Set([item.label, item.model, ...providerNames(item)].filter(Boolean))].join(' · ')
}
