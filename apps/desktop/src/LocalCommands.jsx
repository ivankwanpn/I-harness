import React, { useEffect, useState } from 'react'
import { SquareTerminal } from 'lucide-react'
import { runningCommand, shellAnchor, shellTab } from './command-activity.mjs'
import { uiText, useLanguage } from './ui-language.mjs'
import { SelectionRegion } from './selection-draft.jsx'

const status = {
  running: '執行中', stopping: '正在停止', stopped: '已停止', cancelled: '已取消',
  completed: '已完成', failed: '失敗', 'timed-out': '等待逾時',
}
const label = job => uiText(Object.hasOwn(status, job.status) ? status[job.status] : '結果未知')
// Strip repetitive PowerShell setup prologues (preference flags, env vars, and
// leading Set-Location) only when a real follow-up command remains, keeping
// the complete raw command untouched in the button tooltip.
const psPrefStmt =
  /^(?:\$(?:ErrorActionPreference|ProgressPreference|InformationPreference|PSNativeCommandUseErrorActionPreference|OutputEncoding)|\[(?:System\.)?Console\]::OutputEncoding)\s*=\s*(?:'[^']*'|"[^"]*"|\$[A-Za-z]+|\[[^\]]+\]::[A-Za-z0-9_.()]+|\d+)$/i
const psEnvStmt = /^\$env:[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:'[^']*'|"[^"]*"|[^;\r\n]+)$/i
const psLocationStmt =
  /^(?:Set-Location|Push-Location|cd)\s+(?:-(?:LiteralPath|Path)\s+)?(?:'[^']*'|"[^"]*"|[^\s;\r\n]+)$/i

function splitTopLevelStatements(text) {
  const parts = []
  let start = 0
  let quote = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === quote && text[i - 1] !== '`') quote = null
    } else if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === ';' || ch === '\n') {
      parts.push({ text: text.slice(start, i), end: i + 1 })
      start = i + 1
    }
  }
  return { parts, restOffset: start }
}

const isSetupStmt = (stmt) =>
  !stmt || psPrefStmt.test(stmt) || psEnvStmt.test(stmt) || psLocationStmt.test(stmt)

export function displayCommand(command) {
  if (typeof command !== 'string') return ''
  const trimmed = command.trim()
  if (!trimmed) return ''
  const { parts } = splitTopLevelStatements(trimmed)
  if (!parts.length) return trimmed
  let cut = 0
  for (const part of parts) {
    if (isSetupStmt(part.text.trim())) {
      cut = part.end
    } else {
      break
    }
  }
  const remainder = trimmed.slice(cut).trim()
  return remainder.length >= 2 && !isSetupStmt(remainder) && !/^[|>&})]/.test(remainder)
    ? remainder
    : trimmed
}
function Elapsed({ job }) {
  const [now, setNow] = useState(Date.now)
  const live = runningCommand(job)
  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [live])
  const ms = live ? now - job.startedAt : job.durationMs
  if (!Number.isFinite(ms)) return null
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return <> · {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</>
}

// The progress panel and the sidebar can be visible together. Share one
// read-only request per visible selection, with at most one read in flight.
const polls = new WeakMap()
function watchRecovered(bridge, key, query, receive) {
  let groups = polls.get(bridge)
  if (!groups) polls.set(bridge, groups = new Map())
  let group = groups.get(key)
  if (!group) {
    const listeners = new Set()
    let timer, pending = false
    function schedule() {
      clearTimeout(timer)
      if (listeners.size && !pending && document.visibilityState !== 'hidden')
        timer = setTimeout(refresh, 3000)
    }
    async function refresh() {
      if (!listeners.size || document.visibilityState === 'hidden') return
      pending = true
      let rows
      try { rows = await bridge.request('local-command/list', query) }
      catch { /* An unavailable identity must no longer be shown as running. */ }
      pending = false
      for (const listener of listeners) listener(Array.isArray(rows) ? rows : [])
      schedule()
    }
    group = { listeners, schedule, dispose() {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', schedule)
      groups.delete(key)
    } }
    document.addEventListener('visibilitychange', schedule)
    groups.set(key, group)
  }
  group.listeners.add(receive)
  if (group.listeners.size === 1) group.schedule()
  return () => {
    group.listeners.delete(receive)
    if (!group.listeners.size) group.dispose()
  }
}

