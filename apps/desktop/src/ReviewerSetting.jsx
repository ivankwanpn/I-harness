import React, { useEffect, useState } from 'react'
import { WorkModelControl } from './WorkControls.jsx'
import { useSettingsChanges } from './SettingsLeave.jsx'
const differs = (a, b) => a?.model !== b?.model || (a?.profile ?? null) !== (b?.profile ?? null) ||
  (a?.reasoningEffort ?? null) !== (b?.reasoningEffort ?? null)
export function ReviewerSetting({ bridge, directory }) {
  const { routes } = directory
  const dirty = React.useRef(false)
  const generation = React.useRef(0)
  const saved = React.useRef(0)
  const [pref, set] = useState(null),
    [pick, select] = useState(null),
    [busy, work] = useState(false),
    [error, issue] = useState(''),
    [r, refresh] = useState(0)
  useSettingsChanges(differs(pick, pref?.reviewer?.selection), busy)
  useEffect(() => {
    let alive = true
    const read = ++generation.current
    const atRead = saved.current
    const off = bridge.onEvent((e) => {
      if (e.type === 'models/changed') refresh((n) => n + 1)
    })
    bridge.request('settings/reviewer').then(
      (p) => {
        if (alive && read === generation.current) {
          if (!dirty.current && saved.current === atRead) {
            issue('')
            set(p)
            select(p.reviewer?.selection ?? null)
          }
        }
      },
      (e) => {
        if (alive && read === generation.current && saved.current === atRead) issue(e.message)
      },
    )
    return () => {
      alive = false
      off()
    }
  }, [bridge, r])
  async function save(choice) {
    if (!pref || busy) return
    generation.current++
    work(true)
    issue('')
    try {
      const v = await bridge.request('settings/save-reviewer', {
        revision: pref.revision,
        selection: choice
          ? {
              profile: choice.profile ?? null,
              model: choice.model,
              ...(choice.reasoningEffort && { reasoningEffort: choice.reasoningEffort }),
            }
          : null,
      })
      saved.current++
      dirty.current = false
      set(v)
      select(v.reviewer?.selection ?? null)
    } catch (e) {
      dirty.current = true
      issue(e.message)
    } finally {
      work(false)
    }
  }
  const current = pick && routes.find((r) => r.model === pick.model && r.profile === pick.profile)
  return (
    <div className="neo-pref-group neo-pref-review">
      <div className="neo-pref-subhead">
        <h4>代審模型</h4>
        {current ? (
          <span className="neo-pref-tag">{current.providerLabel || current.profile || '直接連線'}</span>
        ) : (
          pref && <span className="neo-pref-note">{pick ? '原模型已不可用，請重新選擇' : '尚未指定'}</span>
        )}
      </div>
      <div className="neo-feature-form neo-pref-card">
        <p>
          「代我核准」會把符合條件的工具名稱、參數和操作範圍送給此模型，可能計費。對話歷史不會附上。路由變更、敏感操作或判斷不明確時，仍由你決定。
        </p>
        <div className="neo-reviewer-controls">
          <div inert={busy || undefined}>
            <WorkModelControl
              routes={routes}
              current={pick && { ...current, ...pick }}
              select={(value) => {
                dirty.current = differs(value, pref?.reviewer?.selection)
                select(value)
              }}
              error={error || directory.error}
              refresh={() => {
                directory.refresh()
                refresh((n) => n + 1)
              }}
            />
          </div>
          <div className="neo-price-actions">
            {dirty.current && <small role="status">{error ? '未確認儲存' : '尚未儲存'}</small>}
            <button
              className="neo-pref-primary"
              disabled={!pref || !current || busy}
              onClick={() => save(pick)}
            >
              儲存代審模型
            </button>
            {pref?.reviewer && (
              <button disabled={busy} onClick={() => save(null)}>
                取消代審模型
              </button>
            )}
          </div>
        </div>
        {error && (
          <small role="alert">
            {error}{' '}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                dirty.current = false
                refresh((v) => v + 1)
              }}
            >
              重新讀取代審設定
            </button>
          </small>
        )}
      </div>
    </div>
  )
}
