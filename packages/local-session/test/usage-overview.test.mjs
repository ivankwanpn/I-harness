import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { createUsageSummary } from '@ih-neo/model-usage'
import { summarizeUsagePricing } from '@ih-neo/usage-pricing'
import { createUsageRequestReader } from '../src/usage-requests.mjs'
import { createUsageView, readUsageSource } from '../src/usage-view.mjs'

const connection = { profile: 'work', protocol: 'openai-responses' }
const route = { ...connection, model: 'large' }
const rates = { currency: 'USD', input: 2, cacheRead: 1, cacheWrite: 'input', output: 4 }
const priceList = {
  revision: 5,
  catalog: [
    { ...route, billing: 'api', rates },
    { ...route, model: 'small', billing: 'api', rates: { ...rates, currency: 'HKD' } },
    { ...route, profile: 'unused', billing: 'subscription' },
  ],
}
const date = '2026-06-15'
const local = (time) => new Date(time).toISOString()
const at = local(date + 'T18:00:00')
const selected = { period: 7, connection, model: route.model, date }
const sha = (value) => createHash('sha256').update(value).digest('hex')
const tokens = (inputTokens, cacheReadTokens = 0, outputTokens = 0) => ({
  inputTokens,
  cacheReadTokens,
  outputTokens,
  inputTokenSemantics: 'includes-cache',
})

function row(inputId, time, fields = {}) {
  const receipt = {
    version: 1,
    sessionId: 'a',
    inputId,
    start: 1,
    step: 1,
    purpose: 'turn',
    outcome: 'end',
    ...route,
    attempts: [tokens(1000)],
    ...fields,
  }
  return { receipt, point: { at: time, digest: sha(JSON.stringify([receipt, time])) } }
}

function port(id, foreground, background = [], unconfirmed = 0) {
  const birth = sha(id)
  return {
    id,
    birth,
    scope: 'workspace',
    title: 'Session ' + id,
    signal: new AbortController().signal,
    readPrices: async () => structuredClone(priceList),
    ledger: {
      async visit(accept) {
        for (const { receipt, point } of foreground) accept(receipt, point)
      },
    },
    jobs: {
      async usage(sessionId, digest, accept) {
        expect([sessionId, digest]).toEqual([id, birth])
        for (const { receipt, point } of background) accept(receipt, { ...point, trigger: 'goal-review' })
        return { receipts: background.length, unconfirmed }
      },
    },
  }
}

async function overview(...ports) {
  const sources = await Promise.all(ports.map(readUsageSource))
  return createUsageView({ sources, at, issues: 0, priceList: structuredClone(priceList) })
}

function mixed() {
  const original = row('shared', local(date + 'T09:00:00'), {
    outcome: 'failed',
    attempts: [tokens(100, 40, 10)],
  })
  const retry = row('shared', local(date + 'T10:00:00'), {
    contextRetry: 1,
    attempts: [tokens(50), tokens(150, 100, 25)],
  })
  const review = row('review', local(date + 'T11:00:00'), {
    purpose: 'review',
    attempts: [tokens(200, 60, 15)],
  })
  const a = port(
    'a',
    [
      original,
      retry,
      row('other-model', at, { model: 'small' }),
      row('other-profile', at, { profile: 'home' }),
      row('yesterday', local('2026-06-14T23:59:59')),
    ],
    [review, row('other-protocol', at, { purpose: 'review', protocol: 'openai-compatible' })],
    2,
  )
  const b = port('b', [row('shared', at, { sessionId: 'b' })], [], 1)
  return { a, b }
}

