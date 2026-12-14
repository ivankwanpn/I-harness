import { uiText } from './ui-language.mjs'
import React, { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, CalendarDays, Cable, ChevronDown, Cpu, MessagesSquare, RefreshCw } from 'lucide-react'
import { UsagePricing } from './UsagePricing.jsx'
import { CacheComparisonSettings } from './CacheComparisonSettings.jsx'
import { UsageRequests, UsageHighlights } from './UsageRequests.jsx'
import { UsageCharts, UsageSummary } from './UsageCharts.jsx'
import { UsageTable } from './UsageTable.jsx'
import {
  connectionKey,
  routeKey,
  optionsFor,
  fmt,
  rateBasis,
  modelName,
  providerName,
  protocolName,
  dayName,
} from './usage-display.mjs'

const defaultQuery = { period: 7 }
const pair = (r) => ({ profile: r.profile, protocol: r.protocol })
function Filter({ icon: Icon, label, value, options, onChange }) {
  const selected = options.find((r) => r[0] === value)
  return (
    <label className="neo-usage-filter" title={selected?.[1]}>
      <Icon size={15} aria-hidden="true" />
      <span>{selected?.[2] ?? selected?.[1] ?? label}</span>
      <ChevronDown size={13} aria-hidden="true" />
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map(([key, name]) => (
          <option key={key} value={key}>
            {name}
          </option>
        ))}
      </select>
    </label>
  )
}
function Filters({ report, query, update }) {
  const routes = report?.routes ?? []
  const connections = optionsFor(routes)
  const selected = query.connection ? connectionKey(query.connection) : ''
  const model =
    Object.hasOwn(query, 'model') && query.model !== undefined
      ? routeKey({ ...query.connection, model: query.model })
      : ''
  const models = routes.filter((r) => !selected || connectionKey(r) === selected)
  return (
    <>
      <Filter
        label="用量供應商"
        icon={Cable}
        value={selected}
        options={[
          ['', '全部供應商'],
          ...connections.map((r) => [
            connectionKey(r),
            providerName(r) + ' · ' + protocolName(r),
            r.profile && connections.filter((c) => c.profile === r.profile).length === 1 ? r.profile : null,
          ]),
        ]}
        onChange={(key) =>
          update(
            { connection: connections.find((r) => connectionKey(r) === key), model: undefined },
            key ? 'models' : 'providers',
          )
        }
      />
      <Filter
        label="用量模型"
        icon={Cpu}
        value={model}
        options={[
          ['', '全部模型'],
          ...models.map((r) => [
            routeKey(r),
            [modelName(r), providerName(r), protocolName(r)].join(' · '),
            modelName(r),
          ]),
        ]}
        onChange={(key) => {
          const r = models.find((r) => routeKey(r) === key)
          update(
            r ? { connection: pair(r), model: r.model } : { model: undefined },
            r ? 'sessions' : 'models',
          )
        }}
      />
      <Filter
        label="用量統計範圍"
        icon={MessagesSquare}
        value={query.sessionId ?? ''}
        options={[
          ['', '全部會話'],
          ...(report?.sessionOptions ?? []).map((r) => [
            r.sessionId,
            (r.title ? r.title + ' · ' : '') + r.sessionId,
            r.title || r.sessionId,
          ]),
        ]}
        onChange={(sessionId) =>
          update({ sessionId: sessionId || undefined }, sessionId ? 'models' : 'sessions')
        }
      />
      <Filter
        label="用量期間"
        icon={CalendarDays}
        value={String(query.period)}
        options={[
          ['7', '最近 7 天'],
          ['14', '最近 14 天'],
          ['30', '最近 30 天'],
          ['all', '所有時間'],
        ]}
        onChange={(key) => update({ period: key === 'all' ? 'all' : Number(key), date: undefined })}
      />
    </>
  )
}

