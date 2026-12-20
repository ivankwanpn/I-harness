import { createContext } from 'react'

export const ComposerDrag = createContext(null)

// Internal rows don't need to leave the renderer. Chromium on Windows can
// deliver dragenter then dragend with no dragover/drop on a fast gesture.
// Capture the pointer instead and hit-test the real release position.
export function beginReferenceGesture(event, target, label, highlight, drop) {
  if (!target || event.button !== 0 || event.isPrimary === false || event.pointerType === 'touch') return
  const { currentTarget: origin, pointerId, clientX, clientY } = event
  const doc = origin.ownerDocument
  const win = doc.defaultView
  let preview,
    finished = false
  const stopClick = (e) => {
    if (!origin.contains(e.target)) return
    e.preventDefault()
    e.stopPropagation()
  }
  function cancel() {
    if (finished) return
    finished = true
    win.removeEventListener('pointermove', move, true)
    win.removeEventListener('pointerup', release, true)
    win.removeEventListener('pointercancel', cancel, true)
    win.removeEventListener('blur', cancel)
    win.removeEventListener('keydown', escape, true)
    origin.removeEventListener('lostpointercapture', cancel)
    if (origin.hasPointerCapture?.(pointerId)) origin.releasePointerCapture(pointerId)
    if (preview) {
      preview.remove()
      highlight(false)
      // A captured release is often followed by a click on the source button.
      win.setTimeout(() => doc.removeEventListener('click', stopClick, true), 0)
    }
  }
  function escape(e) {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      cancel()
    }
  }
  function moving(e) {
    return Math.hypot(e.clientX - clientX, e.clientY - clientY) >= 5
  }
  function inside(e) {
    if (!target.isConnected) return false
    const front = doc.elementFromPoint(e.clientX, e.clientY)
    if (target.contains(front)) return true
    // The narrow drawer's dismiss layer covers the still visible editor.
    // A modal or another tool must never be treated as a drop destination.
    if (!front?.classList?.contains('neo-nav-backdrop')) return false
    const rect = target.getBoundingClientRect()
    return (
      e.clientX >= rect.left && e.clientX < rect.right && e.clientY >= rect.top && e.clientY < rect.bottom
    )
  }
  function move(e) {
    if (e.pointerId !== pointerId) return
    if (!(e.buttons & 1) || !origin.isConnected) return cancel()
    if (!preview) {
      if (!moving(e)) return
      preview = doc.createElement('div')
      preview.className = 'neo-reference-ghost'
      preview.textContent = label
      preview.setAttribute('aria-hidden', 'true')
      doc.body.appendChild(preview)
      doc.addEventListener('click', stopClick, true)
      if (origin.setPointerCapture) {
        try {
          origin.setPointerCapture(pointerId)
          origin.addEventListener('lostpointercapture', cancel)
        } catch {
          // The release may already be queued. Window listeners still apply.
        }
      }
    }
    preview.style.left =
      Math.max(4, Math.min(e.clientX + 12, win.innerWidth - preview.offsetWidth - 6)) + 'px'
    preview.style.top = Math.max(4, e.clientY - 35) + 'px'
    highlight(inside(e))
  }
  function release(e) {
    if (e.pointerId !== pointerId) return
    const apply = e.button === 0 && (preview || moving(e)) && origin.isConnected && inside(e)
    cancel()
    if (apply) {
      e.preventDefault()
      drop()
    }
  }
  win.addEventListener('pointermove', move, true)
  win.addEventListener('pointerup', release, true)
  win.addEventListener('pointercancel', cancel, true)
  win.addEventListener('blur', cancel)
  win.addEventListener('keydown', escape, true)
  return cancel
}
