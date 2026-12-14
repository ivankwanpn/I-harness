import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { UsageStatistics } from '../src/UsageStatistics.jsx'
import { usageCsv } from '../src/UsageTable.jsx'
import { usageGroups, inputPartition } from '../src/usage-display.mjs'

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('app'))
})

afterEach(async () => {
  try {
    await act(async () => root?.unmount())
  } finally {
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

const find = (selector) => document.querySelector(selector)
const all = (selector) => Array.from(document.querySelectorAll(selector))
const named = (name) => find('[aria-label="' + name + '"]')
const button = (name) => all('button').find((el) => (el.ariaLabel ?? el.textContent.trim()) === name)
const point = (day) => find('button[aria-label^="' + day + '"]')

it('partitions only known inputs, treating missing cache information separately from measured zeroes', () => {
  const amounts = {
    knownInputTokens: 2850,
    cacheReadTokens: 1900,
    cacheMissTokens: 660,
    comparableInputTokens: 2500,
    comparableCacheReadTokens: 1860,
    comparableAttempts: 4,
  }
  expect(inputPartition(amounts)).toEqual({ hit: 1860, miss: 640, unknown: 350 })
  expect(
    inputPartition({
      ...amounts,
      comparableAttempts: 0,
      comparableInputTokens: null,
      comparableCacheReadTokens: null,
    }),
  ).toEqual({ hit: 0, miss: 0, unknown: 2850 })
  expect(inputPartition({ ...amounts, comparableCacheReadTokens: 0 })).toEqual({
    hit: 0,
    miss: 2500,
    unknown: 350,
  })
  for (const patch of [
    { knownInputTokens: null },
    { knownInputTokens: 20 },
    { comparableInputTokens: null },
    { comparableCacheReadTokens: 3000 },
    { comparableCacheReadTokens: -1 },
  ]) {
    expect(inputPartition({ ...amounts, ...patch })).toBeUndefined()
  }
})

function expectCovered(el, value, coverage) {
  expect(el.firstChild.textContent).toBe(value)
  expect(el.querySelector('small').textContent).toBe(coverage)
  expect(el.textContent).toBe(value + coverage)
}

async function click(target) {
  const el = typeof target === 'string' ? button(target) : target
  expect(el, 'Missing button ' + target).toBeTruthy()
  expect(el.disabled).toBe(false)
  await act(async () => el.click())
}

async function choose(label, text) {
  const select = named(label)
  const option = Array.from(select.options).find((o) => o.textContent === text)
  expect(option, 'Missing option ' + text).toBeDefined()
  await act(async () => {
    select.value = option.value
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}

async function openRequests() {
  const summary = all('summary').find((s) => s.textContent === '逐筆模型請求與重試')
  expect(summary.parentElement.open).toBe(false)
  await act(async () => {
    const toggled = new Promise((resolve) =>
      summary.parentElement.addEventListener('toggle', resolve, { once: true }),
    )
    summary.click()
    await toggled
  })
}

const connection = { profile: 'north', protocol: 'openai-responses' }
const otherProtocol = { ...connection, protocol: 'anthropic-messages' }
const otherProfile = { ...connection, profile: 'south' }
const model = 'deepseek-flash'
const route = { connection, model }
const sessionId = 's-one'
const date = '2026-06-12'
const week = { from: '2026-06-07', through: '2026-06-13' }
const singleDay = { from: date, through: date, ...route }
const reported = {
  attempts: 1,
  knownInputTokens: 120,
  cacheReadTokens: 60,
  cacheMissTokens: 60,
  outputTokens: 10,
  totalTokens: 130,
  comparableAttempts: 1,
  cacheHitRate: 0.5,
  comparableInputTokens: 120,
  comparableCacheReadTokens: 60,
}
const missingHit = {
  attempts: 1,
  knownInputTokens: 40,
  cacheReadTokens: null,
  cacheMissTokens: null,
  outputTokens: 10,
  totalTokens: 50,
  comparableAttempts: 0,
  cacheHitRate: null,
}
const hitOnly = {
  attempts: 1,
  knownInputTokens: null,
  cacheReadTokens: 15,
  cacheMissTokens: null,
  outputTokens: null,
  totalTokens: null,
  comparableAttempts: 0,
  cacheHitRate: null,
}
// The first attempt had no measurements. The retry explicitly reported zero hits and output.
const zero = {
  attempts: 2,
  knownInputTokens: 80,
  cacheReadTokens: 0,
  cacheMissTokens: 80,
  outputTokens: 0,
  totalTokens: 80,
  comparableAttempts: 1,
  cacheHitRate: 0,
  comparableInputTokens: 80,
  comparableCacheReadTokens: 0,
  inputReports: 1,
  cacheReadReports: 1,
  cacheMissReports: 1,
  outputReports: 1,
  totalReports: 1,
}
const north = {
  attempts: 3,
  knownInputTokens: 200,
  cacheReadTokens: 60,
  cacheMissTokens: 140,
  outputTokens: 10,
  totalTokens: 210,
  comparableAttempts: 2,
  cacheHitRate: 0.3,
  comparableInputTokens: 200,
  comparableCacheReadTokens: 60,
  inputReports: 2,
  cacheReadReports: 2,
  cacheMissReports: 2,
  outputReports: 2,
  totalReports: 2,
}
const combined = {
  ...north,
  attempts: 5,
  knownInputTokens: 240,
  cacheReadTokens: 75,
  outputTokens: 20,
  totalTokens: 260,
  inputReports: 3,
  cacheReadReports: 3,
  outputReports: 3,
  totalReports: 3,
}
const sessions = [zero, reported, missingHit, hitOnly].map((usage, i) => ({
  sessionId: [sessionId, 's-two', 's-three', 's-four'][i],
  title: '範例',
  usage,
}))
// Put the target last so a lookup by just profile or model selects the wrong route.
const providers = [
  { ...otherProfile, usage: hitOnly },
  { ...otherProtocol, usage: missingHit },
  { ...connection, usage: north },
]
const routes = providers.map(({ profile, protocol }) => ({ profile, protocol, model }))
const calendar = (values) =>
  ['07', '08', '09', '10', '11', '12', '13'].map((d) => ({ day: '2026-06-' + d, usage: values[d] ?? null }))
const initial = {
  period: 7,
  timeZone: 'UTC',
  filter: week,
  routes,
  providers,
  sessions,
  sessionOptions: sessions.map(({ sessionId, title }) => ({ sessionId, title, receipts: 1 })),
  modelWork: { receipts: 0, unconfirmed: 0 },
  usage: { ...combined, models: providers.map(({ usage, ...pair }) => ({ ...pair, model, ...usage })) },
  days: calendar({ 10: reported, 11: missingHit, 12: zero, 13: hitOnly }),
}

function focused(filter, id) {
  const oneDay = filter.from === date
  const usage = id || oneDay ? zero : north
  return {
    ...initial,
    filter,
    sessionId: id,
    providers: [{ ...connection, usage }],
    sessions: sessions.slice(0, id || oneDay ? 1 : 2),
    usage: { ...usage, models: [{ ...connection, model, ...usage }] },
    days: oneDay ? [{ day: date, usage: zero }] : calendar({ 10: id ? null : reported, 12: zero }),
  }
}

const alternate = {
  ...initial,
  filter: { ...week, connection: otherProtocol },
  providers: [{ ...otherProtocol, usage: missingHit }],
  usage: { ...missingHit, models: [{ ...otherProtocol, model, ...missingHit }] },
  sessions: [sessions[2]],
  days: calendar({ 11: missingHit }),
}

async function mount(...responses) {
  const listeners = new Set()
  const reads = [],
    releases = [],
    unexpected = []
  const requests = vi.fn()
  const savePrices = vi.fn()
  onTestFinished(() => expect(unexpected).toEqual([]))
  const bridge = {
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async request(method, params) {
      if (method === 'usage/cache-comparison') return { enabled: false, revision: 0 }
      if (method === 'usage/overview') {
        if (params.release) {
          releases.push(params)
          return true
        }
        reads.push(params)
        if (reads.length === 1) return initial
        if (responses.length) return responses.shift()
      }
      if (method === 'usage/requests') {
        const page = requests(params)
        if (page) return page
      }
      if (method === 'usage/save-prices') {
        const saved = savePrices(params)
        if (saved) return saved
      }
      unexpected.push([method, params])
      throw Error('Unexpected bridge request: ' + method)
    },
  }
  await act(async () => root.render(<UsageStatistics bridge={bridge} workspace="/fixture" />))
  return { reads, requests, releases, listeners, savePrices }
}

it('isolates like-named providers by protocol and like-named models by the full route', async () => {
  const { reads } = await mount(focused({ ...week, connection }), focused({ ...week, ...route }), initial)
  const options = (name) => Array.from(named(name).options, (o) => o.textContent)
  const target = 'north · OpenAI Responses'
  const names = ['south · OpenAI Responses', 'north · Anthropic Messages', target]
  expect(options('用量供應商')).toEqual(['全部供應商', ...names])
  expect(options('用量模型')).toEqual(['全部模型', ...names.map((name) => model + ' · ' + name)])
  await click('按模型')
  const rows = all('table[aria-label="模型用量明細"] tbody tr')
  const hits = rows.map((tr) => [
    tr.querySelector('button').title,
    tr.querySelector('[data-col="hit"]').firstChild.textContent,
  ])
  expect(hits).toEqual([
    [model + ' · ' + target, '60'],
    [model + ' · ' + names[1], '未回報'],
    [model + ' · ' + names[0], '15'],
  ])
  await choose('用量供應商', target)
  expect(options('用量模型')).toEqual(['全部模型', model + ' · ' + target])
  expectCovered(find('.neo-trend-total'), '210', '2／3 次')
  await click(named('模型用量明細').querySelector('tbody button'))
  expect(button('按會話').ariaPressed).toBe('true')
  expect(named('用量模型').selectedOptions[0].textContent).toBe(model + ' · ' + target)
  await choose('用量供應商', '全部供應商')
  expect(named('用量模型').selectedOptions[0].textContent).toBe('全部模型')
  expect(named('供應商用量明細').tBodies[0].rows).toHaveLength(3)
  expect(reads.map((r) => r.query)).toStrictEqual([
    { period: 7 },
    { period: 7, connection },
    { period: 7, ...route },
    { period: 7 },
  ])
})

it('uses local calendar distance for sparse all-time activity and does not bridge unreported days', async () => {
  const days = ['2026-06-01', '2026-06-02', '2026-06-07'].map((day) => ({ day, usage: reported }))
  await mount({ ...initial, days, period: 'all', filter: {} })
  await choose('用量期間', '所有時間')
  expect(parseFloat(point('2026-06-02').style.left)).toBeCloseTo(100 / 12, 3)
  expect(all('.neo-trend-tick').map((n) => n.textContent)).toEqual([
    '6/1',
    '6/2',
    '6/3',
    '6/4',
    '6/5',
    '6/6',
    '6/7',
  ])
  expect(all('[data-series=hit] > g')).toHaveLength(2)
  await click('長條圖')
  const positions = all('[data-series=hit] rect').map((r) => Number(r.getAttribute('x')))
  expect((positions[2] - positions[1]) / (positions[1] - positions[0])).toBeCloseTo(5)
})

it('keeps all reported hits separate from the rate numerator, gaps and measured zeroes', async () => {
  const { reads } = await mount()
  const ring = find('.neo-cache-read')
  expect(find('.neo-usage-overview').open).toBe(false)
  await act(async () => find('.neo-usage-overview > summary').click())
  expect(find('.neo-usage-overview').open).toBe(true)
  expect(ring.querySelector('strong').textContent).toBe('75')
  expect(ring.querySelector('small').textContent).toBe('已知命中 Token')
  expect(ring.title).toBe('60 ÷ 200 個可核對輸入 Token')
  expect(find('.neo-usage-notes').textContent).toContain('命中率按 60 ÷ 200 個可核對輸入 Token 計算')
  expect(find('tfoot [data-col="rate"]').title).toBe(ring.title)
  expect(find('.neo-usage-breakdown .neo-usage-note').textContent).toContain('各欄依實際回報分別加總')
  expect(document.body.textContent).not.toContain('命中已計入輸入')
  expect(find('.neo-hit [data-kind="hit"]').textContent).toBe('可核對命中率30%')
  expectCovered(button('顯示快取命中趨勢').querySelector('b'), '75', '3／5 次')
  expectCovered(find('.neo-trend-total'), '260', '3／5 次')
  expect(point('2026-06-09').ariaDisabled).toBe('true')
  await click(point('2026-06-09'))
  expect(point('2026-06-11').ariaLabel).toContain('快取命中 未回報')
  expect(point('2026-06-11').ariaLabel).toContain('命中率 無法計算')
  expect(point(date).ariaLabel).toContain('快取命中 0，輸出 0，命中率 0%')
  await act(async () => point('2026-06-11').focus())
  const hint = () => find('.neo-trend-tip [data-kind="hit"] strong').textContent
  expect(hint()).toBe('未回報')
  await act(async () => {
    document.activeElement.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    )
  })
  expect(document.activeElement).toBe(point(date))
  expect(hint()).toBe('0')

  const series = () => all('svg [data-series]').map((g) => g.dataset.series)
  expect(series()).toEqual(['input', 'hit', 'output'])
  await click('顯示快取命中趨勢')
  expect(button('顯示快取命中趨勢').ariaPressed).toBe('false')
  expect(series()).toEqual(['input', 'output'])
  await click('顯示輸入趨勢')
  expect(button('顯示輸出趨勢').ariaDisabled).toBe('true')
  await click('顯示輸出趨勢')
  expect(series()).toEqual(['output'])
  await click('顯示快取命中趨勢')
  await click('長條圖')
  expect(button('長條圖').ariaPressed).toBe('true')
  expect(series()).toEqual(['hit', 'output'])
  expect(all('[data-series="hit"] rect')).toHaveLength(3)
  expect(reads).toHaveLength(1)
})

it('marks a priced subscription plus an unpriced attempt as a known subtotal', async () => {
  const price = {
    attempts: 2,
    pricedAttempts: 1,
    unpricedAttempts: 1,
    partialAttempts: 0,
    billingAttempts: { api: 1, subscription: 1, unknown: 0 },
    costs: [{ currency: 'USD', amount: 0.25 }],
  }
  await mount({
    ...focused({ from: date, through: date }),
    pricing: { ...price, providers: [{ ...connection, ...price }] },
  })
  await click(point(date))
  const table = named('供應商用量明細')
  for (const section of [table.tBodies[0], table.tFoot]) {
    const cost = section.querySelector('[data-col="price"]').textContent
    expect(cost).toContain('USD 0.25')
    expect.soft(cost).toContain('已知小計')
  }
})

it('does not label a zero-attempt total as a subscription when the only session failed to load', async () => {
  await mount({
    ...initial,
    issues: 1,
    days: [],
    providers: [],
    sessions: [{ sessionId, issue: 'unavailable' }],
    usage: { attempts: 0, comparableAttempts: 0, models: [] },
    pricing: {
      attempts: 0,
      pricedAttempts: 0,
      billingAttempts: { api: 0, subscription: 0, unknown: 0 },
      costs: [],
    },
  })
  await click('重新整理')
  await click('按會話')
  const table = named('會話用量明細')
  expect(table.tBodies[0].textContent).toContain('來源無法讀取')
  expect(table.tFoot.querySelector('[data-col="price"]').textContent).not.toContain('訂閱')
})

it('distinguishes two zero outputs from one zero and one missing output in tooltips and CSV', async () => {
  // Only the second output report differs. Input and cache coverage stay identical.
  const both = { ...zero, outputReports: 2 }
  const report = {
    ...initial,
    days: calendar({ 11: both, 12: zero }),
    sessions: [
      { sessionId: 'both', usage: both },
      { sessionId: 'partial', usage: zero },
    ],
  }
  await mount(report)
  await click('重新整理')
  const output = () => find('.neo-trend-tip [data-kind="output"]')
  await act(async () => point('2026-06-11').focus())
  expect(output().querySelector('strong').textContent).toBe('0')
  expect(output().textContent).not.toContain('1／2')
  expect(point('2026-06-11').ariaLabel).not.toContain('輸出已回報 1／2')
  await act(async () => point(date).focus())
  expect(output().querySelector('strong').textContent).toBe('0')
  expect.soft(output().querySelector('small')?.textContent).toBe('1／2 次')
  expect(point(date).ariaLabel).toContain('輸出已回報 1／2')

  const csv = usageCsv(usageGroups(report, 'sessions'), 'sessions', report)
  const [header, ...rows] = csv
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(','))
  const column = (label) => rows.map((cells) => cells[header.indexOf('"' + label + '"')])
  expect(column('會話 ID')).toEqual(['"both"', '"partial"'])
  expect(column('輸出')).toEqual(['0', '0'])
  expect(column('嘗試次數')).toEqual(['2', '2'])
  expect(column('輸出回報次數')).toEqual(['2', '1'])
})

const referenceFor = { inputId: 'sample', start: 2, step: 3, purpose: 'turn', contextRetry: 1 }
const priceCursor = 'u1.0.' + 'a'.repeat(64)
const measured = { input: 80, cacheRead: 0, cacheMiss: 80, cacheWrite: null, output: 0, total: 80 }
const row = {
  ...connection,
  model,
  ...referenceFor,
  outcome: 'end',
  recordedAt: date + 'T08:00:00.000Z',
  totals: measured,
  coverage: { input: 1, cacheRead: 1, cacheMiss: 1, cacheWrite: 0, output: 1, total: 1 },
  attempts: [
    {
      attempt: 1,
      state: 'missing',
      input: null,
      cacheRead: null,
      cacheMiss: null,
      cacheWrite: null,
      output: null,
      total: null,
    },
    { attempt: 2, state: 'complete', ...measured },
  ],
  pricing: { state: 'unpriced', billing: 'unknown' },
  referenceAvailable: true,
}
const page = { sessionId, priceCursor, rows: [row], offset: 0, totalRequests: 1, next: null }
const publicReference = {
  quotedModel: model,
  scenarios: ['off-peak', 'peak'].map((id, i) => ({
    id,
    rates: { input: i + 1, cacheRead: 0.1, output: 2 },
    currency: 'USD',
    cost: (i + 1) * 0.00008,
    cacheReadDifference: 0,
  })),
}

it('carries the selected session, route and day into requests and public pricing, then returns to the week', async () => {
  const range = { ...week, ...route }
  const detailVersion = 'b'.repeat(64)
  const { reads, requests } = await mount(
    focused(range),
    focused(range, sessionId),
    { ...focused(singleDay, sessionId), detailVersion },
    focused(range, sessionId),
  )
  await choose('用量模型', model + ' · north · OpenAI Responses')
  expect(named('用量供應商').selectedOptions[0].textContent).toBe('north · OpenAI Responses')
  await click('按供應商')
  expect(named('供應商用量明細').tBodies[0].rows).toHaveLength(1)
  await click('按會話')
  const table = named('會話用量明細')
  expect(Array.from(table.querySelectorAll('tbody button'), (b) => b.title)).toEqual([
    '範例 · s-two',
    '範例 · s-one',
  ])
  await click(table.querySelector('[title="範例 · s-one"]'))
  expect(named('用量統計範圍').value).toBe(sessionId)
  expect(button('按模型').ariaPressed).toBe('true')
  await click(point(date))
  expect(all('[data-day-index]')).toHaveLength(1)
  expect(find('.neo-usage-heading p').textContent).toContain(date)
  expect(find('.neo-cache-read strong').textContent).toBe('0')
  expect(requests).not.toHaveBeenCalled()

  const previous = Promise.withResolvers()
  requests
    .mockReturnValueOnce(previous.promise)
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, rows: [{ ...row, publicReference }] })
    .mockResolvedValueOnce(page)
  await openRequests()
  await choose('請求用途', '主回合')
  await act(async () => previous.reject(Error('Previous request failed')))
  expect(find('[role="alert"]')).toBeNull()
  const request = named('逐筆模型請求').tBodies[0].rows[0]
  expectCovered(request.cells[2], '0', '1／2 次')
  await click(request.querySelector('button'))
  const attempts = named('每次模型嘗試的用量').tBodies[0]
  expect(Array.from(attempts.rows, (tr) => Array.from(tr.cells, (cell) => cell.textContent))).toEqual([
    ['第 1 次', '未回報', '未回報', '未回報', '未回報', '未回報', '未回報', '未回報'],
    ['第 2 次', '80', '0', '80', '未回報', '0', '80', '可核對總量'],
  ])
  await click('用 DeepSeek 公開牌價試算')
  const quotes = named('尖峰與離峰價目比較').tBodies[0].rows
  expect(Array.from(quotes, (tr) => [tr.cells[0].textContent, tr.cells[4].textContent])).toEqual([
    ['離峰', 'USD 0.00008'],
    ['尖峰', 'USD 0.00016'],
  ])
  await click('返回期間趨勢')
  expect(all('[data-day-index]')).toHaveLength(7)
  expect(button('返回期間趨勢')).toBeUndefined()
  expect(named('DeepSeek 公開牌價試算')).toBeNull()
  await openRequests()
  expect(named('請求用途').value).toBe('')
  const base = { sessionId, limit: 12, prices: 'configured' }
  const day = { ...base, filter: { ...singleDay, timeZone: 'UTC' }, expectedVersion: detailVersion }
  expect(requests.mock.calls).toStrictEqual([
    [day],
    [{ ...day, purpose: 'turn' }],
    [{ ...day, purpose: 'turn', prices: 'deepseek-public', referenceFor, cursor: priceCursor }],
    [{ ...base, filter: { ...range, timeZone: 'UTC' } }],
  ])
  const selected = { period: 7, ...route, sessionId }
  expect(reads.map((r) => r.query)).toStrictEqual([
    { period: 7 },
    { period: 7, ...route },
    selected,
    { ...selected, date },
    selected,
  ])
})

it('drops a vanished route and its day on refresh while retaining the chosen period', async () => {
  const period = 'all'
  const history = focused(route)
  const { reads } = await mount(
    focused({ ...week, ...route }),
    { ...history, period, days: history.days.filter((d) => d.usage) },
    { ...focused(singleDay), period },
    { missing: true },
    {
      ...alternate,
      period,
      filter: {},
      routes: [{ ...otherProtocol, model }],
      sessionOptions: [initial.sessionOptions[2]],
      days: alternate.days.filter((d) => d.usage),
    },
  )
  await choose('用量模型', model + ' · north · OpenAI Responses')
  await choose('用量期間', '所有時間')
  await click(point(date))
  expect(button('返回期間趨勢')).toBeDefined()
  await click('重新整理')
  expect(reads.map((r) => r.query)).toStrictEqual([
    { period: 7 },
    { period: 7, ...route },
    { period, ...route },
    { period, ...route, date },
    { period, ...route, date },
    { period },
  ])
  expect(named('用量期間').value).toBe('all')
  expect(named('用量供應商').value).toBe('')
  expect(named('用量模型').value).toBe('')
  expect(button('返回期間趨勢')).toBeUndefined()
  expect(button('按供應商').ariaPressed).toBe('true')
  expect(find('[role="status"]').textContent).toContain('原先選擇已不存在')
  expect(find('.neo-cache-read strong').textContent).toBe('未回報')
})

it.each(['resolve', 'reject'])('ignores a late overview %s after switching providers', async (outcome) => {
  const old = Promise.withResolvers()
  const { reads } = await mount(old.promise, focused({ ...week, connection }))
  await choose('用量供應商', 'north · Anthropic Messages')
  expect(find('.neo-usage-statistics').ariaBusy).toBe('true')
  await choose('用量供應商', 'north · OpenAI Responses')
  expect(find('.neo-usage-statistics').ariaBusy).toBe('false')
  expect(reads.map((r) => r.query)).toStrictEqual([
    { period: 7 },
    { period: 7, connection: otherProtocol },
    { period: 7, connection },
  ])
  await act(async () => {
    if (outcome === 'reject') old.reject(Error('Previous selection failed'))
    else old.resolve(alternate)
  })
  expect(find('[role="alert"]')).toBeNull()
  expect(find('.neo-usage-statistics').ariaBusy).toBe('false')
  expect(named('模型用量明細').querySelector('tbody button').title).toBe(
    model + ' · north · OpenAI Responses',
  )
  expectCovered(find('.neo-trend-total'), '210', '2／3 次')
})

const priceList = (revision, input, output = 5) => ({
  revision,
  catalog: [{ ...connection, model, billing: 'api', rates: { currency: 'USD', input, output } }],
})

async function editOutputPrice(value) {
  const field = named('輸出單價')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(field, value)
    field.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

async function openPriceDraft(next, saved) {
  const view = await mount(
    { ...initial, priceList: priceList(1, 2) },
    { ...initial, priceList: next },
    { ...initial, priceList: saved },
  )
  view.savePrices.mockResolvedValueOnce(saved)
  await click('重新整理')
  await click('編輯模型價目')
  await editOutputPrice('7')
  return view
}

it('blocks a stale price draft until the user reloads prices from another window', async () => {
  const { listeners, savePrices } = await openPriceDraft(priceList(2, 3), priceList(3, 3, 8))
  await act(async () => {
    for (const listener of listeners) listener({ type: 'usage/prices-changed', revision: 2 })
  })
  await click('更新用量')
  expect(named('一般輸入').value).toBe('2')
  expect(named('輸出單價').value).toBe('7')
  expect(named('用量費用估算').textContent).toContain('價目已更新')
  expect(button('重新載入價目')).toBeDefined()
  expect(button('移除價目').disabled).toBe(true)
  expect(button('儲存價目').disabled).toBe(true)
  await act(async () => find('.neo-price-editor').requestSubmit())
  await act(async () => button('儲存價目').click())
  expect(savePrices).not.toHaveBeenCalled()

  await click('重新載入價目')
  expect(named('一般輸入').value).toBe('3')
  expect(named('輸出單價').value).toBe('5')
  await editOutputPrice('8')
  await click('儲存價目')
  expect(savePrices.mock.calls).toStrictEqual([[priceList(2, 3, 8)]])
})

it('keeps a price draft across a refresh with the same price revision', async () => {
  const { savePrices } = await openPriceDraft(priceList(1, 2), priceList(2, 2, 7))
  await click('重新整理')
  expect(named('輸出單價').value).toBe('7')
  expect(named('用量費用估算').textContent).not.toContain('價目已更新')
  expect(button('重新載入價目')).toBeUndefined()
  await click('儲存價目')
  expect(savePrices.mock.calls).toStrictEqual([[priceList(1, 2, 7)]])
})

it('releases each view and removes subscriptions even when leaving during a refresh', async () => {
  const refresh = Promise.withResolvers()
  const { reads, releases, listeners } = await mount(focused({ ...week, ...route }), refresh.promise)
  const first = reads[0].viewId
  expect(first).toEqual(expect.any(String))
  await choose('用量模型', model + ' · north · OpenAI Responses')
  expect(reads[1].viewId).toBe(first)
  expect(releases).toEqual([])
  await act(async () => {
    for (const listener of listeners) listener({ type: 'usage/prices-changed' })
  })
  expect(reads).toHaveLength(2)
  await click('更新用量')
  const second = reads[2].viewId
  expect(second).toEqual(expect.any(String))
  expect(second).not.toBe(first)
  expect(reads[2].query).toStrictEqual({ period: 7, ...route })
  expect(releases).toStrictEqual([{ viewId: first, release: true }])
  expect(listeners.size).toBeGreaterThan(0)
  await act(async () => root.render(null))
  await act(async () => refresh.resolve({ missing: true }))
  expect(listeners.size).toBe(0)
  expect(releases).toStrictEqual([
    { viewId: first, release: true },
    { viewId: second, release: true },
  ])
  expect(reads).toHaveLength(3)
})

it('preserves the selected day and model if a midnight refresh shifts it out of the relative window', async () => {
  const stale = Promise.withResolvers()
  const { reads } = await mount(focused({ ...week, ...route }), focused(singleDay), stale.promise, {
    ...focused(singleDay),
    period: 'all',
  })
  await choose('用量模型', model + ' · north · OpenAI Responses')
  await click(point(date))
  await click('重新整理')
  await act(async () => stale.reject(Object.assign(new Error('shifted'), { code: 'INVALID_USAGE_FILTER' })))
  expect(reads.at(-1).query).toEqual({ period: 'all', ...route, date })
  expect(named('用量期間').value).toBe('all')
  expect(find('.neo-usage-heading p').textContent).toContain(date)
})

it('opens a high-miss request from a day with no prior session selection and never widens the price lookup', async () => {
  const digest = 'c'.repeat(64),
    expectedVersion = 'b'.repeat(64)
  const picked = {
    ...row,
    sessionId,
    at: row.recordedAt,
    digest,
    expectedVersion,
    attempts: 2,
    cacheMissTokens: 80,
    cacheMissReports: 1,
  }
  const response = {
    ...initial,
    highestMisses: [picked],
    days: [{ day: date, usage: zero }],
    filter: { from: date, through: date },
  }
  const { requests } = await mount(response)
  requests.mockResolvedValueOnce(page).mockResolvedValueOnce({ ...page, rows: [{ ...row, publicReference }] })
  await click(point(date))
  expect(requests).not.toHaveBeenCalled()
  const item = find('.neo-miss-row')
  expect(item.textContent).toContain('80 Token')
  expect(item.textContent).toContain('1／2 次')
  await click(item)
  expect(find('.neo-misses .neo-request-detail')).toBeTruthy()
  expect(requests.mock.calls[0][0]).toMatchObject({
    sessionId,
    expectedVersion,
    receipt: digest,
    filter: { from: date, through: date, timeZone: 'UTC' },
  })
  await click('用 DeepSeek 公開牌價試算')
  expect(requests.mock.calls[1][0]).toMatchObject({
    receipt: digest,
    expectedVersion,
    prices: 'deepseek-public',
    referenceFor,
  })
  await click(item)
  expect(find('.neo-misses .neo-request-detail')).toBeNull()
})

it('opens a dated receipt when only misses are available and formats time in the report zone', async () => {
  const partial = { cacheMissTokens: 120, cacheMissReports: 1, comparableAttempts: 0, attempts: 1 }
  const stamp = '2026-06-11T16:05:00.000Z'
  const item = {
    day: date,
    sessionId,
    step: 7,
    model,
    ...connection,
    at: stamp,
    cacheMissTokens: 120,
    cacheMissReports: 1,
    attempts: 1,
    digest: 'a'.repeat(64),
    expectedVersion: 'b'.repeat(64),
    purpose: 'turn',
  }
  const daily = {
    ...initial,
    timeZone: 'Asia/Hong_Kong',
    filter: { from: date, through: date },
    highestMisses: [item],
    days: [{ day: date, usage: partial }],
  }
  const { reads } = await mount({ ...initial, days: calendar({ 12: partial }) }, daily)
  await click('重新整理')
  expect(point(date).ariaLabel).toContain('未命中 120')
  await click(point(date))
  expect(reads.at(-1).query.date).toBe(date)
  expect(find('.neo-miss-row time').textContent).toContain('00:05')
  expect(find('.neo-miss-row time').textContent).toContain('12日')
  expect(find('.neo-miss-count strong').textContent).toBe('120')
})

it('distinguishes reported zero, unreported values and overflow in the chart and CSV', async () => {
  const none = {
    ...zero,
    attempts: 1,
    knownInputTokens: 0,
    cacheMissTokens: 0,
    totalTokens: 0,
    comparableInputTokens: 0,
    cacheHitRate: null,
  }
  const overflow = {
    ...none,
    knownInputTokens: null,
    comparableInputTokens: null,
    cacheMissTokens: null,
    totalTokens: null,
  }
  const report = {
    ...initial,
    usage: { ...none, models: [] },
    sessions: [none, hitOnly, overflow].map((usage, i) => ({ sessionId: 'row' + i, usage })),
  }
  await mount(report)
  await click('重新整理')
  expect(find('.neo-cache-read').title).toContain('輸入為零')
  const [header, ...rows] = usageCsv(usageGroups(report, 'sessions'), 'sessions', report)
    .split(/\r?\n/)
    .map((l) => l.split(','))
  const col = (name) => rows.map((c) => c[header.indexOf('"' + name + '"')])
  expect(col('命中率')).toEqual(['"無法計算"', '"未回報"', '"無法計算"'])
  expect(col('輸入')).toEqual(['0', '"未回報"', '"超出範圍"'])
  expect(col('快取命中')).toEqual(['0', '15', '0'])
})

it('renders a large retry total without rounding it to a different count', async () => {
  const item = {
    model,
    sessionId,
    ...connection,
    at: date + 'T00:00:00Z',
    cacheMissTokens: null,
    cacheMissExact: '9007199254740993',
    cacheMissReports: 2,
    attempts: 2,
    digest: 'b'.repeat(64),
    purpose: 'turn',
  }
  await mount({ ...initial, highestMisses: [item] })
  await click('重新整理')
  expect(find('.neo-miss-count strong').textContent).toBe('9,007,199,254,740,993')
})

it('detects a restored price catalog with a reused revision and pins the reload to its actual contents', async () => {
  const original = { ...initial, priceList: priceList(1, 2), priceStamp: 'a'.repeat(64) }
  const restored = { ...initial, priceList: priceList(1, 3), priceStamp: 'b'.repeat(64) }
  const { savePrices } = await mount(original, restored, { ...initial, priceList: priceList(2, 3, 8) })
  savePrices.mockResolvedValueOnce(priceList(2, 3, 8))
  await click('重新整理')
  await click('編輯模型價目')
  await editOutputPrice('7')
  await click('重新整理')
  expect(button('儲存價目').disabled).toBe(true)
  await click('重新載入價目')
  await editOutputPrice('8')
  await click('儲存價目')
  expect(savePrices.mock.calls).toStrictEqual([[{ ...priceList(1, 3, 8), priceStamp: restored.priceStamp }]])
})