it('counts the same coordinates in different sessions and prices both kinds of retry and review work', async () => {
  const { a, b } = mixed()
  const view = await overview(a, b)
  const report = view.select(selected)
  expect(report.usage).toMatchObject({
    steps: 4,
    attempts: 5,
    knownInputTokens: 1500,
    outputTokens: 50,
    totalTokens: 1550,
    cacheReadTokens: 200,
    cacheMissTokens: 1300,
    cacheHitRate: 200 / 1500,
  })
  expect(report.sessions).toMatchObject([
    {
      sessionId: 'a',
      usage: { steps: 3, attempts: 4, totalTokens: 550 },
      modelWork: { receipts: 1, unconfirmed: 2 },
    },
    {
      sessionId: 'b',
      usage: { steps: 1, attempts: 1, totalTokens: 1000 },
      modelWork: { receipts: 0, unconfirmed: 1 },
    },
  ])
  expect(report.modelWork).toEqual({ receipts: 1, unconfirmed: 3 })
  expect(report.priceList).toStrictEqual(priceList)
  const costs = [{ currency: 'USD', amount: 0.003 }]
  expect(report.pricing).toMatchObject({
    attempts: 5,
    pricedAttempts: 5,
    costs,
    providers: [{ ...connection, attempts: 5, costs }],
    models: [{ ...route, attempts: 5, costs }],
    sessions: [
      { sessionId: 'a', costs: [{ currency: 'USD', amount: 0.001 }] },
      { sessionId: 'b', costs: [{ currency: 'USD', amount: 0.002 }] },
    ],
  })
  const { models, ...totals } = report.usage
  expect(models).toEqual([{ ...route, ...totals }])
  expect(report.providers).toEqual([{ ...connection, usage: totals }])
  expect(report.days).toEqual([{ day: date, usage: totals }])

  const bothModels = view.select({ period: 7, connection, date })
  expect(bothModels.usage.totalTokens).toBe(2550)
  expect(bothModels.pricing.providers).toMatchObject([
    { ...connection, attempts: 6, costs: [{ currency: 'HKD', amount: 0.002 }, ...costs] },
  ])
})

it('uses the selected date and exact route for the session page, including job origins and prices', async () => {
  const { a, b } = mixed()
  const view = await overview(a, b)
  const report = view.select({ ...selected, sessionId: 'a' })
  expect(report.filter).toEqual({ from: date, through: date, connection, model: route.model })
  expect(report.sessions.map((s) => s.sessionId)).toEqual(['a'])
  expect(report.usage).toMatchObject({ steps: 3, attempts: 4, totalTokens: 550, cacheHitRate: 0.4 })
  expect(report.modelWork).toEqual({ receipts: 1, unconfirmed: 2 })
  expect(report.pricing.costs).toEqual([{ currency: 'USD', amount: 0.001 }])
  const page = createUsageRequestReader()
  const query = { filter: report.filter, prices: 'configured', limit: 2 }
  const first = await page(a, query)
  expect(first).toMatchObject({
    sessionId: 'a',
    totalRequests: 3,
    unconfirmedJobs: 2,
    priceRevision: priceList.revision,
    rows: [
      { inputId: 'review', origin: 'goal-review', totals: { total: 215 }, pricing: { cost: 0.0004 } },
      {
        inputId: 'shared',
        contextRetry: 1,
        totals: { total: 225 },
        pricing: { cost: 0.0004, pricedAttempts: 2 },
      },
    ],
  })
  const last = await page(a, { ...query, cursor: first.next })
  expect(last).toMatchObject({
    offset: 2,
    next: null,
    totalRequests: 3,
    rows: [{ inputId: 'shared', outcome: 'failed', totals: { total: 110 }, pricing: { cost: 0.0002 } }],
  })
  expect(last.rows[0]).not.toHaveProperty('contextRetry')
  expect(await createUsageRequestReader()(a, { ...query, cursor: first.next })).toEqual(last)
  expect((await page(a, { ...query, purpose: 'turn' })).totalRequests).toBe(2)
})

