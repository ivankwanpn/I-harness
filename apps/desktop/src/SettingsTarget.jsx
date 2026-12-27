import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FolderOpen } from 'lucide-react'
import { folderLabel } from './project-rows.mjs'
import { useSettingsLeave } from './SettingsLeave.jsx'

function targetBridge(bridge, token) {
  return {
    request: (kind, params) => bridge.request('settings/for-folder', { token, kind, params }),
    onEvent: (listen) =>
      bridge.onEvent((notice) => {
        if (
          notice.settingsTarget === token ||
          (!notice.settingsTarget && ['models/changed', 'usage/prices-changed'].includes(notice.type))
        )
          listen(notice)
      }),
  }
}

export function useSettingsTarget(bridge, info, nav) {
  const block = useSettingsLeave()
  const [pick, set] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, issue] = useState('')
  const lifetime = useRef(0)
  const selected = useRef(null)
  const release = useCallback(
    (target) => {
      if (target?.token) void bridge.request('settings/unbind', { token: target.token }).catch(() => {})
    },
    [bridge],
  )
  useEffect(
    () => () => {
      lifetime.current++
      release(selected.current)
      selected.current = null
    },
    [release],
  )
  const folders = nav?.state?.folders ?? []
  const chosen = pick ?? info
  const scoped = useMemo(
    () => (pick?.token ? targetBridge(bridge, pick.token) : bridge),
    [bridge, pick?.token],
  )
  function choose(id) {
    if (busy || (id !== null && id === chosen.sessionScope)) return
    const leave = () => switchTarget(id)
    if (!block?.(leave)) return leave()
  }
  async function switchTarget(id) {
    issue('')
    if (id === info.sessionScope || id === '') {
      release(selected.current)
      selected.current = null
      set(null)
      return
    }
    const visit = ++lifetime.current
    setBusy(true)
    try {
      const result = await bridge.request('settings/choose-folder', id ? { folderId: id } : {})
      if (!result?.opened) return
      if (visit !== lifetime.current) {
        release(result)
        return
      }
      if (result.sessionScope === info.sessionScope) {
        release(result)
        selected.current = null
        set(null)
      } else {
        selected.current = result
        set(result)
      }
    } catch (e) {
      if (visit === lifetime.current) issue(e.message)
    } finally {
      if (visit === lifetime.current) setBusy(false)
    }
  }
  const options = [...folders]
  for (const entry of [info, pick]) {
    if (entry?.workspace && !options.some((f) => f.id === entry.sessionScope))
      options.push({ id: entry.sessionScope, path: entry.workspace })
  }
  function picker(hint) {
    return (
      <details className="neo-settings-target" open={!chosen.workspace || Boolean(error)}>
        <summary>
          <FolderOpen size={15} aria-hidden="true" />
          {chosen.workspace ? (
            <><span>工作區</span><strong title={chosen.workspace}>{folderLabel({ path: chosen.workspace })}</strong></>
          ) : <strong>選擇工作區</strong>}
        </summary>
        <div className="neo-target-row">
          <label htmlFor="setting-workspace">切換工作區</label>
          {options.length > 0 && (
            <select
              id="setting-workspace"
              aria-label="切換工作區"
              title={chosen.workspace || undefined}
              value={chosen.sessionScope ?? ''}
              disabled={busy}
              onChange={(e) => choose(e.target.value)}
            >
              {!info.sessionScope && <option value="">選擇工作區</option>}
              {options.map((f) => (
                <option key={f.id} value={f.id}>
                  {folderLabel(f)} · {f.path}
                </option>
              ))}
            </select>
          )}
          <button type="button" disabled={busy} onClick={() => choose(null)}>
            <FolderOpen size={15} />
            {options.length ? '其他資料夾' : '選擇資料夾'}
          </button>
        </div>
        <small>{!chosen.workspace ? hint : '選擇要管理的工作區，不會切換對話。'}</small>
        {error && <small role="alert">{error}</small>}
      </details>
    )
  }
  return { info: chosen, bridge: scoped, conversation: !pick && !!info.sessionScope, picker }
}
