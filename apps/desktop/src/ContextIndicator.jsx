import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { contextIndicatorValue } from './context-reading.mjs'

export { contextIndicatorValue }

export function ContextIndicator({ view, current, click }) {
  const [hover, setHover] = useState(false),
    [focus, setFocus] = useState(false),
    [hidden, hide] = useState(false)
  const button = useRef(null),
    tip = useRef(null),
    id = useId()
  const open = (hover || focus) && !hidden,
    s = contextIndicatorValue(view, current)
  const title = s.waiting
    ? '上下文用量，等待重新量測'
    : s.value === null
      ? '上下文用量，比例未知'
      : '上下文用量' + (s.estimated ? '約 ' : ' ') + s.value + '%'
  const safety = s.safetyValue === null
    ? null
    : '本步安全估算約 ' + s.safetyValue + '% · ' +
      s.safetyInput.toLocaleString() + ' / ' + s.safetyCapacity.toLocaleString() + ' tokens'
  useEffect(() => {
    if (!open) return
    const key = (e) => {
      if (e.key === 'Escape') hide(true)
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [open])
  useLayoutEffect(() => {
    if (!open) return
    const el = tip.current,
      anchor = button.current
    const position = () => {
      const a = anchor.getBoundingClientRect(),
        width = el.offsetWidth
      el.style.left = Math.max(8, Math.min(innerWidth - width - 8, a.left + a.width / 2 - width / 2)) + 'px'
      el.style.top = (a.top - el.offsetHeight >= 8 ? a.top - el.offsetHeight - 6 : a.bottom + 6) + 'px'
    }
    position()
    window.addEventListener('resize', position)
    document.addEventListener('scroll', position, true)
    return () => {
      window.removeEventListener('resize', position)
      document.removeEventListener('scroll', position, true)
    }
  }, [open, title, s.input, s.capacity, s.estimated, s.blocked, safety])
  return (
    <>
      <button
        type="button"
        ref={button}
        className="neo-context-indicator"
        aria-label={title}
        aria-describedby={open ? id : undefined}
        disabled={!view}
        onPointerOver={({ pointerType, currentTarget, relatedTarget }) => {
          // React's pointerenter can depend on a missing pointerout from
          // the previous control. Only entry from outside resets dismissal.
          if (pointerType === 'touch' || (relatedTarget?.nodeType && currentTarget.contains(relatedTarget))) return
          setHover(true)
          hide(false)
        }}
        onPointerLeave={() => setHover(false)}
        onFocus={(e) => {
          setFocus(e.currentTarget.matches(':focus-visible'))
          hide(false)
        }}
        onBlur={() => setFocus(false)}
        onClick={() => {
          hide(true)
          click()
        }}
      >
        <svg aria-hidden="true" viewBox="0 0 20 20">
          <circle className="neo-ring-track" cx="10" cy="10" r="7.5" />
          {s.value != null && s.value > 0 && (
            <circle
              className="neo-ring-fill"
              cx="10"
              cy="10"
              r="7.5"
              pathLength="100"
              strokeDasharray={Math.min(100, s.value) + ' 100'}
              transform="rotate(-90 10 10)"
            />
          )}
        </svg>
      </button>
      {open &&
        createPortal(
          <div ref={tip} role="tooltip" id={id} className="ih-menu-surface neo-context-tip">
            <strong>{title}</strong>
            {!s.waiting && (!s.estimated || !safety) && (
              <>
                <span>
                  {s.input != null
                    ? (s.estimated ? '估計輸入 ' : '最近實報輸入 ') + s.input.toLocaleString() + ' tokens'
                    : '尚無可核對的輸入數量'}
                </span>
                <span>
                  {s.capacity != null
                    ? '可用輸入上限 ' + s.capacity.toLocaleString() + ' tokens'
                    : '模型的輸入容量未知'}
                </span>
              </>
            )}
            {safety && <span>{safety}</span>}
            {s.blocked && <span>這一步的請求未送出</span>}
            <small>點擊開啟上下文</small>
          </div>,
          document.body,
        )}
    </>
  )
}