it('rejects cursors from another filter even when the same receipts match in the same order', async () => {
  const a = port('a', [row('first', at), row('second', at)])
  const view = await overview(a)
  const page = createUsageRequestReader()
  const query = { filter: view.select(selected).filter, prices: 'configured', limit: 1 }
  const first = await page(a, query)
  expect(first.next).toBeTypeOf('string')
  expect(first.priceCursor).toBeTypeOf('string')
  expect(await page(a, { ...query, cursor: first.priceCursor })).toEqual(first)
  const changed = { code: 'USAGE_PAGE_CHANGED' }
  for (const selection of [
    { period: 7, connection, model: route.model },
    { period: 7, connection, date },
    { period: 7, date },
    { period: 'all' },
  ]) {
    const filter = view.select(selection).filter
    await expect(page(a, { ...query, filter, cursor: first.next })).rejects.toMatchObject(changed)
    await expect(
      createUsageRequestReader()(a, {
        ...query,
        filter,
        cursor: first.priceCursor,
      }),
    ).rejects.toMatchObject(changed)
  }
  const scoped = view.select({ period: 7, date, connection })
  const plain = await page(a, { filter: scoped.filter, limit: 1 })
  expect(plain.next).toBeTypeOf('string')
  const day = view.select({ period: 7, date })
  await expect(page(a, { filter: day.filter, cursor: plain.next })).rejects.toMatchObject(changed)
})

it('selects a direct connection and an unnamed model independently of omitted filters', async () => {
  const a = port('a', [
    row('named', at, { profile: null }),
    row('unnamed', at, { profile: undefined, model: undefined }),
    row('other-profile', at, { model: undefined }),
  ])
  const view = await overview(a)
  const direct = { period: 'all', connection: { profile: null, protocol: connection.protocol } }
  expect(view.select(direct).usage.steps).toBe(2)
  const report = view.select({ ...direct, model: null })
  expect(report).toMatchObject({
    missing: false,
    usage: { steps: 1, models: [{ ...direct.connection, model: null }] },
    pricing: { attempts: 1, unpricedAttempts: 1, costs: [] },
  })
  const page = await createUsageRequestReader()(a, { filter: report.filter })
  expect(page.rows).toMatchObject([{ inputId: 'unnamed', profile: null, model: null }])
  expect(view.select({ ...direct, model: 'unknown' })).toMatchObject({
    missing: true,
    usage: { steps: 0 },
    pricing: { attempts: 0, costs: [] },
  })
})

it('distinguishes a known zero from absent counters, a partial attempt and an empty day', async () => {
  const a = port('a', [
    row('zero', at, { attempts: [tokens(0)] }),
    row('absent', local('2026-06-14T12:00:00'), { attempts: [{}] }),
    row('partial', local('2026-06-13T12:00:00'), { attempts: [{ outputTokens: 5 }] }),
  ])
  const view = await overview(a)
  const week = view.select({ period: 7 })
  expect(week.days.slice(-4)).toMatchObject([
    { day: '2026-06-12', usage: null },
    { day: '2026-06-13', usage: { outputTokens: 5, knownInputTokens: null, totalTokens: null } },
    { day: '2026-06-14', usage: { reportedAttempts: 0, totalReports: 0, totalTokens: null } },
    { day: date, usage: { reportedAttempts: 1, totalReports: 1, totalTokens: 0, cacheReadTokens: 0 } },
  ])
  expect(week.usage).toMatchObject({
    attempts: 3,
    reportedAttempts: 2,
    totalTokens: 0,
    totalReports: 1,
    cacheHitRate: null,
  })
  expect(week.pricing).toMatchObject({
    pricedAttempts: 1,
    partialAttempts: 1,
    unpricedAttempts: 1,
    costs: [{ currency: 'USD', amount: 0.00002 }],
  })
  expect(view.select(selected).pricing.costs).toEqual([{ currency: 'USD', amount: 0 }])
  expect(view.select({ ...selected, date: '2026-06-14' }).pricing.costs).toEqual([])
  const page = await createUsageRequestReader()(a, { filter: week.filter, prices: 'configured' })
  expect(page.rows).toMatchObject([
    { inputId: 'zero', totals: { total: 0 }, pricing: { state: 'complete', cost: 0 } },
    { inputId: 'absent', totals: { total: null }, pricing: { state: 'unpriced', cost: null } },
    { inputId: 'partial', totals: { total: null }, pricing: { state: 'partial', cost: 0.00002 } },
  ])
})

