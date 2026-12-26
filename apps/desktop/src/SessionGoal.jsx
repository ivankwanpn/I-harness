import React from 'react'
import { X } from 'lucide-react'
import { GoalSources } from './GoalSources.jsx'
import { GoalProof } from './GoalProof.jsx'
import { GoalIcon } from './GoalV3Dock.jsx'
import { uiText } from './ui-language.mjs'

// The original run owns its evidence. Open it only on an explicit /goal
// lookup, using the same source and job readers as the conversation.
export function SessionGoal({
  bridge, sessionId, goal, run, label, reason, scope, conflict, dismiss, openSource, openJob, children,
}) {
  return (
    <section className="neo-goal-details" aria-label={uiText('目標詳情')} data-empty={!goal || undefined}>
      <header>
        <strong>{uiText(label || '尚未設定目標')}</strong>
        <GoalIcon icon={X} label={uiText('關閉')} onClick={dismiss} autoFocus />
      </header>
      {conflict && <p role="alert">{uiText('已有未完成的目標。請先修改或清除目前的目標。')}</p>}
      {goal ? (
        <>
          {reason && <p className="neo-goal-v3-reason" dir="auto">{reason}</p>}
          <p dir="auto">{goal.objective}</p>
          {run?.round > 0 && (
            <>
              <span className="neo-goal-v3-progress">{uiText('第 {round} 輪', { round: run.round })}</span>
              <GoalSources key={sessionId + ' ' + run.runId} bridge={bridge} sessionId={sessionId} run={run}
                openSource={source => openSource?.(source)} />
            </>
          )}
          {goal.completion && (
            <details className="neo-goal-proof">
              <summary>{uiText('查看完成依據')}</summary>
              {run?.completion?.facts && goal.completion.actor === 'host' ? (
                <>
                  <small>{uiText('由')} {run.anchor.selection.model} {uiText('另一次唯讀請求核對，主機已比對來源。')}</small>
                  <GoalProof facts={run.completion.facts} openSource={source => openSource?.(source)}
                    openJob={job => openJob?.(job)} />
                </>
              ) : (
                <ul>
                  {goal.completion.evidence.map((v, i) => <li key={i}>{v}</li>)}
                </ul>
              )}
            </details>
          )}
          {scope && <small>{uiText('本次範圍 ·')} {uiText(scope)}</small>}
        </>
      ) : <p className="neo-goal-v3-reason">{uiText('在輸入框輸入 /goal 和目標內容，送出後就會開始。')}</p>}
      {children}
    </section>
  )
}