function Caption({ report, query, workspace }) {
  const span =
    query.date ??
    (report.period === 'all'
      ? '所有時間'
      : dayName(report.filter.from) + ' 至 ' + dayName(report.filter.through))
  return (
    <p title={'依本機收據記錄日統計 · ' + report.timeZone}>
      {workspace.split(/[\\/]/).at(-1)} · {span} ·{' '}
      {uiText('{count} 次模型嘗試', { count: fmt(report.usage.attempts) })}
    </p>
  )
}
export function UsageStatistics({ bridge, workspace, targetPicker }) {
  const [query, setQuery] = useState(defaultQuery)
  const [group, setGroup] = useState('providers')
  const [revision, bump] = useState(0)
  const [result, setResult] = useState(null)
  const [error, issue] = useState(''),
    [stale, markStale] = useState(false),
    [notice, note] = useState('')
  const viewId = useMemo(() => crypto.randomUUID(), [bridge, workspace, revision])
  const report = result?.report
  const busy = !error && (result?.query !== query || result?.id !== viewId)
  const selected = report?.sessions.find((s) => s.sessionId === query.sessionId)
  const scope = useMemo(
    () => (report?.filter.from ? { ...report.filter, timeZone: report.timeZone } : report?.filter),
    [report],
  )
  function refresh() {
    bump((n) => n + 1)
  }
  function update(values, nextGroup) {
    note('')
    if (nextGroup) setGroup(nextGroup)
    setQuery((q) =>
      Object.fromEntries(Object.entries({ ...q, ...values }).filter(([, v]) => v !== undefined)),
    )
  }
  function selectRow(which, r) {
    if (which === 'sessions') update({ sessionId: r.sessionId }, 'models')
    else if (which === 'providers') update({ connection: pair(r), model: undefined }, 'models')
    else update({ connection: pair(r), model: r.model }, 'sessions')
  }
  useEffect(() => {
    markStale(false)
    // One notification at the next local midnight, no polling or background read.
    const opened = new Date()
    const end = new Date(opened)
    end.setHours(24, 0, 0, 0)
    const midnight = setTimeout(() => markStale(true), end.getTime() - opened.getTime())
    const refreshDate = () => {
      const now = new Date()
      if (
        now.toDateString() !== opened.toDateString() ||
        now.getTimezoneOffset() !== opened.getTimezoneOffset()
      )
        markStale(true)
    }
    window.addEventListener('focus', refreshDate)
    const off = bridge.onEvent((e) => {
      if (
        e.type === 'model/usage' ||
        (['model/activity', 'aside/preview'].includes(e.type) && e.phase === 'retry-wait') ||
        (e.type === 'job' && ['review', 'summary'].includes(e.job?.kind)) ||
        e.type === 'model/usage-unconfirmed' ||
        e.type === 'usage/prices-changed'
      )
        markStale(true)
    })
    return () => {
      clearTimeout(midnight)
      window.removeEventListener('focus', refreshDate)
      off()
      void bridge.request('usage/overview', { viewId, release: true }).catch(() => {})
    }
  }, [bridge, viewId])
  useEffect(() => {
    let live = true
    issue('')
    bridge.request('usage/overview', { viewId, query }).then(
      (next) => {
        if (!live) return
        if (next.missing) {
          note('原先選擇已不存在，已回到工作區總覽。')
          setQuery({ period: query.period })
          setGroup('providers')
          return
        }
        setResult({ report: next, query, id: viewId })
      },
      (e) => {
        if (!live) return
        if (e.code === 'INVALID_USAGE_FILTER' && query.date && query.period !== 'all') {
          // Keep the exact selected day and route when a refresh crosses midnight.
          note('所選日期已超出最近 ' + query.period + ' 天，已保留該日並將期間切至所有時間。')
          setQuery({ ...query, period: 'all' })
          return
        }
        issue(e.message || '讀取用量失敗，請重新整理。')
      },
    )
    return () => {
      live = false
    }
  }, [bridge, viewId, query])
  const u = report?.usage
  const filtered = Boolean(query.sessionId || query.connection || query.date)
  const work = report?.modelWork
  return (
    <div className="neo-usage-statistics" aria-busy={busy}>
      {targetPicker}
      <div className="neo-usage-heading">
        <div>
          <h3>用量統計</h3>
          {report && <Caption report={report} query={result.query} workspace={workspace} />}
        </div>
        <div className="neo-usage-filters">
          <Filters report={report} query={query} update={update} />
          <button
            className="neo-usage-reload"
            type="button"
            disabled={busy}
            aria-label={stale ? '更新用量' : '重新整理'}
            data-stale={stale}
            title={stale ? '有新的用量紀錄，點此更新' : '重新整理'}
            onClick={refresh}
          >
            <RefreshCw size={15} />
            {stale && <span>更新用量</span>}
          </button>
        </div>
      </div>
      {notice && (
        <p role="status" className="neo-usage-note">
          {notice}
        </p>
      )}
      {filtered && (
        <div className="neo-usage-reset">
          {query.date && (
            <button type="button" onClick={() => update({ date: undefined })}>
              <ArrowLeft size={14} />
              返回期間趨勢
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              update(
                { connection: undefined, model: undefined, sessionId: undefined, date: undefined },
                'providers',
              )
            }
          >
            清除篩選
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {busy && !report && <p role="status">正在讀取本機用量收據…</p>}
      {report && !error && (
        <div className="neo-usage-body" inert={busy || undefined}>
          {selected?.issue && <p role="alert">無法讀取這段會話的用量收據。</p>}
          <UsageSummary usage={u} />
          <div className="neo-usage-notes">
            {u.attempts > 0 && (
              <p>
                {uiText('可核對快取 {reported}／{total} 次', {
                  reported: fmt(u.comparableAttempts),
                  total: fmt(u.attempts),
                })}
                {u.comparableAttempts < u.attempts &&
                  u.cacheHitRate != null &&
                  '，命中率按 ' + rateBasis(u) + ' 計算'}
                {u.invalidAttempts > 0 ? '，' + fmt(u.invalidAttempts) + ' 次計數矛盾' : ''}
                {uiText('。依收據記錄日統計，時區為 {zone}。', { zone: report.timeZone })}
              </p>
            )}
            {report.undated > 0 && <p>{report.undated} 筆收據缺少時間，只在所有時間的合計中列入。</p>}
            {u.pendingRetrySteps > 0 && (
              <p role="status">
                {uiText('有 {count} 筆請求的重試結果待確認。用量和費用只計入已回報的嘗試。', {
                  count: fmt(u.pendingRetrySteps),
                })}
              </p>
            )}
            {(work.receipts > 0 || work.unconfirmed > 0) && (
              <p>
                {work.receipts > 0 && uiText('含 {count} 筆背景工作收據。', { count: work.receipts })}
                {work.unconfirmed > 0 &&
                  (result.query.sessionId
                    ? uiText('本會話範圍有 {count} 筆背景工作尚無最終用量收據。', { count: work.unconfirmed })
                    : uiText('所選範圍有 {count} 筆背景工作尚無最終用量收據。', { count: work.unconfirmed }))}
              </p>
            )}
            {report.issues > 0 && (
              <p role="status">{report.issues} 項來源未能核對，合計只列已成功讀取的紀錄。</p>
            )}
            {report.routes.some((r) => r.profile === null) && !query.connection?.profile && (
              <p>直接連線依協議和模型彙總。缺少連線名稱的舊收據無法區分同模型的端點。</p>
            )}
          </div>
          <UsageCharts
            report={report}
            onDate={(date) =>
              update(
                { date },
                query.model !== undefined ? 'sessions' : query.connection ? 'models' : 'providers',
              )
            }
          />
          <UsageHighlights
            key={JSON.stringify(['highlights', report.sessionId, scope])}
            report={report}
            bridge={bridge}
            scope={scope}
            revision={revision}
            refresh={refresh}
          />
          <UsageTable report={report} group={group} setGroup={setGroup} select={selectRow} />
          {selected?.usage && (
            <UsageRequests
              key={JSON.stringify([selected.sessionId, scope])}
              bridge={bridge}
              sessionId={selected.sessionId}
              revision={revision}
              scope={scope}
              expectedVersion={report.detailVersion}
              refresh={refresh}
            />
          )}
          <UsagePricing
            bridge={bridge}
            report={report}
            sessionId={report.sessionId ?? ''}
            refresh={refresh}
          />
          <CacheComparisonSettings key={workspace} bridge={bridge} />
        </div>
      )}
    </div>
  )
}