export function LocalCommandRows({ commands, birth, show, bridge, view, visible }) {
  useLanguage()
  const { sessionId, selectionVersion } = view ?? {}
  const key = JSON.stringify([sessionId, birth, selectionVersion])
  const [latest, remember] = useState()
  const observations = latest?.key === key ? latest.rows : null
  const rows = commands.map(job =>
    job.recovered && runningCommand(job) && observations?.has(job.id)
      ? { ...job, ...observations.get(job.id) } : job)
  const watching = rows.filter(job => job.recovered && runningCommand(job)).map(job => job.id).join(',')
  useEffect(() => {
    if (!visible || !bridge || !sessionId || !birth || !watching) return
    return watchRecovered(bridge, key, { sessionId, birth, selectionVersion }, current => {
      const byId = new Map(current.map(job => [job.id, job]))
      remember(previous => {
        const rows = new Map(previous?.key === key ? previous.rows : [])
        for (const id of watching.split(',')) {
          const observed = byId.get(id)
          if (observed && runningCommand(observed)) continue
          rows.set(id, observed ? { status: observed.status, exitCode: observed.exitCode, durationMs: observed.durationMs }
            : { status: 'unconfirmed' })
        }
        return { key, rows }
      })
    })
  }, [bridge, key, sessionId, birth, selectionVersion, visible, watching])
  return rows.map(job => {
    const key = shellTab(birth, job.id)
    return (
      <button key={job.id} type="button" disabled={!key} onClick={() => show(key)}
        title={[job.command, label(job), job.id.slice(-6)].filter(Boolean).join(' · ')}>
        <SquareTerminal size={14} aria-hidden="true" />
        <span dir="auto">{displayCommand(job.command) || uiText('本機命令') + ' · ' + job.id.slice(-6)}</span>
        <small data-state={job.status}>
          {label(job)}{job.status === 'failed' && job.exitCode != null && ' · ' + job.exitCode}
          <Elapsed job={job} />
        </small>
      </button>
    )
  })
}

export function LocalCommandPage({ tab, commands, view, bridge, covered }) {
  useLanguage()
  const anchor = shellAnchor(tab)
  const job = anchor?.birth === view.birth && commands.find(row => row.id === anchor?.id)
  const [sample, setSample] = useState()
  const [error, setError] = useState(false)
  const { sessionId, birth, selectionVersion } = view
  const detail = sample?.sessionId === sessionId && sample?.birth === birth && sample?.selectionVersion === selectionVersion
    ? sample?.detail : undefined
  const live = job && runningCommand(job)
  const id = job?.id
  const owned = job?.owned
  const recovering = job?.recovered && live
  // The command owner notifies all lifecycle changes. Only the visible detail
  // page samples the bounded output tails, with at most one read in flight.
  useEffect(() => {
    if (!id || (!owned && !recovering) || covered) return
    let timer, disposed = false
    async function refresh() {
      try {
        const next = await bridge.request('local-command/details', { sessionId, birth, selectionVersion, id })
        if (disposed) return
        if (next?.id !== id) throw Error('missing')
        setSample({ sessionId, birth, selectionVersion, detail: next })
        setError(false)
        if (live && next.running) timer = setTimeout(refresh, 1500)
      } catch {
        if (!disposed) setError(true)
      }
    }
    void refresh()
    return () => { disposed = true; clearTimeout(timer) }
  }, [bridge, sessionId, birth, selectionVersion, id, live, owned, recovering, covered])
  if (!job) return <p className="neo-agent-hint">{uiText('找不到這筆背景命令。')}</p>
  const output = owned && detail?.id === job.id ? detail : null
  const last = recovering && detail?.id === id && detail.recovered ? detail : null
  const current = recovering && error
    ? { ...job, status: 'unconfirmed' }
    : last ? { ...job, status: last.status, exitCode: last.exitCode, durationMs: last.durationMs } : job
  return (
    <section className="neo-side-content neo-shell-detail">
      <h3>{uiText('背景命令')} · {job.id.slice(-6)}</h3>
      <p role="status">{label(current)}<Elapsed job={current} />
        {current.exitCode != null && ' · ' + uiText('退出碼 {code}', { code: current.exitCode })}
      </p>
      {job.command && <pre>{job.command}</pre>}
      {current.status === 'unconfirmed' && <p>{uiText('無法確認這筆命令是否仍在執行。')}</p>}
      {!owned && <p>{uiText('目前只有保存的紀錄，無法取得即時輸出。')}</p>}
      {owned && error && <p role="alert">{uiText('暫時無法讀取命令輸出。')}</p>}
      {output && ['stdout', 'stderr'].map(stream => {
        const title = stream === 'stdout' ? uiText('最近的標準輸出') : uiText('最近的標準錯誤')
        const tail = output[stream].tail
        return <React.Fragment key={stream}>
          <h4>{title}</h4>
          <SelectionRegion sessionId={sessionId} source={job.id} text={!covered && !error && tail}
            label={() => [title, job.id, label(current)].join(' · ')}>
            <pre tabIndex={0} aria-label={title}>{tail || uiText('沒有輸出')}</pre>
          </SelectionRegion>
        </React.Fragment>
      })}
    </section>
  )
}
