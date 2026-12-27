import React, { memo, useEffect, useState } from 'react'
import { ListChecks } from 'lucide-react'
import { uiText, useLanguage } from './ui-language.mjs'
import './turn-status.css'

// The clock is a display of elapsed wall time. It cannot prove progress or
// authorize another request. Hidden windows need no ticks.
const Elapsed = memo(function Elapsed({ startedAt }) {
  useLanguage()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    let timer
    function update() {
      clearInterval(timer)
      if (document.visibilityState === 'hidden') return
      setNow(Date.now())
      timer = setInterval(() => setNow(Date.now()), 1000)
    }
    document.addEventListener('visibilitychange', update)
    update()
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
    }
  }, [startedAt])
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, '0')
  const time = (hours ? hours + ':' : '') + minutes + ':' + String(seconds % 60).padStart(2, '0')
  const label = uiText('本回合經過 {time}', { time })
  return <span className="neo-turn-elapsed" role="timer" aria-live="off" aria-label={label} title={label}>{time}</span>
})

export function TurnElapsed({ live }) {
  return Number.isSafeInteger(live?.startedAt) && live.startedAt >= 0
    ? <Elapsed key={live.startedAt} startedAt={live.startedAt} /> : null
}

const outcomes = new Set(['turn/start', 'turn/end', 'turn/stopped', 'turn/interrupted', 'turn/failed'])

export function RemainingWork({ view, progress }) {
  if (!view?.birth || view.live || view.unconfirmed || view.gap || view.approval || view.question ||
      !(progress.agentCount || progress.jobCount)) return null
  const last = view.records?.findLast(row => outcomes.has(row.fact.type))?.fact.type
  if (!last || last === 'turn/start') return null
  const tasks = [
    progress.agentCount && uiText('{count} 個子代理', { count: progress.agentCount }),
    progress.jobCount && uiText('{count} 項背景工作', { count: progress.jobCount }),
  ].filter(Boolean).join(' · ')
  const label = last === 'turn/stopped' ? uiText('主回合已停止，仍有 {tasks}', { tasks })
    : uiText('主回合已結束，仍有 {tasks}', { tasks })
  return (
    <button type="button" className="neo-remaining-work" title={uiText('切換會話進度')}
      aria-controls="neo-session-progress" aria-expanded={progress.visible}
      onClick={() => progress.trigger.current?.click()}>
      <ListChecks size={14} aria-hidden="true" />
      {label}
    </button>
  )
}
