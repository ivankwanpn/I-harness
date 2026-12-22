import React, { useEffect, useState } from 'react'
import { CircleAlert, Clock3, RefreshCw } from 'lucide-react'
import { failureExplanation } from './failure-message.mjs'
import { uiText, useLanguage } from './ui-language.mjs'
import './retry-progress.css'

function reason(code) {
  switch (code) {
    case 'RATE_LIMIT': return uiText('請求頻率受限')
    case 'CAPACITY': return uiText('模型已達容量上限')
    case 'TIMEOUT': return uiText('模型回應逾時')
    case 'TRANSPORT': return uiText('模型連線中斷')
    case 'SERVER': return uiText('模型服務暫時出錯')
    case 'EMPTY_RESPONSE': return uiText('模型回覆為空')
    default: return uiText(failureExplanation(code) ?? '操作未完成。')
  }
}

// Only the host can start another attempt. At zero, wait for its next notice.
function Countdown({ deadline }) {
  const [seconds, setSeconds] = useState(() => Math.max(0, Math.ceil((deadline - Date.now()) / 1000)))
  useEffect(() => {
    let timer
    function tick() {
      const left = Math.max(0, deadline - Date.now())
      setSeconds(Math.ceil(left / 1000))
      if (left > 0) timer = setTimeout(tick, left % 1000 || 1000)
    }
    tick()
    return () => clearTimeout(timer)
  }, [deadline])
  return <span role="timer">{uiText('剩餘 {seconds} 秒', { seconds })}</span>
}

function retryCount({ phase, retriesUsed, maxRetries }, active) {
  const values = { count: retriesUsed, limit: maxRetries }
  if (!active) return maxRetries == null
    ? uiText('已重試 {count} 次', values)
    : uiText('已重試 {count} / {limit} 次', values)
  // Waiting precedes admission. An in-flight retry has already been counted.
  if (phase === 'waiting') values.count++
  return maxRetries == null
    ? uiText('第 {attempt} 次', { attempt: values.count })
    : uiText('第 {count} / {limit} 次', values)
}

export function RetryProgress({ retry, live, onStop, stopping, offline }) {
  useLanguage()
  if (!retry || retry.phase === 'recovered') return null
  const { inputId, start, step, phase, nextAttemptAt, httpStatus } = retry
  if (live && (live.inputId !== inputId || live.start !== start || (live.step != null && live.step !== step)))
    return null

  const active = live && !offline && (phase === 'waiting' || phase === 'attempting')
  const label = phase === 'failed' ? uiText('請求失敗，已停止重試')
    : phase === 'stopped' ? uiText('已停止重試')
    : !active ? uiText('重試紀錄（僅供檢視）')
    : phase === 'waiting' ? uiText('等候重試') : uiText('模型服務重試中')
  const Icon = phase === 'failed' ? CircleAlert : active && phase === 'attempting' ? RefreshCw : Clock3
  const deadline = nextAttemptAt == null ? null : new Date(nextAttemptAt)
  const showTime = phase !== 'attempting' && Number.isFinite(deadline?.getTime())
  return (
    <div className="neo-retry-progress" data-phase={phase}>
      <div className="neo-retry-details">
        <span role="status">
          <Icon size={14} aria-hidden="true" />
          <strong>{label}</strong>
          <span>{retryCount(retry, active)}</span>
        </span>
        <span>{reason(retry.code)}{httpStatus && ' · HTTP ' + httpStatus}</span>
        {showTime && (
          <time dateTime={deadline.toISOString()}>
            {uiText('最早可重試時間 {time}', {
              time: deadline.toLocaleString(undefined, {
                dateStyle: deadline.toDateString() === new Date().toDateString() ? undefined : 'short',
                timeStyle: 'medium',
              }),
            })}
          </time>
        )}
        {active && !stopping && showTime && <Countdown key={nextAttemptAt} deadline={nextAttemptAt} />}
      </div>
      {active && onStop && (
        <button type="button" className="neo-stop-link" disabled={stopping} onClick={() => onStop(inputId)}>
          {stopping ? uiText('正在停止…') : uiText('停止重試')}
        </button>
      )}
    </div>
  )
}
