import { contextIndicatorValue } from './context-reading.mjs'
import { HistoryWindowStats } from './HistoryWindowStats.jsx'
import { uiText } from './ui-language.mjs'
import React from 'react'

const labels = {
  system: '系統與專案指令',
  toolSchemas: '工具定義',
  visibleText: '可見訊息文字',
  toolArguments: '工具參數',
  toolResults: '工具結果',
  replayedReasoning: '帶入的推理資料',
  opaqueContinuation: '供應商專用續接資料',
  images: '圖片',
  otherInput: '其他輸入',
  framing: '協議格式',
}
const fmt = (x) => (Number.isSafeInteger(x) && x >= 0 ? x.toLocaleString() : '未知')
const isCount = (x) => Number.isSafeInteger(x) && x >= 0
export function draftFootprint(text, images) {
  const bytes = new TextEncoder().encode(text ?? '').length
  let attachmentBytes = 0
  for (const i of images ?? []) {
    if (!isCount(i.bytes)) {
      attachmentBytes = null
      break
    }
    attachmentBytes += i.bytes
    if (!isCount(attachmentBytes)) {
      attachmentBytes = null
      break
    }
  }
  return { bytes, attachments: images?.length ?? 0, attachmentBytes }
}
export function ContextOverview({ view, current }) {
  const reading = contextIndicatorValue(view, current)
  const history = view.lastReading?.historyBudget
  const details = reading.waiting ? '上下文已變更，等待新實報' :
    reading.estimated ? '本地估算' : '最近確認輸入'
  const amount = (input, capacity, percent) => isCount(input) && isCount(capacity) && capacity > 0
    ? fmt(input) + ' / ' + fmt(capacity) + (isCount(percent) ? ' · ' + fmt(percent) + '%' : '') : uiText('尚未量測')
  return (
    <section className="neo-input-meter neo-context-overview" aria-label={uiText('上下文讀數')}>
      <h3>{uiText('上下文讀數')}</h3>
      <p>{uiText(details)}<strong>{reading.waiting ? '—' : amount(reading.input, reading.capacity, reading.value)}</strong></p>
      <p>{uiText('本地安全估算')}<strong>{amount(reading.safetyInput, reading.safetyCapacity, reading.safetyValue)}</strong></p>
      <small>{uiText('安全估算用於請求限制，不是實報或帳單。')}</small>
      {reading.blocked && <p role="status">{uiText('這一步的請求未送出')}</p>}
      {view.contextChoice?.key && reading.waiting &&
        (history?.summaryKey !== view.contextChoice.key || history?.summarySelectionVersion !== view.contextChoice.version) &&
        <p>{uiText('已選取歷史摘要，尚待新請求核對。')}</p>}
      {history?.source === 'summary' && <p>{uiText('上次請求已帶入歷史摘要。')}</p>}
      {history?.deferredSummary && <p>{uiText('上次請求未帶入選取的摘要。')}</p>}
      {history && history.source !== 'summary' && history.selectedBytes < history.fullBytes &&
        <p>{uiText('本機選取部分歷史，未產生新摘要。')}</p>}
    </section>
  )
}