it('keeps undated receipts in all-time usage, charges and pages without assigning them to a day', async () => {
  const a = port(
    'a',
    [row('known', at), row('unknown', 'invalid')],
    [row('no-date', undefined, { purpose: 'review' })],
  )
  const view = await overview(a)
  const page = createUsageRequestReader()
  const week = view.select({ period: 7 })
  expect(week).toMatchObject({
    undated: 2,
    usage: { steps: 1 },
    modelWork: { receipts: 0 },
    pricing: { costs: [{ currency: 'USD', amount: 0.002 }] },
  })
  expect((await page(a, { filter: week.filter })).rows).toMatchObject([{ inputId: 'known' }])
  const all = view.select({ period: 'all' })
  expect(all).toMatchObject({
    undated: 2,
    usage: { steps: 3 },
    modelWork: { receipts: 1 },
    pricing: { costs: [{ currency: 'USD', amount: 0.006 }] },
    days: [{ day: date, usage: { steps: 1 } }],
  })
  const { rows } = await page(a, { filter: all.filter })
  expect(rows.map((r) => r.recordedAt)).toEqual([at, null, null])
  expect(
    rows
      .slice(1)
      .map((r) => r.inputId)
      .sort(),
  ).toEqual(['no-date', 'unknown'])
})

it.each([
  [
    'overlapping ledgers',
    row('job', 'invalid', { purpose: 'review', model: 'small' }),
    'MODEL_USAGE_CONFLICT',
  ],
  ['foreign receipt', row('foreign', at, { sessionId: 'b' }), 'MODEL_USAGE_SOURCE_INVALID'],
  ['invalid point', { ...row('broken', at), point: { at, digest: 'bad' } }, 'MODEL_USAGE_SOURCE_INVALID'],
])('rejects %s before admitting a session or filtering its page', async (_, bad, code) => {
  const foreground = [row('ok', at), row('job', at, { purpose: 'review' })]
  const a = port('a', foreground, [bad])
  const report = (await overview(port('a', foreground))).select(selected)
  await expect(readUsageSource(a)).rejects.toMatchObject({ code })
  await expect(createUsageRequestReader()(a, { filter: report.filter })).rejects.toMatchObject({ code })
})

it('rejects malformed ranges and impossible dates instead of widening the selection', async () => {
  const a = port('a', [row('one', at)])
  const view = await overview(a)
  const invalid = { code: 'INVALID_USAGE_FILTER' }
  for (const query of [
    { period: 8 },
    { period: 'all', date: '2026-02-29' },
    { period: 7, date: '2026-06-08' },
    { period: 7, connection: { profile: 'work' } },
  ]) {
    expect(() => view.select(query)).toThrow(expect.objectContaining(invalid))
  }
  const page = createUsageRequestReader()
  for (const filter of [{ from: date }, { from: date, through: '2026-06-14' }, { sessionId: 'b' }]) {
    await expect(page(a, { filter })).rejects.toMatchObject(invalid)
  }
})

function summary(...rows) {
  const meter = createUsageSummary()
  for (const { receipt } of rows) meter.add(receipt)
  return meter.snapshot()
}

it('returns the original full statistics contract after filtering, including empty and unavailable sessions', async () => {
  const first = row('same', local('2024-01-01T10:00:00'), { model: 'small' })
  const job = row('job', null, { purpose: 'review' })
  const other = row('same', at, { sessionId: 'b' })
  const sources = await Promise.all([
    readUsageSource(port('a', [first], [job], 1)),
    readUsageSource(port('b', [other])),
    readUsageSource(port('empty', [])),
  ])
  const unavailable = { sessionId: 'bad', title: 'Unavailable', issue: 'MODEL_USAGE_UNAVAILABLE' }
  sources.push({ ...unavailable, rows: [] })
  const config = { sources, at, issues: 2, priceList: structuredClone(priceList) }
  const view = await createUsageView(config)
  expect(view.select({ ...selected, sessionId: 'b' }).usage.steps).toBe(1)

  // The previous workspace contract used a flat meter and pricing without provider groups.
  const expected = {
    usage: summary(first, job, other),
    sessions: [
      {
        sessionId: 'a',
        title: 'Session a',
        usage: summary(first, job),
        modelWork: { receipts: 1, unconfirmed: 1 },
      },
      {
        sessionId: 'b',
        title: 'Session b',
        usage: summary(other),
        modelWork: { receipts: 0, unconfirmed: 0 },
      },
      {
        sessionId: 'empty',
        title: 'Session empty',
        usage: summary(),
        modelWork: { receipts: 0, unconfirmed: 0 },
      },
      { ...unavailable, usage: null },
    ],
    modelWork: { receipts: 1, unconfirmed: 1 },
    issues: 2,
    priceList,
    pricing: summarizeUsagePricing([first.receipt, job.receipt, other.receipt], {
      catalog: priceList.catalog,
    }),
  }
  expect(view.statistics()).toStrictEqual(expected)
  expect((await createUsageView({ ...config, priceList: null })).statistics()).toStrictEqual({
    ...expected,
    priceList: null,
    pricing: null,
    pricingIssue: 'PRICE_CATALOG_UNAVAILABLE',
  })
})

