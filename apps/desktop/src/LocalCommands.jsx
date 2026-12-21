import React, { useEffect, useState } from 'react'
import { SquareTerminal } from 'lucide-react'
import { runningCommand, shellAnchor, shellTab } from './command-activity.mjs'
import { uiText, useLanguage } from './ui-language.mjs'

const status = {
  running: '執行中', stopping: '正在停止', stopped: '已停止', cancelled: '已取消',
  completed: '已完成', failed: '失敗', 'timed-out': '等待逾時',
}
const label = job => uiText(Object.hasOwn(status, job.status) ? status[job.status] : '結果待確認')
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

export function LocalCommandRows({ commands, birth, show }) {
  useLanguage()
  return commands.map(job => {
    const key = shellTab(birth, job.id)
    return (
      <button key={job.id} type="button" disabled={!key} onClick={() => show(key)}
        title={[job.command, label(job), job.id.slice(-6)].filter(Boolean).join(' · ')}>
        <SquareTerminal size={14} aria-hidden="true" />
        <span dir="auto">{job.command || uiText('本機命令')}</span>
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
  const [detail, setDetail] = useState()
  const [error, setError] = useState(false)
  const { sessionId, birth, selectionVersion } = view
  const live = job && runningCommand(job)
  const id = job?.id
  const owned = job?.owned
  // The command owner notifies all lifecycle changes. Only the visible detail
  // page samples the bounded output tails, with at most one read in flight.
  useEffect(() => {
    if (!id || !owned || covered) return
    let timer, disposed = false
    async function refresh() {
      try {
        const next = await bridge.request('local-command/details', { sessionId, birth, selectionVersion, id })
        if (disposed) return
        if (next?.id !== id) throw Error('missing')
        setDetail(next)
        setError(false)
        if (live && next.running) timer = setTimeout(refresh, 1500)
      } catch {
        if (!disposed) setError(true)
      }
    }
    void refresh()
    return () => { disposed = true; clearTimeout(timer) }
  }, [bridge, sessionId, birth, selectionVersion, id, live, owned, covered])
  if (!job) return <p className="neo-agent-hint">{uiText('找不到這筆背景命令。')}</p>
  const output = owned && detail?.id === job.id ? detail : null
  return (
    <section className="neo-side-content neo-shell-detail">
      <h3>{uiText('背景命令')} · {job.id.slice(-6)}</h3>
      <p role="status">{label(job)}<Elapsed job={job} />
        {job.exitCode != null && ' · ' + uiText('退出碼 {code}', { code: job.exitCode })}
      </p>
      {job.command && <pre>{job.command}</pre>}
      {job.status === 'unconfirmed' && <p>{uiText('無法確認這筆命令是否仍在執行。')}</p>}
      {!owned && <p>{uiText('目前只有保存的紀錄，無法取得即時輸出。')}</p>}
      {owned && error && <p role="alert">{uiText('暫時無法讀取命令輸出。')}</p>}
      {output && <>
        <h4>{uiText('最近的標準輸出')}</h4>
        <pre>{output.stdout.tail || uiText('沒有輸出')}</pre>
        <h4>{uiText('最近的標準錯誤')}</h4>
        <pre>{output.stderr.tail || uiText('沒有輸出')}</pre>
      </>}
    </section>
  )
}
