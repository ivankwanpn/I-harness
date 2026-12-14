import React, { useId, useMemo, useRef, useState } from 'react'
import { ui, uiText } from './ui-language.mjs'
import { ChartColumn, ChartSpline, Info, ChevronRight } from 'lucide-react'
import { amount, coverage, dayName, fields, fmt, inputPartition, rate, rateBasis } from './usage-display.mjs'

const series = ['input', 'hit', 'output']
const ticks = [0, 1, 2, 3, 4]
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 3 })
const value = (row, k) => row.usage?.[fields[k][1]]
// Labels are civil dates already computed in the source timezone. UTC here only
// measures the distance between labels, so DST cannot squeeze a day on the chart.
const dayMs = 86_400_000
function calendarScale(days, bars) {
  const first = days.length ? Date.parse(days[0].day + 'T00:00:00Z') : 0
  const offsets = days.map((d) => (Date.parse(d.day + 'T00:00:00Z') - first) / dayMs)
  const span = (offsets.at(-1) ?? 0) + 1
  const coordinate = (offset) => (bars || span === 1 ? (offset + 0.5) / span : offset / (span - 1))
  const labels = []
  const step = Math.max(1, Math.round((span - 1) / 6))
  const multiYear = span > 364
  function label(offset) {
    const date = new Date(first + offset * dayMs).toISOString().slice(0, 10)
    labels.push({
      day: date,
      text: multiYear ? date.slice(2, 7).replace('-', '/') : dayName(date),
      x: coordinate(offset),
    })
  }
  for (let i = 0; i < span - 1 - step * 0.55; i += step) label(i)
  label(span - 1)
  return { span, offsets, labels, x: (i) => coordinate(offsets[i]) }
}
const ceiling = (max) => {
  const unit = Math.pow(10, Math.floor(Math.log10(Math.max(4, max) / 4)))
  return Math.ceil(max / 4 / unit) * unit * 4 || 4
}

export function UsageNumber({ usage, field }) {
  const part = coverage(usage, field)
  return (
    <>
      {amount(usage, field)}
      {part && <small className="neo-usage-coverage">{part}</small>}
    </>
  )
}

function Series({ days, scale, field, visible, maximum, bars, id }) {
  const width = 600,
    height = 146,
    segments = []
  let points = []
  for (const [index, row] of days.entries()) {
    const n = value(row, field)
    if (n == null) {
      points = []
      continue
    }
    if (index && scale.offsets[index] !== scale.offsets[index - 1] + 1) points = []
    if (!points.length) segments.push(points)
    points.push({ x: scale.x(index) * width, y: height * (1 - n / maximum), index })
  }
  const color = 'var(--series-' + field + ')'
  if (bars) {
    const band = Math.min(76, (width / scale.span) * 0.75),
      w = band / visible.length
    return (
      <g data-series={field} fill={color}>
        {segments.flat().map(({ x, y, index }) => (
          <rect
            key={index}
            x={x - band / 2 + visible.indexOf(field) * w}
            y={Math.min(height - 1, y)}
            width={Math.max(0.2, w * 0.91)}
            height={Math.max(1, height - y)}
            rx={Math.min(w * 0.2, 2)}
          />
        ))}
      </g>
    )
  }
  return (
    <g data-series={field}>
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop stopColor={color} stopOpacity={field === 'hit' ? 0.08 : 0.21} />
          <stop offset="1" stopColor={color} stopOpacity=".01" />
        </linearGradient>
      </defs>
      {segments.map((points, i) => {
        const path = points
          .map(({ x, y }, j) => {
            const prev = points[j - 1]
            if (!prev) return 'M' + x + ',' + y
            const offset = (x - prev.x) * 0.36
            return 'C' + (prev.x + offset) + ' ' + prev.y + ' ' + (x - offset) + ' ' + y + ' ' + x + ' ' + y
          })
          .join(' ')
        return (
          <g key={i}>
            <path
              d={path + 'L' + points.at(-1).x + ' ' + height + 'H' + points[0].x + 'Z'}
              fill={'url(#' + id + ')'}
            />
            <path
              d={path}
              stroke={color}
              strokeWidth={2.1}
              strokeDasharray={field === 'hit' ? '5 4' : undefined}
              strokeLinecap="round"
              fill="none"
              vectorEffect="non-scaling-stroke"
            />
            {(days.length <= 10 || points.length === 1) &&
              points.map(({ x, y, index }) => (
                <path
                  key={index}
                  d={'M' + x + ',' + y + 'h.01'}
                  fill="none"
                  vectorEffect="non-scaling-stroke"
                  stroke={color}
                  strokeWidth={field === 'hit' ? 5.5 : 6.5}
                  strokeLinecap="round"
                />
              ))}
          </g>
        )
      })}
    </g>
  )
}

