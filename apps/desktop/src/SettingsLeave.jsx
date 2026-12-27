import React, { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'

const SettingsEdits = createContext(null)

// The form owns its values. Navigation only needs to know whether the form
// has changes or is waiting for an explicit save to finish.
export function useSettingsChanges(dirty, busy = false) {
  const edits = useContext(SettingsEdits)
  const form = useMemo(() => ({ dirty, busy }), [dirty, busy])
  useLayoutEffect(() => edits?.register(form), [edits, form])
  // Saving a provider remounts every editor bound to its old revision.
  // Only sibling drafts need confirmation for that explicit save.
  return save => {
    if (!edits?.block(save, form)) return save()
  }
}

export function useSettingsLeave() {
  return useContext(SettingsEdits)?.block
}

function DiscardDialog({ finish, save }) {
  const dialog = useRef(null)
  const keep = useRef(null)
  const title = React.useId()
  useLayoutEffect(() => {
    const node = dialog.current
    if (node.showModal) node.showModal()
    else node.setAttribute('open', '')
    keep.current.focus()
    return () => node.close?.()
  }, [])
  return (
    <dialog
      className="neo-settings-leave"
      ref={dialog}
      aria-labelledby={title}
      onCancel={event => { event.preventDefault(); finish(false) }}
      onKeyDown={event => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        event.preventDefault()
        if (!event.nativeEvent.isComposing && event.keyCode !== 229) finish(false)
      }}
    >
      <h3 id={title}>{save ? '儲存此項會捨棄同一連線的其他未儲存變更，要繼續嗎？' : '要捨棄尚未儲存的設定嗎？'}</h3>
      <div>
        <button type="button" ref={keep} onClick={() => finish(false)}>繼續編輯</button>
        <button type="button" onClick={() => {
          // Restore native focus before the destination tries to take it.
          dialog.current.close?.()
          finish(true)
        }}>{save ? '捨棄其他變更並儲存' : '捨棄變更並離開'}</button>
      </div>
    </dialog>
  )
}

export function SettingsLeave({ leaveRef, children }) {
  const [notice, show] = useState(null)
  const edits = useMemo(() => {
    const forms = new Set()
    const saving = () => [...forms].some(form => form.busy)
    let pending, leaving = false
    return {
      register(form) {
        forms.add(form)
        return () => {
          forms.delete(form)
          if (pending?.owner === form) {
            pending = undefined
            show(null)
          }
          if (form.busy && !saving()) show(current => current === 'saving' ? null : current)
        }
      },
      block(action, owner) {
        if (leaving) return false
        if (pending) return true
        if (saving()) show('saving')
        else if ([...forms].some(form => form !== owner && form.dirty)) {
          pending = { action, owner }
          show(owner ? 'save' : 'discard')
        } else return false
        return true
      },
      finish(discard) {
        const action = pending?.action
        pending = undefined
        show(null)
        if (!discard || !action) return
        if (saving()) return show('saving')
        // A settings link can forward to the workbench's own leave guard.
        leaving = true
        try { action() } finally { leaving = false }
      },
    }
  }, [])
  useLayoutEffect(() => {
    if (!leaveRef) return
    leaveRef.current = edits.block
    return () => { if (leaveRef.current === edits.block) leaveRef.current = null }
  }, [leaveRef, edits])
  return (
    <SettingsEdits.Provider value={edits}>
      {children}
      {(notice === 'discard' || notice === 'save') && <DiscardDialog finish={edits.finish} save={notice === 'save'} />}
      {notice === 'saving' && <div role="status" className="neo-settings-saving">正在儲存設定，請稍後再切換。</div>}
    </SettingsEdits.Provider>
  )
}
