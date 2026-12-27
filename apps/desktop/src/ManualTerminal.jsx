import React, { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { GitCommands } from './GitCommands.jsx'
import { TerminalBar } from './TerminalBar.jsx'
import { SelectionButton, SelectionDraft } from './selection-draft.jsx'
import { uiText } from './ui-language.mjs'
import '@xterm/xterm/css/xterm.css'

function TerminalSelection({ terminal, sessionId, id }) {
  const draft = useContext(SelectionDraft)
  const [selection, setSelection] = useState()
  const coordinates = () => JSON.stringify(terminal.getSelectionPosition())
  useLayoutEffect(() => {
    setSelection(undefined)
    if (!draft || draft.sessionId !== sessionId) return
    const change = terminal.onSelectionChange(() => {
      const text = terminal.getSelection()
      setSelection(text.trim() ? { text, at: coordinates() } : undefined)
    })
    return () => change.dispose()
  }, [terminal, sessionId, id, draft?.owner])
  if (!selection || !draft || draft.sessionId !== sessionId) return null
  const add = () => {
    // Output or resizing may have changed the rows since the selection.
    if (coordinates() !== selection.at || terminal.getSelection() !== selection.text ||
        draft.append(uiText('手動終端機 · {id}', { id }), selection.text)) setSelection(undefined)
  }
  return <SelectionButton disabled={draft.disabled} add={add} />
}

export function ManualTerminal({ bridge, sessionId, id, restart }) {
  const mount = useRef(null),
    paste = useRef(null),
    restoreFocus = useRef(false),
    [status, setStatus] = useState({}),
    [retry, setRetry] = useState(0)
  useEffect(() => {
    const box = mount.current,
      watch = crypto.randomUUID()
    const initial = document.activeElement
    const tab = box.closest('[role="tabpanel"]')?.getAttribute('aria-labelledby')
    const takeFocus = (tab && initial === document.getElementById(tab)) ||
      (initial === document.body && (!retry || restoreFocus.current))
    const css = getComputedStyle(box)
    const terminal = new Terminal({
      fontFamily: 'Consolas, monospace',
      fontSize: 13,
      scrollback: 4000,
      allowProposedApi: false,
      cursorBlink: true,
      theme: {
        background: css.getPropertyValue('--ih-bg').trim() || '#181818',
        foreground: css.getPropertyValue('--ih-text').trim() || '#ededed',
      },
    })
    const fit = new FitAddon()
    const search = new SearchAddon()
    terminal.loadAddon(fit)
    terminal.loadAddon(search)
    terminal.open(box)
    let alive = true,
      ready = false,
      ended = false,
      offset = 0,
      painted = 0,
      buffer = [],
      frame = 0
    setStatus({})
    const request = (kind, args = {}) => bridge.request('terminal/' + kind, { sessionId, id, watch, ...args })
    const report = (err) => {
      if (alive) setStatus((s) => ({ ...s, error: err.message }))
    }
    const acknowledge = (end) => {
      if (alive) void request('ack', { end }).catch(report)
    }
    function accept(event) {
      if (event.type === 'terminal/resync' || (event.type === 'terminal/data' && event.from > offset)) {
        ready = false
        restoreFocus.current = box.contains(document.activeElement)
        setStatus((s) => ({ ...s, recovering: true }))
        terminal.write('', () => {
          if (alive) setRetry((n) => n + 1)
        })
        return
      }
      if (event.type === 'terminal/exit') {
        ended = true
        setStatus((s) => ({ ...s, exitCode: event.exitCode, exited: true }))
        return
      }
      if (event.end <= offset) {
        if (event.end <= painted) acknowledge(event.end)
        return
      }
      terminal.write(event.data.slice(offset - event.from), () => {
        if (!alive) return
        painted = event.end
        acknowledge(painted)
      })
      offset = event.end
    }
    const off = bridge.onEvent((event) => {
      if (
        !alive ||
        event.sessionId !== sessionId ||
        event.id !== id ||
        event.watch !== watch ||
        !['terminal/data', 'terminal/exit', 'terminal/resync'].includes(event.type)
      )
        return
      if (ready) accept(event)
      else buffer.push(event)
    })
    function resize() {
      if (frame || !alive || !ready || ended) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (!box.clientWidth || !box.clientHeight) return
        const size = fit.proposeDimensions()
        if (
          !alive ||
          !size ||
          !size.cols ||
          !size.rows ||
          (size.cols === terminal.cols && size.rows === terminal.rows)
        )
          return
        terminal.resize(size.cols, size.rows)
        void request('resize', size).catch(report)
      })
    }
    const observer = new ResizeObserver(resize)
    observer.observe(box)
    const input = terminal.onData((data) => {
      if (alive && ready && !ended) void request('input', { data }).catch(report)
    })
    paste.current = (command) => {
      if (!alive || !ready || ended || /[\r\n]/.test(command)) return
      terminal.paste(command)
      terminal.focus()
    }
    void request('attach')
      .then((snapshot) => {
        if (!alive) return
        terminal.resize(snapshot.cols, snapshot.rows)
        terminal.write(snapshot.screen, () => {
          if (!alive) return
          ready = true
          offset = snapshot.end
          painted = offset
          acknowledge(painted)
          ended = snapshot.exited
          setStatus({
            terminal, search, sessionId, id,
            pid: snapshot.pid,
            cwd: snapshot.cwd,
            exited: ended,
            exitCode: snapshot.exitCode,
            recovered: retry > 0,
          })
          for (const event of buffer) accept(event)
          buffer = []
          resize()
          // A late attach must not take focus from another tab or editor.
          if (takeFocus && ready && !ended && document.activeElement === initial) terminal.focus()
        })
      })
      .catch(report)
    return () => {
      alive = false
      paste.current = null
      off()
      observer.disconnect()
      cancelAnimationFrame(frame)
      input.dispose()
      terminal.dispose()
      void request('detach').catch(() => {})
    }
  }, [bridge, sessionId, id, retry])
  return (
    <div className="neo-manual-terminal">
      {status.terminal && status.sessionId === sessionId && status.id === id && !status.recovering && (
        <TerminalBar terminal={status.terminal} search={status.search}>
          <div className="neo-terminal-location" title={status.cwd}>
            本機終端機 · 實體工作區 · {status.cwd}
          </div>
          <TerminalSelection terminal={status.terminal} sessionId={sessionId} id={id} />
          {!status.exited && !status.error && (
            <GitCommands insert={(command) => paste.current?.(command)} />
          )}
        </TerminalBar>
      )}
      <div className="neo-terminal-emulator" ref={mount} aria-label="互動式終端機" />
      {status.exited && (
        <p role="status">終端機已結束{Number.isInteger(status.exitCode) ? ' · ' + status.exitCode : ''}。</p>
      )}
      {status.error && <p role="alert">{status.error}</p>}
      {status.recovering && <p role="status">正在從原終端機還原畫面…</p>}
      {status.recovered && !status.recovering && (
        <p role="status" className="neo-terminal-recovered">
          已從同一個終端機的畫面快照恢復。
        </p>
      )}
      {(status.exited || status.error) && (
        <button type="button" className="neo-action" onClick={restart}>
          開啟新終端機
        </button>
      )}
    </div>
  )
}