export function InputMeterPanel({ view, draft }) {
  const last = view?.lastReading,
    live = view?.inputMeter
  const precedes = (a, b) => a && b && (a.step < b.step ||
    (a.step === b.step && (a.contextRetry ?? 0) < (b.contextRetry ?? 0)))
  const isLive =
    !!view?.live &&
    live?.inputId === view.live.inputId &&
    live?.start === view.live.start &&
    !precedes(live, view.live) && !precedes(live, view.modelSize) &&
    (!last || last.inputId !== live.inputId || precedes(last, live))
  const reading = isLive ? live : last,
    meter = isLive ? live?.meter : last?.inputMeter,
    p = meter?.projection,
    counts = meter?.breakdown?.components ?? {},
    parts = meter?.messageSections,
    actual = meter?.reportedTotals
  const estimate = meter?.breakdown?.total ?? meter?.comparison?.estimated
  const d = draftFootprint(draft?.text, draft?.images)
  return (
    <section className="neo-input-meter" aria-label="模型輸入分項">
      <h3>模型輸入</h3>
      {d.bytes || d.attachments || draft?.referenceCount ? (
        <p data-draft-size>
          尚未送出的文字 <strong>{fmt(d.bytes)} bytes</strong>
          {d.attachments
            ? '，另有 ' + d.attachments + ' 張附件（原檔 ' + fmt(d.attachmentBytes) + ' bytes）'
            : ''}
          {draft?.referenceCount ? uiText('，另有 {count} 項按需讀取的引用', { count: draft.referenceCount }) : ''}
          。完整請求會在送交模型前組裝。
        </p>
      ) : null}
      {!meter ? (
        <p>還沒有這個版本保存的請求分項。既有用量依原收據顯示。</p>
      ) : (
        <>
          <p>
            {isLive ? '本次已選擇的請求' : '最近一次已發出請求'} ·{' '}
            {reading?.model ?? view?.lastSelection?.model ?? ''} · 步驟 {reading.step}
          </p>
          {isCount(meter.bodyBytes) && (
            <p>
              序列化 HTTP 本文 <strong>{fmt(meter.bodyBytes)} bytes</strong>
            </p>
          )}
          {parts && (
            <dl className="neo-meter-pairs" aria-label="訊息來源大小">
              {parts.workspace && (
                <>
                  <dt>前置工作區指引</dt>
                  <dd>
                    {fmt(parts.workspace.messages)} 則 · {fmt(parts.workspace.jsonBytes)} bytes
                  </dd>
                </>
              )}
              <dt>已帶入歷史</dt>
              <dd>
                {fmt(parts.history.messages)} 則 · {fmt(parts.history.jsonBytes)} bytes
              </dd>
              <dt>目前回合</dt>
              <dd>
                {fmt(parts.current.messages)} 則 · {fmt(parts.current.jsonBytes)} bytes
              </dd>
            </dl>
          )}
          {parts && <small>此處按 Neo 訊息陣列各自的 JSON 大小計算。原始附件與 HTTP 格式另計。</small>}
          <HistoryWindowStats
            budget={isLive ? view.historyWindow : last?.historyBudget}
            comparison={meter.historyComparison}
            sectionVersion={meter.sectionVersion}
          />
          <h4>協議分項估算</h4>
          <dl className="neo-meter-pairs">
            {Object.entries(labels).map(([k, label]) => (
              <React.Fragment key={k}>
                <dt>{label}</dt>
                <dd>{fmt(counts[k])}</dd>
              </React.Fragment>
            ))}
          </dl>
          <p>
            {isCount(estimate)
              ? '整份輸入估算 ' + fmt(estimate) + ' tokens'
              : '部分分項無法核對，完整估算未知。'}
          </p>
          {p?.kind === 'estimate' && (
            <p>
              承接上一筆實報的參考估算 <strong>{fmt(p.estimatedInputTokens)} tokens</strong>（
              {p.available === 'before-dispatch' ? '送出前' : '隨用量收據核對'}）。
            </p>
          )}
          {actual && (
            <>
              <h4>供應商用量</h4>
              <dl className="neo-meter-pairs" aria-label="供應商實報用量">
                {Object.entries({
                  input: '輸入',
                  cacheRead: '快取命中',
                  cacheMiss: '未命中',
                  output: '輸出',
                }).map(([k, label]) => (
                  <React.Fragment key={k}>
                    <dt>{label}</dt>
                    <dd>{fmt(actual[k])}</dd>
                  </React.Fragment>
                ))}
              </dl>
              <small>
                {meter.attempts === 1 ? '一筆實際嘗試。' : fmt(meter.attempts) + ' 次實際嘗試合計。'}
                供應商未分項回報命中，不能由估算分攤。
              </small>
            </>
          )}
          {Number.isSafeInteger(meter.comparison?.errorTokens) && (
            <p data-estimate-error>
              本筆估算
              {meter.comparison.errorTokens > 0
                ? '偏高 ' + fmt(meter.comparison.errorTokens)
                : meter.comparison.errorTokens < 0
                  ? '偏低 ' + fmt(-meter.comparison.errorTokens)
                  : '與實報相同'}
              {meter.comparison.errorTokens ? ' tokens' : ''}。
            </p>
          )}
          {meter.unconfirmed && <small>這筆派送沒有已確認的用量收據。</small>}
        </>
      )}
    </section>
  )
}
