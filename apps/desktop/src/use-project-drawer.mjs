import { useCallback, useEffect, useRef, useState } from 'react'

export function useProjectDrawer(covered) {
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 880px)').matches)
  const [pinned, setPinned] = useState(() => {
    try {
      return localStorage.getItem('neo-nav-pinned') !== 'false'
    } catch {
      return true
    }
  })
  const [temporary, setTemporary] = useState(false)
  const home = useRef(null),
    panel = useRef(null),
    openTimer = useRef(),
    closeTimer = useRef()
  const docked = !narrow && pinned
  const visible = docked || temporary
  const cancelTimers = useCallback(() => {
    clearTimeout(openTimer.current)
    clearTimeout(closeTimer.current)
  }, [])
  const close = useCallback(() => {
    cancelTimers()
    setTemporary(false)
  }, [cancelTimers])
  useEffect(() => {
    const media = matchMedia('(max-width: 880px)')
    const onWidth = () => {
      close()
      setNarrow(media.matches)
    }
    media.addEventListener('change', onWidth)
    return () => {
      media.removeEventListener('change', onWidth)
      cancelTimers()
    }
  }, [close, cancelTimers])
  useEffect(() => {
    if (covered) close()
  }, [covered, close])
  useEffect(() => {
    if (!temporary || covered) return
    const pointer = (e) => {
      if (
        !panel.current?.contains(e.target) &&
        !home.current?.contains(e.target) &&
        !e.target.closest?.('.neo-row-menu, dialog, [role="dialog"]')
      )
        close()
    }
    const escape = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      close()
      home.current?.focus()
    }
    document.addEventListener('pointerdown', pointer, true)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', pointer, true)
      document.removeEventListener('keydown', escape)
    }
  }, [temporary, covered, close])
  const focusSearch = () =>
    requestAnimationFrame(() => panel.current?.querySelector('input[type=search]')?.focus())
  const toggle = () => {
    cancelTimers()
    if (narrow) {
      setTemporary(!temporary)
      if (!temporary) focusSearch()
      return
    }
    setTemporary(false)
    setPinned(!pinned)
    try {
      localStorage.setItem('neo-nav-pinned', String(!pinned))
    } catch {}
  }
  return {
    visible,
    docked,
    temporary,
    narrow,
    home,
    panel,
    close,
    toggle,
    enterHome(e) {
      cancelTimers()
      if (!covered && !docked && !narrow && e.pointerType === 'mouse')
        openTimer.current = setTimeout(() => setTemporary(true), 180)
    },
    enterPanel() {
      clearTimeout(closeTimer.current)
    },
    leave() {
      cancelTimers()
      if (covered || docked || narrow) return
      closeTimer.current = setTimeout(() => {
        if (
          !panel.current?.contains(document.activeElement) &&
          !document.activeElement?.closest?.('.neo-row-menu, dialog, [role="dialog"]')
        )
          setTemporary(false)
      }, 160)
    },
  }
}