function Tooltip({ row, x }) {
  return (
    <div
      className="neo-trend-tip"
      aria-hidden="true"
      style={{
        left:
          'clamp(0px, calc(' + x * 100 + '% - ' + (x > 0.5 ? '188px' : '-10px') + '), max(0px,100% - 178px))',
      }}
    >
      <b>{row.day} · Token</b>
      {row.usage ? (
        <>
          {['input', 'hit', 'miss', 'output'].map((k) => (
            <div key={k} data-kind={k}>
              <i />
              {fields[k][0]}
              <strong>{amount(row.usage, k)}</strong>
              {coverage(row.usage, k) && <small>{coverage(row.usage, k)}</small>}
            </div>
          ))}
          <div>
            命中率<strong>{rate(row.usage.cacheHitRate)}</strong>
          </div>
          {row.usage.comparableAttempts !== row.usage.attempts && (
            <small>
              {uiText('可核對快取 {reported}／{total} 次', {
                reported: row.usage.comparableAttempts,
                total: row.usage.attempts,
              })}
            </small>
          )}
        </>
      ) : (
        <div>沒有收據</div>
      )}
    </div>
  )
}

function Plot({ days, bars, visible, onDate }) {
  const [active, highlight] = useState(null)
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const focus = useRef(null)
  const n = days.length
  let max = 0
  for (const day of days) for (const k of visible) max = Math.max(max, value(day, k) ?? 0)
  const maximum = ceiling(max)
  const measured = days.some((day) => visible.some((k) => value(day, k) != null))
  const scale = useMemo(() => calendarScale(days, bars), [days, bars])
  const left = (i) => scale.x(i) * 100 + '%'
  if (!n || !days.some((d) => d.usage))
    return (
      <div role="status" className="neo-usage-empty">
        目前範圍沒有可繪製的紀錄
      </div>
    )
  function keydown(event, index) {
    const target = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: n - 1 }[event.key]
    if (event.key === 'Escape') highlight(null)
    if (!Number.isInteger(target)) return
    event.preventDefault()
    const point = focus.current?.querySelector(
      '[data-day-index="' + Math.max(0, Math.min(n - 1, target)) + '"]',
    )
    point?.focus()
  }
  return (
    <div
      ref={focus}
      className="neo-trend-plot"
      role="group"
      aria-label="每日 Token，使用左右方向鍵檢視，按 Enter 查看當日明細"
      onMouseLeave={() => highlight(null)}
    >
      {!measured && (
        <div className="neo-usage-empty">這段期間沒有回報所選數值，請點選有收據的日期查看明細。</div>
      )}
      {measured &&
        ticks.map((k) => (
          <div key={k} className="neo-trend-grid" style={{ bottom: k * 25 + '%' }}>
            <span>{compact.format((maximum * k) / 4)}</span>
          </div>
        ))}
      <svg aria-hidden="true" viewBox="0 0 600 146" preserveAspectRatio="none">
        {visible.map((k) => (
          <Series
            key={k}
            days={days}
            scale={scale}
            visible={visible}
            field={k}
            id={id + '-' + k}
            bars={bars}
            maximum={maximum}
          />
        ))}
      </svg>
      {scale.labels.map((label) => (
        <span key={label.day} className="neo-trend-tick" style={{ left: label.x * 100 + '%' }}>
          {label.text}
        </span>
      ))}
      {days.map(({ day, usage }, i) => {
        const x = scale.x(i),
          half = 0.5 / Math.max(1, bars ? scale.span : scale.span - 1)
        const start = Math.max(0, x - half),
          end = Math.min(1, x + half)
        return (
          <React.Fragment key={day}>
            {usage && visible.every((k) => usage[fields[k][1]] == null) && (
              <span aria-hidden="true" className="neo-trend-receipt" style={{ left: left(i) }} />
            )}
            <button
              type="button"
              tabIndex={i === (days[active] ? active : 0) ? 0 : -1}
              aria-label={
                day +
                '　' +
                (usage
                  ? series.map((k) => fields[k][0] + ' ' + amount(usage, k)).join(ui('，')) +
                    '，命中率 ' +
                    rate(usage.cacheHitRate) +
                    '，未命中 ' +
                    amount(usage, 'miss') +
                    [...series, 'miss']
                      .map((k) =>
                        coverage(usage, k) ? ui('，') + fields[k][0] + '已回報 ' + coverage(usage, k) : '',
                      )
                      .join('')
                  : '沒有收據')
              }
              data-day-index={i}
              aria-disabled={!usage}
              style={{ left: start * 100 + '%', width: (end - start) * 100 + '%' }}
              onMouseEnter={() => highlight(i)}
              onFocus={() => highlight(i)}
              onBlur={() => highlight(null)}
              onKeyDown={(e) => keydown(e, i)}
              onClick={() => usage && onDate(day)}
            />
          </React.Fragment>
        )
      })}
      {days[active] && (
        <>
          <span aria-hidden="true" className="neo-trend-line" style={{ left: left(active) }} />
          <Tooltip row={days[active]} x={scale.x(active)} />
        </>
      )}
    </div>
  )
}

