import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Brain, ChevronDown, Paperclip, File, X } from 'lucide-react'
import { ModelPicker } from './ModelPicker.jsx'
import { WorkspaceFileSuggestions } from './FileComposer.jsx'
import { effortText, sameProtocolModel } from './model-choice.mjs'
import { preferenceKey } from './workspace-preferences.mjs'

export function preferredWorkModel(scope) {
  try {
    const m = JSON.parse(localStorage.getItem(preferenceKey(scope, 'work-model')))
    return m && typeof m.model === 'string' && (m.profile === null || typeof m.profile === 'string')
      ? m
      : null
  } catch {
    return null
  }
}
export function WorkModelControl({
  routes,
  current,
  select,
  refresh,
  error,
  allowEffort = true,
  selectEffort = select,
  follow = false,
  disabled = false,
  scopeLabel,
}) {
  const [kind, open] = useState(null),
    model = useRef(null),
    eff = useRef(null),
    id = useId()
  const close = useCallback(() => open(null), [])
  const levels = current?.reasoningEfforts ?? []
  const modelName = current?.model ?? (follow ? '跟隨會話模型' : '選擇模型')
  const suffix = scopeLabel ? ' · ' + scopeLabel : ''
  const choose = (next, trigger) => {
    const effortOnly = trigger === eff
    const unchanged =
      sameProtocolModel(current, next) && (!effortOnly || current.reasoningEffort === next.reasoningEffort)
    if (!unchanged) (effortOnly ? selectEffort : select)(next)
    close()
    trigger.current?.focus()
  }
  return (
    <div className="neo-work-route">
      <button
        ref={model}
        type="button"
        disabled={disabled}
        aria-label={'工作模型 · ' + modelName + suffix}
        title={modelName}
        aria-haspopup="dialog"
        aria-expanded={kind === 'models'}
        aria-controls={kind === 'models' ? id : undefined}
        onClick={() => open(kind === 'models' ? null : 'models')}
      >
        <span>{modelName}</span> <ChevronDown size={12} />
      </button>
      {allowEffort && levels.length > 0 && (
        <button
          ref={eff}
          type="button"
          disabled={disabled}
          aria-label={'工作思考強度 · ' + effortText(current?.reasoningEffort) + suffix}
          aria-haspopup="dialog"
          aria-expanded={kind === 'effort'}
          onClick={() => open(kind === 'effort' ? null : 'effort')}
        >
          <Brain size={14} />
          {effortText(current?.reasoningEffort)}
          <ChevronDown size={12} />
        </button>
      )}
      {kind && (
        <ModelPicker
          key={kind}
          menuId={id}
          kind={kind}
          directory={{ choices: routes }}
          current={current}
          error={error}
          refresh={refresh}
          trigger={kind === 'models' ? model : eff}
          choose={(v) => choose({ ...v, reasoningEffort: undefined }, model)}
          chooseEffort={(v) => choose({ ...current, reasoningEffort: v }, eff)}
          levels={levels}
          close={close}
        />
      )}
    </div>
  )
}
export function useWorkModelChoices(bridge, scope) {
  const [routes, setRoutes] = useState(null),
    [error, issue] = useState(''),
    [rev, refresh] = useState(0)
  useEffect(() => {
    let live = true
    bridge.request('models', { refresh: !!rev }).then(
      (v) => {
        if (live) {
          setRoutes(v.choices)
          issue('')
        }
      },
      (e) => {
        if (live) issue(e.message)
      },
    )
    const invalidate = () => refresh((x) => x + 1)
    const off = bridge.onEvent?.((e) => {
      if (e.type === 'models/changed') invalidate()
    })
    window.addEventListener('focus', invalidate)
    return () => {
      live = false
      off?.()
      window.removeEventListener('focus', invalidate)
    }
  }, [bridge, scope, rev])
  return { routes: routes ?? [], error, refresh: () => refresh((x) => x + 1), loaded: routes !== null }
}
export function WorkModelPreference({ directory, scope }) {
  const [stored, store] = useState(() => preferredWorkModel(scope)),
    [error, issue] = useState('')
  function select(v) {
    try {
      const key = preferenceKey(scope, 'work-model'),
        next = v && { profile: v.profile ?? null, model: v.model }
      if (next) localStorage.setItem(key, JSON.stringify(next))
      else localStorage.removeItem(key)
      store(next)
      issue('')
      issue('')
    } catch {
      issue('無法儲存此裝置的模型偏好。')
    }
  }
  return (
    <div className="neo-setting-row">
      <span>
        背景工作的預設模型<small>這台裝置的此工作區。每次工作仍可單獨選擇。</small>
      </span>
      <div className="neo-work-pref">
        <WorkModelControl
          follow
          routes={directory.routes}
          current={stored}
          refresh={directory.refresh}
          error={directory.error}
          allowEffort={false}
          select={select}
        />
        {stored && (
          <button type="button" onClick={() => select(null)}>
            跟隨會話模型
          </button>
        )}
        {(error || directory.error) && <small role="status">{error || directory.error}</small>}
      </div>
    </div>
  )
}
export function ReviewFiles({ bridge, id, paths, change, revision, sourceChanged }) {
  const [editing, setEditing] = useState(false),
    [query, setQuery] = useState(''),
    [active, highlight] = useState()
  const editor = useRef(null),
    menu = useRef(null),
    trigger = useRef(null),
    listId = useId()
  const dismiss = () => {
    setEditing(false)
    setQuery('')
    trigger.current?.focus()
  }
  const pick = (item, observed) => {
    if (item.kind === 'directory') {
      setQuery(item.path.replace(/\/$/, '') + '/')
      return
    }
    if (observed && revision && observed !== revision) {
      sourceChanged()
      dismiss()
      return
    }
    if (!paths.includes(item.path)) change([...paths, item.path])
    dismiss()
  }
  return (
    <div className="neo-review-files">
      <div className="neo-review-chips">
        {paths.map((p) => (
          <span key={p} title={p}>
            <File size={13} />
            <span>{p}</span>
            <button
              type="button"
              aria-label={'移除 ' + p}
              onClick={() => change(paths.filter((old) => old !== p))}
            >
              <X size={12} />
            </button>
          </span>
        ))}
        <button ref={trigger} type="button" onClick={() => setEditing((x) => !x)} aria-expanded={editing}>
          <Paperclip size={14} />
          加入檔案
        </button>
      </div>
      {editing && (
        <>
          <input
            autoFocus
            type="search"
            ref={editor}
            role="combobox"
            aria-label="搜尋要分享的檔案"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={active}
            value={query}
            placeholder="搜尋工作區檔案…"
            onChange={(e) => setQuery(e.target.value)}
            onBlur={() => setEditing(false)}
            onKeyDown={(e) => {
              if (!e.nativeEvent.isComposing && menu.current?.key(e.key)) {
                e.preventDefault()
                e.stopPropagation()
              }
            }}
          />
          <WorkspaceFileSuggestions
            bridge={bridge}
            sessionId={id}
            surface="review"
            editor={editor}
            ref={menu}
            listId={listId}
            query={query}
            pick={pick}
            dismiss={dismiss}
            highlight={highlight}
          />
        </>
      )}
    </div>
  )
}