it('does not replay a dated page cursor or a pinned overview in another local time zone', () => {
  const rows = ['a', 'b'].map((id) => row(id, '2026-08-19T05:00:00Z'))
  const r = execFileSync(process.execPath, ['--input-type=module', '-'], {
    cwd: new URL('../src/', import.meta.url),
    encoding: 'utf8',
    env: { ...process.env, TZ: 'Asia/Hong_Kong' },
    input: `
      import assert from 'node:assert/strict'
      import { createUsageView, readUsageSource } from './usage-view.mjs'
      import { createUsageRequestReader } from './usage-requests.mjs'
      const rows=${JSON.stringify(rows)}
      const port={id:'a',scope:'test',birth:'b'.repeat(64),
        ledger:{async visit(cb){ for(const item of rows) cb(item.receipt,item.point) }},
        jobs:{async usage(){return {receipts:0,unconfirmed:0}}}}
      const read = createUsageRequestReader()
      const view=await createUsageView({sources:[await readUsageSource(port)],at:'2026-08-19T10:00:00Z',issues:0})
      const filter={from:'2026-08-19',through:'2026-08-19'}
      const page=await read(port,{filter,limit:1})
      assert.equal(page.totalRequests,2)
      assert(page.next)
      process.env.TZ='America/Los_Angeles'
      assert.throws(()=>view.select({period:7}),{code:'USAGE_TIME_ZONE_CHANGED'})
      await assert.rejects(read(port,{filter,limit:1,cursor:page.next}),{code:'USAGE_PAGE_CHANGED'})
      await assert.rejects(read(port,{filter:{...filter,timeZone:'Asia/Hong_Kong'}}),{code:'USAGE_TIME_ZONE_CHANGED'})
      process.env.TZ='Asia/Hong_Kong'
      const moving={...port,ledger:{async visit(cb){cb(rows[0].receipt,rows[0].point)}},
        jobs:{async usage(id,birth,accept){
          process.env.TZ='America/Los_Angeles'
          accept(rows[1].receipt, rows[1].point)
          return {receipts:1,unconfirmed:0}
        }}}
      await assert.rejects(read(moving,{filter}),{code:'USAGE_TIME_ZONE_CHANGED'})
      console.log((await read(port,{filter})).totalRequests)
    `,
  })
  expect(r.trim()).toBe('0')
})

it('yields to cancellation while preparing a long collection', async () => {
  const controller = new AbortController()
  const source = await readUsageSource(
    port(
      'a',
      Array.from({ length: 1200 }, (_, i) => row(String(i), at)),
    ),
  )
  const opening = createUsageView({ sources: [source], at, issues: 0, priceList, signal: controller.signal })
  controller.abort()
  await expect(opening).rejects.toMatchObject({ name: 'AbortError' })
})

