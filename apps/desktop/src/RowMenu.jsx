import React, { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { ui } from './ui-language.mjs'

export async function copyMenuText(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    throw new Error(ui('剪貼簿不可用'))
  }
}

export function isMenuKey(event) {
  return !event.defaultPrevented && !event.repeat && !event.isComposing && !event.nativeEvent?.isComposing && event.keyCode !== 229 &&
    !event.ctrlKey && !event.altKey && !event.metaKey &&
    (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
}

function available(anchor) {
  return anchor?.isConnected && anchor.ownerDocument?.defaultView && typeof anchor.focus === 'function' &&
    !anchor.closest('[hidden],[inert],[aria-hidden="true"],:disabled,[aria-disabled="true"]')
}

function focusItem(menu, item) {
  if (!item) return
  item.focus({ preventScroll: true })
  const row = item.getBoundingClientRect(), box = menu.getBoundingClientRect()
  if (row.top < box.top) menu.scrollTop += row.top - box.top
  else if (row.bottom > box.bottom) menu.scrollTop += row.bottom - box.bottom
}

// A pointer opens at its own coordinates. Keyboard and More use the original
// row, which also owns focus restoration even with duplicate visible titles.
export function RowMenu({ menu, dismiss }) {
  const ref = useRef(null)
  const { anchor, point } = menu
  const items = menu.items.filter(Boolean)
  useLayoutEffect(() => {
    const node = ref.current
    if (!available(anchor) || !items.length) {
      dismiss()
      return
    }
    const doc = node.ownerDocument, win = doc.defaultView
    const rect = anchor.getBoundingClientRect()
    const w = node.offsetWidth, h = node.offsetHeight
    const left = point?.x ?? rect.right - w
    const below = point?.y ?? rect.bottom + 3
    const above = (point?.y ?? rect.top) - h - 3
    const top = below + h <= win.innerHeight - 6 || above < 6 ? below : above
    node.style.left = Math.max(6, Math.min(win.innerWidth - w - 6, left)) + 'px'
    node.style.top = Math.max(6, Math.min(win.innerHeight - h - 6, top)) + 'px'
    focusItem(node, node.querySelector('button:enabled') ?? node)
    const away = e => {
      if (!node.contains(e.target) && !anchor.contains(e.target)) dismiss()
    }
    const scroll = e => { if (!node.contains(e.target)) dismiss() }
    const close = () => dismiss()
    const observer = new win.MutationObserver(() => {
      if (!available(anchor)) dismiss()
    })
    observer.observe(doc.body, { subtree: true, childList: true, attributeFilter: ['hidden', 'inert', 'disabled', 'aria-hidden', 'aria-disabled'] })
    doc.addEventListener('pointerdown', away, true)
    doc.addEventListener('focusin', away)
    doc.addEventListener('scroll', scroll, true)
    win.addEventListener('resize', close)
    win.addEventListener('blur', close)
    return () => {
      observer.disconnect()
      doc.removeEventListener('pointerdown', away, true)
      doc.removeEventListener('focusin', away)
      doc.removeEventListener('scroll', scroll, true)
      win.removeEventListener('resize', close)
      win.removeEventListener('blur', close)
    }
  }, [menu])

  function finish(run) {
    if (menu.valid && !menu.valid()) return dismiss()
    dismiss()
    if (!available(anchor)) return
    anchor.focus({ preventScroll: true })
    if (available(anchor)) run?.()
  }
  function handleKey(event) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.stopPropagation()
      if (event.key === 'Escape') event.preventDefault()
      finish()
      return
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) event.target.closest('button:enabled')?.click()
      return
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    const node = ref.current
    const options = [...node.querySelectorAll('button:enabled')]
    if (!options.length) return
    const current = options.indexOf(node.ownerDocument.activeElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? -1 :
      current + (event.key === 'ArrowUp' ? -1 : 1)
    focusItem(node, options.at(next % options.length))
  }
  return createPortal(
    <div ref={ref} className="neo-row-menu ih-menu-surface" role="menu" tabIndex={-1}
      aria-label={menu.label} onKeyDown={handleKey} onContextMenu={e => { e.preventDefault(); e.stopPropagation() }}>
      {items.map(([label, Icon, run, divider], i) => (
        <React.Fragment key={label}>
          {i > 0 && divider && <hr />}
          <button type="button" role="menuitem" tabIndex={-1} className="ih-menu-item"
            disabled={typeof run !== 'function'} onClick={() => finish(run)}>
            {Icon && <Icon size={15} aria-hidden="true" />}
            {ui(label)}
          </button>
        </React.Fragment>
      ))}
    </div>,
    anchor?.ownerDocument?.body ?? document.body,
  )
}
