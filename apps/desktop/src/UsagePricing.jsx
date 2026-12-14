import { uiText } from './ui-language.mjs'
import React, { useEffect, useState } from 'react'

import { routeKey } from './usage-display.mjs'
const number = new Intl.NumberFormat('zh-Hant', { maximumSignificantDigits: 9 })
export function costText(summary) {
  return summary?.costs?.length
    ? summary.costs.map((c) => c.currency + ' ' + number.format(c.amount)).join('、')
    : '尚無可估算金額'
}

function PriceEditor({ bridge, report, refresh, close }) {
  const [basis, bind] = useState(() => ({ prices: report.priceList, stamp: report.priceStamp }))
  const stale = basis.prices.revision !== report.priceList.revision || basis.stamp !== report.priceStamp
  const routes = new Map()
  for (const route of [...basis.prices.catalog, ...(report.routes ?? report.pricing?.models ?? [])])
    if (route.model && route.protocol) routes.set(routeKey(route), route)
  const first = routes.values().next().value
  const blank = {
    model: '',
    profile: '',
    protocol: '',
    billing: 'api',
    currency: 'USD',
    input: '',
    output: '',
    cacheRead: '',
    cacheWrite: '',
  }
  const draftFor = (route, kind, prices = basis.prices) => {
    const entries = route ? prices.catalog.filter((r) => routeKey(r) === routeKey(route)) : []
    const entry = kind
      ? entries.find((r) => r.billing === kind)
      : (entries.find((r) => r.billing === 'api') ?? entries[0])
    return {
      ...blank,
      ...(route && { model: route.model, protocol: route.protocol, profile: route.profile ?? '' }),
      billing: kind ?? entry?.billing ?? 'api',
      ...entry?.rates,
    }
  }
  const [selected, choose] = useState(first ? routeKey(first) : '')
  const [draft, set] = useState(() => draftFor(first))
  const [error, issue] = useState('')
  const [busy, saving] = useState(false)
  const locked = busy || stale
  function reload() {
    const target = { model: draft.model, profile: draft.profile || null, protocol: draft.protocol }
    const known = [...report.priceList.catalog, ...(report.routes ?? [])].some(
      (r) => routeKey(r) === routeKey(target),
    )
    choose(known ? routeKey(target) : '')
    bind({ prices: report.priceList, stamp: report.priceStamp })
    set(draftFor(target, draft.billing, report.priceList))
    issue('')
  }
  const update = (k, v) => set((d) => ({ ...d, [k]: v }))
  async function persist(remove) {
    if (locked) return
    issue('')
    saving(true)
    try {
      const entry = {
        profile: draft.profile.trim() || null,
        protocol: draft.protocol.trim(),
        model: draft.model.trim(),
        billing: draft.billing,
      }
      const matches = (r) => routeKey(r) === routeKey(entry) && r.billing === entry.billing
      const existing = basis.prices.catalog.find(matches)
      const catalog = basis.prices.catalog.filter((r) => !matches(r))
      if (!remove) {
        if (!entry.protocol || !entry.model) throw Error('請填寫協議與模型名稱。')
        if (entry.billing === 'api') {
          entry.rates = { currency: draft.currency.trim().toUpperCase() }
          for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) {
            const raw = draft[k]
            if (raw === '' || raw === undefined) continue
            const value = raw === 'input' ? 'input' : Number(raw)
            if (value !== 'input' && (!Number.isFinite(value) || value < 0)) throw Error('單價須為零或正數。')
            entry.rates[k] = value
          }
        }
        if (entry.billing === 'subscription' && existing?.rates) entry.rates = existing.rates
        catalog.push(entry)
      }
      await bridge.request('usage/save-prices', {
        revision: basis.prices.revision,
        catalog,
        ...(basis.stamp && { priceStamp: basis.stamp }),
      })
      refresh()
      close()
    } catch (cause) {
      issue(cause.message)
      if (cause.code === 'PRICE_CATALOG_CHANGED') refresh()
    } finally {
      saving(false)
    }
  }
  const label = (field, title, opts = {}) => (
    <label key={field}>
      {title}
      <input
        aria-label={title}
        value={draft[field] ?? ''}
        disabled={locked || opts.disabled}
        onChange={(e) => update(field, e.target.value)}
        {...opts}
      />
    </label>
  )
  return (
    <form
      className="neo-price-editor"
      onSubmit={(e) => {
        e.preventDefault()
        void persist(false)
      }}
    >
      <label>
        模型路由
        <select
          disabled={locked}
          value={selected}
          onChange={(e) => {
            choose(e.target.value)
            set(draftFor(routes.get(e.target.value)))
            issue('')
          }}
        >
          {[...routes].map(([k, r]) => (
            <option key={k} value={k}>
              {r.model} · {r.profile || '直接連線'} · {r.protocol}
            </option>
          ))}
          <option value="">自訂模型</option>
        </select>
      </label>
      {!selected && (
        <div className="neo-price-fields">
          {label('model', '模型名稱')}
          {label('protocol', '協議名稱')}
          {label('profile', '供應商設定名稱（選填）')}
        </div>
      )}
      <label>
        計費方式
        <select
          disabled={locked}
          value={draft.billing}
          onChange={(e) =>
            set(
              draftFor(
                { model: draft.model, profile: draft.profile || null, protocol: draft.protocol },
                e.target.value,
              ),
            )
          }
        >
          <option value="api">按 token 計費</option>
          <option value="subscription">訂閱方案</option>
        </select>
      </label>
      {draft.billing === 'subscription' && (
        <p>此設定將該路由列為訂閱。訂閱費與額度另計，同一路由的 API 價目會保留。</p>
      )}
      {draft.billing === 'api' && (
        <>
          <p>每百萬 token 單價。留空表示未知。</p>
          <div className="neo-price-fields">
            {label('currency', '幣別', { maxLength: 3 })}
            {label('input', '一般輸入', { type: 'number', min: '0', step: 'any' })}
            {label('output', '輸出單價', { type: 'number', min: '0', step: 'any' })}
            {['cacheRead', 'cacheWrite'].map((k) => {
              const name = k === 'cacheRead' ? '快取讀取' : '快取寫入'
              return (
                <div key={k}>
                  {draft[k] !== 'input' && label(k, name + '單價', { type: 'number', min: '0', step: 'any' })}
                  <label className="neo-price-match">
                    <input
                      type="checkbox"
                      disabled={locked}
                      checked={draft[k] === 'input'}
                      onChange={(e) => update(k, e.target.checked ? 'input' : '')}
                    />
                    {name}按一般輸入單價
                  </label>
                </div>
              )
            })}
          </div>
        </>
      )}
      {stale ? (
        <div className="neo-price-actions">
          <span role="alert">價目已更新。重新載入會捨棄這份草稿。</span>
          <button type="button" disabled={busy} onClick={reload}>
            重新載入價目
          </button>
        </div>
      ) : (
        error && <p role="alert">{error}</p>
      )}
      <div className="neo-price-actions">
        <button disabled={locked} type="submit">
          儲存價目
        </button>
        {basis.prices.catalog.some((r) => routeKey(r) === selected && r.billing === draft.billing) && (
          <button type="button" disabled={locked} onClick={() => void persist(true)}>
            移除價目
          </button>
        )}
        <button type="button" disabled={busy} onClick={close}>
          取消
        </button>
      </div>
    </form>
  )
}

