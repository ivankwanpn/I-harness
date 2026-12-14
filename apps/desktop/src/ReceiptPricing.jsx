import { uiText } from './ui-language.mjs'
import React, { useState } from 'react'

const number = new Intl.NumberFormat('zh-Hant', { maximumSignificantDigits: 9 })
const amount = (x, c) => (x == null || !c ? '未能估算' : c + ' ' + number.format(x))
const labels = { input: '一般輸入', cacheRead: '快取讀取', cacheWrite: '快取寫入', output: '輸出' }
const state = {
  complete: '完整估算',
  partial: '已知小計',
  invalid: '計數或金額無法核對',
  unpriced: '尚無可估算金額',
}
const reasons = {
  'invalid-usage': '計數無法核對',
  'missing-usage': '供應商未完整回報 token',
  'unknown-billing': '計費方式未知',
  'missing-price': '未設定適用價目',
  'missing-rate': '部分單價未知',
  'amount-out-of-range': '超出可顯示範圍',
}
function Difference({ value, currency }) {
  if (value == null) return null
  return (
    <span>
      讀取快取{value < 0 ? '多計' : '少計'} {amount(Math.abs(value), currency)}
    </span>
  )
}
function Formulae({ quotes }) {
  const [open, setOpen] = useState(false)
  return (
    <details
      className="neo-public-formula"
      onToggle={(e) => {
        if (e.target === e.currentTarget) setOpen(e.currentTarget.open)
      }}
    >
      <summary>查看原 token 與算式</summary>
      {open &&
        quotes.map((s) => (
          <div key={s.id}>
            <strong>{s.id === 'peak' ? '尖峰' : '離峰'}</strong>
            {s.attempts.map((a) => {
              const terms = a.components.filter((c) => c.amount != null && c.tokens != null && c.rate != null)
              const read = a.components.find((c) => c.kind === 'cacheRead')
              return (
                <div key={a.attempt}>
                  <small>
                    {uiText('第 {attempt} 次', { attempt: a.attempt })} · {state[a.state]}
                  </small>
                  {terms.length > 0 && a.cost != null && (
                    <code>
                      ({terms.map((c) => c.tokens + ' × ' + c.rate).join(' + ')}) ÷ 1,000,000 = {s.currency}{' '}
                      {String(a.cost)}
                    </code>
                  )}
                  {a.state !== 'complete' && <small>未能核對的項目沒有計入小計。</small>}
                  {a.cacheReadDifference != null && read?.tokens != null && (
                    <code>
                      命中輸入價差 · {String(read.tokens)} × ({s.rates.input} − {s.rates.cacheRead}) ÷
                      1,000,000 = {s.currency} {String(a.cacheReadDifference)}
                    </code>
                  )}
                </div>
              )
            })}
          </div>
        ))}
    </details>
  )
}
function PublicReference({ quote }) {
  return (
    <section className="neo-public-quote" aria-label="DeepSeek 公開牌價試算">
      <strong>DeepSeek API 公開牌價試算</strong>
      <p className="neo-usage-note">
        下表將同一筆用量分別套用兩個價目。實際計費時段、代轉服務及合約折扣都未核實。試算不計入會話費用。
      </p>
      <div className="neo-usage-table-scroll">
        <table aria-label="尖峰與離峰價目比較">
          <thead>
            <tr>
              <th>情境</th>
              <th>輸入未命中</th>
              <th>快取讀取</th>
              <th>輸出</th>
              <th>本筆估算</th>
              <th>命中輸入價差</th>
            </tr>
          </thead>
          <tbody>
            {quote.scenarios.map((o) => (
              <tr key={o.id}>
                <th>{o.id === 'peak' ? '尖峰' : '離峰'}</th>
                <td>{number.format(o.rates.input)}</td>
                <td>{number.format(o.rates.cacheRead)}</td>
                <td>{number.format(o.rates.output)}</td>
                <td>
                  {amount(o.cost, o.currency)}
                  {o.state !== 'complete' && <small>{state[o.state]}</small>}
                </td>
                <td>{amount(o.cacheReadDifference, o.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="neo-usage-note">
        前三欄為每百萬 token
        的美元單價。價差假設本筆已命中的輸入原樣送出、按普通輸入單價計費。只涵蓋這筆輸入，不能據此判定整個任務實際省下的金額。
      </p>
      <Formulae quotes={quote.scenarios} />
      <small>
        價目查核日 {quote.checkedOn} · {quote.quotedModel} · DeepSeek 官方 Models &amp; Pricing
      </small>
      <small>週一至週五 UTC 01:00–04:00 及 06:00–10:00 為尖峰，中國法定假日除外。其餘為離峰。</small>
      <small className="neo-tariff-source">{quote.sourceUrl}</small>
    </section>
  )
}
export function ReceiptPricing({ row, revision, reference, onReference }) {
  if (row.priceUnavailable) return <p className="neo-usage-note">無法核對本機價目，原始用量仍可查閱。</p>
  const p = row.pricing
  if (!p) return null
  const pending = row.outcome === 'retry-pending'
  return (
    <section className="neo-receipt-cost" aria-label="本筆模型費用">
      <strong>{pending ? '已知費用小計' : '本筆費用'}</strong>
      <p>
        {pending && p.state === 'complete' ? '已回報嘗試的估算' : state[p.state]}
        {p.cost != null && ' · ' + amount(p.cost, p.currency)}
        {p.currency && (
          <small>
            {uiText('依本機價目第 {revision} 版回算', { revision })} · {pending ? '已計價' : '完整'}{' '}
            {uiText('{reported}／{total} 次', { reported: p.pricedAttempts, total: p.attempts.length })}
          </small>
        )}
      </p>
      {row.pricingBasis === 'observed-subscription' && (
        <p className="neo-usage-note">此請求使用訂閱路由。訂閱費及可用額度另計。</p>
      )}
      {row.pricingBasis !== 'observed-subscription' && p.billing === 'subscription' && (
        <p className="neo-usage-note">目前價目將此路由列為訂閱方案。訂閱費及可用額度另計。</p>
      )}
      {p.state === 'unpriced' && p.billing !== 'subscription' && (
        <p className="neo-usage-note">可在「編輯模型價目」設定自己的費率。單價或計數不足時保留為未知。</p>
      )}
      {p.cacheReadDifference != null && (
        <p>
          <Difference value={p.cacheReadDifference} currency={p.currency} />
          <small>假設本筆命中的輸入原樣送出、按普通輸入單價計費。此差額只涵蓋命中輸入。</small>
        </p>
      )}
      {p.currency && (
        <details>
          <summary>查看各次嘗試的計價明細</summary>
          {p.attempts.map((a) => (
            <section key={a.attempt} aria-label={uiText('第 {attempt} 次計價', { attempt: a.attempt })}>
              <p>
                {uiText('第 {attempt} 次', { attempt: a.attempt })} · {state[a.state]}
                {a.cost != null && ' · ' + amount(a.cost, p.currency)}
              </p>
              <div className="neo-usage-table-scroll">
                <table aria-label={uiText('第 {attempt} 次費用組成', { attempt: a.attempt })}>
                  <thead>
                    <tr>
                      <th>項目</th>
                      <th>計價 token</th>
                      <th>每百萬單價</th>
                      <th>金額（{p.currency}）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {a.components.map((c) => (
                      <tr key={c.kind}>
                        <th>
                          {labels[c.kind]}
                          {c.combined?.length > 0 && (
                            <small>含{c.combined.map((k) => labels[k]).join('及')}，單價相同</small>
                          )}
                        </th>
                        <td>{c.tokens == null ? '未分列' : number.format(c.tokens)}</td>
                        <td>{c.rate == null ? '未設定' : number.format(c.rate)}</td>
                        <td>
                          {a.components.some((b) => b.combined?.includes(c.kind))
                            ? '已計入一般輸入'
                            : c.amount == null
                              ? '未能估算'
                              : number.format(c.amount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!!a.issues.length && (
                <p className="neo-usage-note">
                  {a.issues.map((k) => reasons[k] ?? '部分資料無法核對').join('、')}
                </p>
              )}
            </section>
          ))}
        </details>
      )}
      {row.referenceAvailable && (
        <button
          type="button"
          aria-expanded={reference?.state === 'ready'}
          disabled={reference?.state === 'loading'}
          onClick={() => onReference(reference?.state !== 'ready')}
        >
          {reference?.state === 'loading'
            ? '正在讀取價目…'
            : reference?.state === 'ready'
              ? '收合公開牌價'
              : '用 DeepSeek 公開牌價試算'}
        </button>
      )}
      {reference?.state === 'error' && <p role="alert">{reference.error}</p>}
      {reference?.state === 'ready' && <PublicReference quote={reference.quote} />}
    </section>
  )
}