// UTC instants for local midnights. The first day is 24, 23 or 25 hours respectively.
it.each([
  {
    zone: 'Asia/Hong_Kong',
    period: 7,
    from: '2025-12-27',
    through: '2026-01-02',
    start: '2025-12-26T16:00Z',
    next: '2025-12-27T16:00Z',
    end: '2026-01-02T16:00Z',
  },
  {
    zone: 'America/New_York',
    period: 14,
    from: '2026-03-08',
    through: '2026-03-21',
    start: '2026-03-08T05:00Z',
    next: '2026-03-09T04:00Z',
    end: '2026-03-22T04:00Z',
  },
  {
    zone: 'America/New_York',
    period: 30,
    from: '2026-11-01',
    through: '2026-11-30',
    start: '2026-11-01T04:00Z',
    next: '2026-11-02T05:00Z',
    end: '2026-12-01T05:00Z',
  },
])(
  'uses $period local days from $from in $zone for totals and pages',
  ({ zone, period, from, through, start, next, end }) => {
    const before = (instant) => new Date(Date.parse(instant) - 1).toISOString()
    const rows = [before(start), start, before(next), next, before(end), end].map((time, i) =>
      row(String(i), time),
    )
    // Isolate TZ from Vitest workers. Pass synthetic receipts on stdin, with no journal or fixture file.
    const result = execFileSync(process.execPath, ['--input-type=module', '-'], {
      cwd: new URL('../src/', import.meta.url),
      env: { TZ: zone },
      encoding: 'utf8',
      input: `
      import { createUsageView, readUsageSource } from './usage-view.mjs'
      import { createUsageRequestReader } from './usage-requests.mjs'
      const rows = ${JSON.stringify(rows)}
      const port = {
        id: 'a', birth: 'a'.repeat(64), title: 'a', scope: 'workspace', signal: new AbortController().signal,
        ledger: { async read(accept, points) {
          for (const { receipt, point } of rows) accept(receipt, points ? point : undefined)
        } },
        jobs: { async usage() { return { receipts: 0, unconfirmed: 0 } } },
      }
      const sources = [await readUsageSource(port)]
      const view = await createUsageView({ sources, at: rows[4].point.at, issues: 0, priceList: null })
      const report = view.select({ period: ${period} })
      const day = view.select({ period: ${period}, date: '${from}' })
      const page = createUsageRequestReader()
      const ids = async ({ filter }) => (await page(port, { filter })).rows.map(r => r.inputId)
      console.log(JSON.stringify({
        zone: report.timeZone, anchor: report.anchor, filter: report.filter,
        days: report.days.map(d => [d.day, d.usage === null ? null : d.usage.steps]),
        steps: report.usage.steps, ids: await ids(report), firstDay: await ids(day),
      }))
    `,
    })
    const days = Array.from({ length: period }, (_, i) => {
      const label = new Date(from)
      label.setUTCDate(label.getUTCDate() + i)
      return [label.toISOString().slice(0, 10), i === 0 ? 2 : i === 1 || i === period - 1 ? 1 : null]
    })
    expect(JSON.parse(result)).toEqual({
      zone,
      anchor: through,
      filter: { from, through },
      days,
      steps: 4,
      ids: ['4', '3', '2', '1'],
      firstDay: ['2', '1'],
    })
  },
)

it('pins the first detailed page to the selected overview, even across concurrent job reads and tariff restores', async () => {
  const front = [row('turn-1', at)]
  const jobs = ['work1', 'work2'].map((key) => row(key, at, { purpose: 'review' }))
  const a = port('a', front, jobs)
  const report = (await overview(a)).select({ sessionId: 'a', period: 7 })
  const page = createUsageRequestReader()
  const params = {
    filter: report.filter,
    prices: 'configured',
    expectedVersion: report.detailVersion,
    limit: 2,
  }
  expect(params.expectedVersion).toMatch(/^[0-9a-f]{64}$/)
  jobs.reverse()
  const first = await page(a, params)
  expect(first.totalRequests).toBe(3)
  const edited = structuredClone(priceList)
  edited.catalog[0].rates.input = 11
  await expect(page({ ...a, readPrices: async () => edited }, params)).rejects.toMatchObject({
    code: 'USAGE_SNAPSHOT_CHANGED',
  })
  jobs.push(row('work3', at, { purpose: 'summary' }))
  await expect(page(a, params)).rejects.toMatchObject({ code: 'USAGE_SNAPSHOT_CHANGED' })
  const nextReport = (await overview(a)).select({ sessionId: 'a', period: 7 })
  const latest = { ...params, expectedVersion: nextReport.detailVersion }
  await expect(page(a, { ...latest, cursor: first.next })).rejects.toMatchObject({
    code: 'USAGE_PAGE_CHANGED',
  })
  expect((await page(a, latest)).totalRequests).toBe(4)
  front.push(row('turn-2', at))
  await expect(page(a, latest)).rejects.toMatchObject({ code: 'USAGE_SNAPSHOT_CHANGED' })
})