export function DevicePrices({ bridge }) {
  const [report, setReport] = useState(null)
  const [error, issue] = useState('')
  const [revision, refresh] = useState(0)
  useEffect(() => {
    let live = true
    const off = bridge.onEvent((e) => {
      if (e.type === 'usage/prices-changed') refresh((n) => n + 1)
    })
    bridge.request('settings/prices').then(
      (data) => {
        if (live) {
          setReport(data)
          issue('')
        }
      },
      (e) => {
        if (live) issue(e.message)
      },
    )
    return () => {
      live = false
      off()
    }
  }, [bridge, revision])
  return (
    <div className="neo-device-pricing">
      <p>模型價目由這台裝置上的工作區共用。選取工作區後可查看用量和快取命中。</p>
      {error && (
        <div role="alert">
          {error}{' '}
          <button type="button" onClick={() => refresh((n) => n + 1)}>
            重新讀取
          </button>
        </div>
      )}
      {report && <UsagePricing bridge={bridge} report={report} refresh={() => refresh((n) => n + 1)} />}
    </div>
  )
}

export function UsagePricing({ bridge, report, sessionId, refresh }) {
  const [editing, edit] = useState(false)
  const summary = sessionId ? report.pricing?.sessions.find((s) => s.sessionId === sessionId) : report.pricing
  return (
    <section className="neo-expense" aria-label="用量費用估算">
      <div className="neo-expense-header">
        <strong>費用估算</strong>
        {report.priceList && !editing && (
          <button type="button" onClick={() => edit(true)}>
            編輯模型價目
          </button>
        )}
      </div>
      {report.pricingIssue ? (
        <p role="status">無法核對價目或費用收據。</p>
      ) : (
        <>
          <p>{costText(summary)}</p>
          <small>模型價目由這台裝置上的工作區共用。</small>
          {summary?.attempts > 0 && (
            <small>
              依目前價目回算 · {report.usage?.pendingRetrySteps ? '已知小計，已計價' : '完整'}{' '}
              {uiText('{reported}／{total} 次', {
                reported: summary.pricedAttempts,
                total: summary.attempts,
              })}
              {summary.partialAttempts > 0 &&
                ' · ' + uiText('部分可估 {count} 次', { count: summary.partialAttempts })}
              {summary.billingAttempts.subscription > 0 && ' · 訂閱方案費另計'}
            </small>
          )}
        </>
      )}
      {editing && report.priceList && (
        <PriceEditor bridge={bridge} report={report} close={() => edit(false)} refresh={refresh} />
      )}
    </section>
  )
}
