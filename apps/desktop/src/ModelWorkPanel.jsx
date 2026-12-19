import React, { useId, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Users, X } from 'lucide-react'
import { uiText, useLanguage } from './ui-language.mjs'
import { PtcModeControl } from './PtcModeControl.jsx'
import { TeamModeControl } from './TeamModeControl.jsx'
import { TeamBoardControl } from './TeamBoardControl.jsx'

// Human-facing capability controls for model work. The toolbar toggle opens
// this floating panel in the same Neo surface style as the workbench tools menu.
export function ModelWorkPanel({ open, onOpenChange, bridge, sessionId, view, disabled = false }) {
  useLanguage()
  const trigger = useRef(null)
  const panel = useRef(null)
  const title = useId()
  const panelId = useId()
  const change = useRef(onOpenChange)
  change.current = onOpenChange

  useLayoutEffect(() => {
    if (!open) return
    const el = panel.current,
      anchor = trigger.current
    if (!el || !anchor) return
    function position() {
      const r = anchor.getBoundingClientRect()
      el.style.left = Math.max(8, Math.min(r.right - el.offsetWidth, innerWidth - el.offsetWidth - 8)) + 'px'
      el.style.top = Math.max(8, r.bottom + 7) + 'px'
      el.style.maxHeight = Math.max(0, innerHeight - r.bottom - 14) + 'px'
    }
    position()
    el.querySelector('button:not(:disabled)')?.focus({ preventScroll: true })
    const outside = (e) => {
      if (!el.contains(e.target) && !anchor.contains(e.target)) change.current(false)
    }
    document.addEventListener('pointerdown', outside)
    window.addEventListener('resize', position)
    return () => {
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('resize', position)
    }
  }, [open])

  function closeAndReturn() {
    change.current(false)
    trigger.current?.focus()
  }

  return (
    <>
      <button
        ref={trigger}
        className="neo-icon"
        type="button"
        aria-label={uiText('模型工作能力')}
        title={uiText('模型工作能力')}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        disabled={disabled}
        onClick={() => change.current(!open)}
      >
        <Users size={16} aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <div
            ref={panel}
            id={panelId}
            className="ih-menu-surface neo-tools-menu neo-model-work-panel"
            role="dialog"
            aria-labelledby={title}
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return
              e.preventDefault()
              closeAndReturn()
            }}
            onBlur={(e) => {
              if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget) && e.relatedTarget !== trigger.current)
                change.current(false)
            }}
          >
            <header>
              <strong id={title}>{uiText('模型工作能力')}</strong>
              <button
                type="button"
                className="neo-icon"
                aria-label={uiText('關閉模型工作能力面板')}
                title={uiText('關閉模型工作能力面板')}
                onClick={closeAndReturn}
              >
                <X size={16} />
              </button>
            </header>
            <div className="neo-model-work-panel-body">
              <TeamModeControl bridge={bridge} sessionId={sessionId} view={view} />
              <PtcModeControl bridge={bridge} sessionId={sessionId} view={view} />
              <TeamBoardControl compact bridge={bridge} sessionId={sessionId} view={view} />
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}
