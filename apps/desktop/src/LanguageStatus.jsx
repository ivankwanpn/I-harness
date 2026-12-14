import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Code2 } from 'lucide-react'
export function useServiceStatus(bridge, id) {
  const [v, set] = useState(null)
  useEffect(() => {
    if (!id) return
    let live = true,
      rev = 0
    const read = () => {
      const r = ++rev
      bridge.request('services/status', { sessionId: id }).then(
        (s) => {
          if (live && r === rev) set({ id, ...s })
        },
        () => {
          if (live && r === rev) set(null)
        },
      )
    }
    const off = bridge.onEvent((e) => {
      if (e.type === 'services/profiles-changed' || (e.type === 'services/changed' && e.sessionId === id))
        read()
    })
    read()
    return () => {
      live = false
      off()
    }
  }, [bridge, id])
  return v?.id === id ? v : null
}
const names = {
  ready: '已連線',
  closed: '已停止',
  starting: '啟動中',
  stopping: '停止中',
  failed: '啟動失敗',
}
export function LanguageStatus({ value, bridge, id, inspect, manage }) {
  const [open, show] = useState(false),
    [busy, work] = useState(false),
    [issue, error] = useState('')
  const anchor = useRef(),
    panel = useRef()
  const configured = value?.profiles.filter((p) => p.kind === 'lsp') ?? [],
    instances = value?.instances.filter((p) => p.kind === 'lsp' && p.state !== 'closed') ?? []
  const rows = [
    ...configured,
    ...instances
      .filter((s) => !configured.some((p) => p.id === s.profileId))
      .map((s) => ({ id: s.profileId, label: s.label })),
  ]
  useLayoutEffect(() => {
    if (!open || !anchor.current || !panel.current) return
    const a = anchor.current,
      p = panel.current
    const position = () => {
      const r = a.getBoundingClientRect()
      p.style.left = Math.max(8, Math.min(r.right - p.offsetWidth, innerWidth - p.offsetWidth - 8)) + 'px'
      p.style.top = r.bottom + 7 + 'px'
    }
    position()
    const dismiss = (e) => {
        if (!p.contains(e.target) && !a.contains(e.target)) show(false)
      },
      key = (e) => {
        if (e.key === 'Escape') {
          show(false)
          a.focus()
        }
      }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', key)
    window.addEventListener('resize', position)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', key)
      window.removeEventListener('resize', position)
    }
  }, [open, rows.length])
  if (!rows.length) return null
  async function change(profile, s) {
    if (busy) return
    work(true)
    error('')
    try {
      await bridge.request(s ? 'services/stop' : 'services/start', {
        sessionId: id,
        ...(s ? { instanceId: s.id } : { profileId: profile.id, revision: value.revision }),
      })
    } catch (e) {
      error(e.message)
    } finally {
      work(false)
    }
  }
  return (
    <>
      <button
        type="button"
        ref={anchor}
        className="neo-icon neo-lsp-indicator"
        aria-label="語言服務狀態"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="語言服務（LSP）"
        onClick={() => show((v) => !v)}
      >
        <Code2 size={16} />
        <i data-ready={instances.some((s) => s.state === 'ready')} />
      </button>
      {open &&
        createPortal(
          <section
            ref={panel}
            role="dialog"
            aria-label="語言服務狀態"
            className="ih-menu-surface neo-lsp-popover"
          >
            <strong>語言服務</strong>
            {rows.map((p) => {
              const s = instances.find((s) => s.profileId === p.id)
              return (
                <div key={p.id}>
                  <span>
                    {p.label}
                    <small>
                      {s ? (names[s.state] ?? s.state) : '尚未啟動'}
                      {s?.diagnostics ? ' · ' + s.diagnostics + ' 項診斷' : ''}
                    </small>
                  </span>
                  <button
                    type="button"
                    disabled={busy || s?.state === 'stopping'}
                    onClick={() => change(p, s)}
                  >
                    {s ? '停止' : '啟動'}
                  </button>
                </div>
              )
            })}
            {issue && <p role="alert">{issue}</p>}
            <footer>
              <button
                type="button"
                onClick={() => {
                  show(false)
                  inspect()
                }}
              >
                查看診斷與定義
              </button>
              <button
                type="button"
                onClick={() => {
                  show(false)
                  manage()
                }}
              >
                管理語言服務
              </button>
            </footer>
          </section>,
          document.body,
        )}
    </>
  )
}
