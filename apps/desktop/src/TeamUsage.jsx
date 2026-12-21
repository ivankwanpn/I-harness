import React, { useEffect, useMemo, useState } from 'react'
import { ChartNoAxesColumn, ChevronDown, RefreshCw } from 'lucide-react'
import { costText } from './UsagePricing.jsx'
import { uiText, useLanguage } from './ui-language.mjs'

const n = value => Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString() : '—'
function amount(usage) {
  if (usage.billing === 'subscription') return uiText('訂閱 · 費用未知')
  if (usage.estimatedCosts?.length) return costText({ costs: usage.estimatedCosts })
  return uiText('未知')
}

function Metrics({ data }) {
  const items = [
    ['輸入', data.knownInputTokens, data.inputReports],
    ['輸出', data.outputTokens, data.outputReports],
    ['快取讀取', data.cacheReadTokens, data.cacheReadReports],
    ['未命中', data.cacheMissTokens, data.cacheMissReports],
    ['快取寫入', data.cacheWriteTokens, data.cacheWriteReports],
  ]
  return (
    <dl className="neo-agent-metrics">
      {items.map(([label, total, reports]) => (
        <div key={label}>
          <dt>{uiText(label)}</dt>
          <dd>{n(total)}
            {reports != null && reports < data.attempts && <small>
              {uiText('{known}/{all} 次有回報', { known: reports, all: data.attempts })}
            </small>}
          </dd>
        </div>
      ))}
      <div><dt>{uiText('估計費用')}</dt><dd>{amount(data)}</dd></div>
    </dl>
  )
}

function Summary({ data }) {
  const label = !data.attempts ? uiText('尚無用量收據') : uiText(data.complete ? '已核對合計' : '已知小計')
  return (
    <span className="neo-usage-fact">
      <span>{label}</span>
      {data.attempts > 0 && <strong>{n(data.knownTotalTokens)} tokens</strong>}
    </span>
  )
}

function TurnContext({ turn }) {
  if (!turn) return null
  return <p>{uiText('模型請求 {attempts} 次。', { attempts: n(turn.attempts) })}
    {uiText('最近一步有 {messages} 則訊息、{tools} 個工具定義。',
      { messages: n(turn.lastMessageCount), tools: n(turn.lastToolCount) })}</p>
}

export function MemberUsage({ usage }) {
  useLanguage()
  if (!usage) return usage === null ? <p className="neo-agent-hint">{uiText('用量收據無法核對')}</p> : null
  return (
    <details className="neo-agent-usage">
      <summary>
        <ChartNoAxesColumn size={15} />
        {uiText('子代理用量')}
        <Summary data={usage} />
        <ChevronDown size={13} />
      </summary>
      <Metrics data={usage} />
      {usage.turnCount > usage.turns.length && <p>{uiText('下方只列最近 20 個回合。')}</p>}
      {usage.turnCount === 1
        ? <TurnContext turn={usage.turns[0]} />
        : <div className="neo-agent-usage-list">
        {usage.turns.map(turn => (
          <details key={turn.number}>
            <summary><ChevronDown size={12} />{uiText('第 {n} 回合', { n: turn.number })}
              <Summary data={turn} />
            </summary>
            <Metrics data={turn} />
            <TurnContext turn={turn} />
          </details>
        ))}
      </div>}
      <p>{uiText('快取已計入輸入。未回報的數字以「—」表示。')}</p>
    </details>
  )
}

export function TeamUsage({ bridge, view, members }) {
  useLanguage()
  const [data, setData] = useState()
  const [revision, refresh] = useState(0)
  const { sessionId, birth } = view
  // No meter or ledger scan when the floating panel alone is open.
  const change = JSON.stringify(members.map(m => [m.id, m.status, m.lastReceipt?.turnId]))
  // Only a successful turn advances completedCount. Keep streamed text and tools out of this trigger.
  const leadRevision = useMemo(() => view.records?.findLast(({ fact }) =>
    ['turn/start', 'turn/end', 'turn/failed', 'turn/stopped', 'turn/interrupted'].includes(fact.type),
  )?.revision, [view.records])
  useEffect(() => {
    let active = true
    setData(undefined)
    void bridge.request('teammates/usage', { sessionId, birth }).then(
      result => {
        if (active) setData(result?.birth === birth && Array.isArray(result.usage?.byAgent) ? result.usage : null)
      },
      () => { if (active) setData(null) },
    )
    return () => { active = false }
  }, [bridge, sessionId, birth, view.completedCount, leadRevision, change, revision])
  return (
    <section className="neo-team-usage" aria-label={uiText('團隊用量')}>
      <header>
        <strong>{uiText('團隊用量')}</strong>
        {data && <Summary data={data} />}
        <button type="button" className="neo-icon" aria-label={uiText('更新團隊用量')}
          disabled={data === undefined} onClick={() => refresh(r => r + 1)}><RefreshCw size={13} /></button>
      </header>
      {data === undefined ? <p role="status">{uiText('正在核對用量…')}</p> :
        data === null ? <p role="alert">{uiText('用量收據無法核對')}</p> : <>
          <Metrics data={data} />
          {data.byAgent.map(item => (
            <details key={item.memberId}>
              <summary>
                <ChevronDown size={13} />
                <bdi>{item.isRoot ? uiText('主代理') :
                  members.find(m => m.id === item.memberId)?.name ?? uiText('子代理')}</bdi>
                <Summary data={item} />
              </summary>
              <Metrics data={item} />
            </details>
          ))}
          <p>{uiText('只計入此對話主代理和即時子代理的模型回合。快取已計入輸入。')}</p>
          {!data.complete && <p>{uiText('有進行中的回合或資料缺漏，僅顯示已知用量。')}</p>}
        </>}
    </section>
  )
}