export function UsageSummary({ usage }) {
  const parts = inputPartition(usage)
  const basis = rateBasis(usage)
  const partial = usage.comparableAttempts !== usage.attempts
  const hitLabel =
    coverage(usage, 'hit') || usage.cacheReadReports > usage.comparableAttempts
      ? '已知命中 Token'
      : '命中 Token'
  const unmatched =
    usage.cacheReadReports > usage.comparableAttempts || usage.cacheMissReports > usage.comparableAttempts
  const alt =
    parts &&
    '可核對命中 ' + fmt(parts.hit) + '，未命中 ' + fmt(parts.miss) + '，未回報快取 ' + fmt(parts.unknown)
  return (
    <div role="region" className="neo-usage-summary" aria-label="Token 用量與快取">
      <div className="neo-usage-total">
        <span title="總量只計入同時回報輸入與輸出的嘗試。">
          總用量 · Token <Info size={13} />
        </span>
        <strong className="neo-trend-total">
          <UsageNumber usage={usage} field="total" />
        </strong>
        <div>
          {['input', 'output'].map((field) => (
            <span key={field}>
              {fields[field][0]}{' '}
              <b>
                <UsageNumber usage={usage} field={field} />
              </b>
            </span>
          ))}
        </div>
      </div>
      <div className="neo-hit">
        <header>
          <span>輸入快取</span>
          <div data-kind="hit" title={basis}>
            {partial ? '可核對命中率' : '命中率'}
            <strong>{rate(usage.cacheHitRate)}</strong>
          </div>
        </header>
        {parts && usage.knownInputTokens > 0 ? (
          <div className="neo-cache-track" role="img" title={alt} aria-label={alt}>
            {Object.entries(parts).map(([field, total]) => (
              <i key={field} data-part={field} style={{ flexGrow: total }} />
            ))}
          </div>
        ) : (
          <p className="neo-cache-no-input">
            {usage.knownInputTokens === 0 ? '已回報的輸入為 0' : '沒有可核對的輸入總量'}
          </p>
        )}
        <div className="neo-cache-legend">
          <div className="neo-cache-read" title={basis} data-part="hit">
            <small>{hitLabel}</small>
            <strong>{amount(usage, 'hit')}</strong>
          </div>
          <div data-part="miss">
            <small>未命中</small>
            <strong>{amount(usage, 'miss')}</strong>
          </div>
          <div data-part="unknown" title="已回報輸入但缺少快取數字的 Token，不列入命中率。">
            <small>未回報快取</small>
            <strong>{parts ? fmt(parts.unknown) : '無法計算'}</strong>
          </div>
        </div>
        {unmatched && (
          <small className="neo-cache-basis">
            命中或未命中總數包含缺少輸入量的回報。{parts ? '長條僅涵蓋已知輸入。' : '無法繪出完整比例。'}
          </small>
        )}
      </div>
    </div>
  )
}

export function UsageCharts({ report, onDate }) {
  const { usage, days } = report
  const [preferred, setBars] = useState(null),
    [hidden, hide] = useState([])
  const bars = preferred ?? days.filter((d) => d.usage?.attempts).length === 1
  const visible = series.filter((k) => !hidden.includes(k))
  return (
    <details className="neo-usage-overview">
      <summary>
        <ChevronRight size={14} />
        每日趨勢
      </summary>
      <article className="neo-trend">
        <header>
          Token 用量
          <span title="各欄依回報分別加總。總量僅計入同時回報輸入與輸出的嘗試。點選日期可檢視該日。">
            <Info size={14} />
          </span>
          <div className="neo-usage-groups">
            <button type="button" aria-label="折線圖" aria-pressed={!bars} onClick={() => setBars(false)}>
              <ChartSpline size={15} />
            </button>
            <button type="button" aria-label="長條圖" aria-pressed={bars} onClick={() => setBars(true)}>
              <ChartColumn size={15} />
            </button>
          </div>
        </header>
        <Plot days={days} bars={bars} visible={visible} onDate={onDate} />
        <div className="neo-trend-legend">
          {series.map((k) => (
            <button
              key={k}
              type="button"
              data-kind={k}
              aria-pressed={visible.includes(k)}
              aria-label={'顯示' + fields[k][0] + '趨勢'}
              aria-disabled={visible.length === 1 && visible[0] === k}
              onClick={() => {
                if (hidden.includes(k)) hide(hidden.filter((s) => s !== k))
                else if (visible.length > 1) hide([...hidden, k])
              }}
            >
              <i />
              {fields[k][0]}
              <b>
                <UsageNumber usage={usage} field={k} />
              </b>
            </button>
          ))}
        </div>
      </article>
    </details>
  )
}