it('keeps only the highest measured daily requests per selected cohort and opens their matching receipts', async () => {
  const front = Array.from({ length: 17 }, (_, i) =>
    row('private-' + i, at, { step: i + 1, attempts: [tokens(1000, i * 40)] }),
  )
  const job = row('private-background', at, { purpose: 'review', attempts: [{}, tokens(3600, 50)] })
  const b = port('b', [row('other', at, { sessionId: 'b', profile: 'other', attempts: [tokens(2000)] })])
  const a = port(
    'a',
    [
      ...front,
      row('unmeasured', at, { attempts: [{}] }),
      row('zero', at, { attempts: [tokens(300, 300)] }),
      row('different day', local('2026-06-14T18:00:00'), { attempts: [tokens(10000)] }),
    ],
    [job],
  )
  const view = await overview(a, b)
  expect(view.select({ period: 7 })).not.toHaveProperty('highestMisses')
  const report = view.select({ period: 7, date })
  expect(report.highestMisses.map((r) => r.cacheMissTokens)).toEqual([3550, 2000, 1000, 960, 920])
  expect(JSON.stringify(report.highestMisses)).not.toContain('private-')
  const targeted = view.select(selected)
  expect(targeted.highestMisses.map((r) => r.cacheMissTokens)).toEqual([3550, 1000, 960, 920, 880])
  const pick = targeted.highestMisses[0]
  expect(pick).toMatchObject({ sessionId: 'a', cacheMissReports: 1, attempts: 2 })
  const request = {
    filter: targeted.filter,
    prices: 'configured',
    expectedVersion: pick.expectedVersion,
    receipt: pick.digest,
  }
  const read = createUsageRequestReader()
  const detail = await read(a, request)
  expect(detail).toMatchObject({
    totalRequests: 1,
    rows: [{ inputId: job.receipt.inputId, totals: { cacheMiss: 3550 } }],
  })
  await expect(read(b, request)).rejects.toMatchObject({ code: 'USAGE_SNAPSHOT_CHANGED' })
  await expect(
    read(a, { ...request, filter: { ...request.filter, model: 'different' } }),
  ).rejects.toMatchObject({ code: 'USAGE_SNAPSHOT_CHANGED' })
  await expect(
    read(a, { ...request, receipt: targeted.highestMisses[1].digest, cursor: detail.priceCursor }),
  ).rejects.toMatchObject({ code: 'USAGE_PAGE_CHANGED' })
  await expect(read(a, { ...request, expectedVersion: undefined })).rejects.toMatchObject({
    code: 'INVALID_USAGE_PAGE',
  })
  const before = pick.cacheMissTokens
  pick.cacheMissTokens = 4
  expect(view.select(selected).highestMisses[0].cacheMissTokens).toBe(before)
})

it('ranks retry groups by their exact daily misses even above the safe integer boundary', async () => {
  const max = Number.MAX_SAFE_INTEGER
  const a = port('a', [
    row('tiny', at, { attempts: [tokens(1)] }),
    row('known', at, { attempts: [tokens(max)] }),
    row('one-over', at, { attempts: [tokens(max), tokens(1)] }),
    row('two-over', at, { attempts: [tokens(max), tokens(2)] }),
    row('missing', at, { attempts: [{}] }),
  ])
  const report = (await overview(a)).select(selected)
  expect(report.usage.cacheMissTokens).toBeNull()
  const ordered = JSON.parse(JSON.stringify(report)).highestMisses
  expect(ordered.map((row) => row.cacheMissExact ?? row.cacheMissTokens)).toEqual([
    '9007199254740993',
    '9007199254740992',
    max,
    1,
  ])
  const [first] = ordered
  const page = await createUsageRequestReader()(a, {
    filter: report.filter,
    prices: 'configured',
    expectedVersion: first.expectedVersion,
    receipt: first.digest,
  })
  expect(page.rows[0].inputId).toBe('two-over')
})
