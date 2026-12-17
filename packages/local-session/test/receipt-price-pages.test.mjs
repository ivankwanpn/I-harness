import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { createUsageRequestReader } from '../src/usage-requests.mjs'
import { selectModel, restoreInputModel } from '../src/model.mjs'
import { setModelRuntimeFactoryForTest } from '../src/model-runtime-host.mjs'
const id = 'book',
  profile = 'desk',
  model = 'deepseek-flash',
  protocol = 'openai-responses',
  sig = new AbortController().signal
const sha = (s) => createHash('sha256').update(s).digest('hex')
const rates = { currency: 'HKD', input: 5, cacheRead: 1, cacheWrite: 'input', output: 7 }
function usage(n, overrides = {}) {
  return {
    version: 1,
    sessionId: id,
    inputId: 'ask' + n,
    start: n,
    step: n,
    purpose: 'turn',
    outcome: 'end',
    model,
    protocol,
    profile,
    attempts: [
      { inputTokens: 1000, cacheReadTokens: 800, outputTokens: 100, inputTokenSemantics: 'includes-cache' },
    ],
    ...overrides,
  }
}
function fixture() {
  let revision = 1,
    catalog = [{ model, profile, protocol, billing: 'api', rates }],
    readCount = 0,
    reads = 0,
    broken = false
  const rows = [usage(1), usage(2), usage(3)],
    port = {
      id,
      scope: 'site',
      birth: sha('birth'),
      signal: sig,
      ledger: {
        async read(cb) {
          reads++
          for (const r of rows)
            cb(r, { at: new Date(1700000000000 + r.start).toISOString(), digest: sha(JSON.stringify(r)) })
        },
      },
      jobs: {
        async usage() {
          return { unconfirmed: 0 }
        },
      },
      async readPrices() {
        readCount++
        if (broken) throw Error('unavailable')
        return { revision, catalog }
      },
    }
  return {
    rows,
    port,
    counts: () => ({ readCount, reads }),
    set: (list) => {
      catalog = list
      revision++
    },
    break: () => (broken = true),
  }
}
it('can quote exactly the already-open first or later receipt page while another input arrives or a price is edited', async () => {
  const f = fixture(),
    page = createUsageRequestReader(),
    opts = { limit: 1, prices: 'configured' }
  const original = await page(f.port, opts)
  expect(original.rows[0].publicReference).toBeUndefined()
  expect(original.rows[0].pricing).toMatchObject({
    billing: 'api',
    currency: 'HKD',
    state: 'complete',
    cost: 0.0025,
    cacheReadDifference: 0.0032,
  })
  expect(original.priceCursor).toMatch(/^u1\.0\./)
  const next = await page(f.port, { ...opts, cursor: original.next })
  expect(next.rows[0].inputId).toBe('ask2')
  f.rows.push(usage(4))
  f.set([])
  for (const p of [original, next]) {
    const view = await page(f.port, { ...opts, prices: 'deepseek-public', cursor: p.priceCursor })
    expect(view.rows[0].inputId).toBe(p.rows[0].inputId)
    expect(view.rows[0].pricing).toEqual(p.rows[0].pricing)
    expect(view.rows[0].publicReference.scenarios.map((s) => s.cost)).toEqual([0.0000924, 0.0001848])
  }
  expect(f.counts()).toEqual({ readCount: 1, reads: 1 })
  await expect(
    createUsageRequestReader()(f.port, { ...opts, cursor: original.priceCursor }),
  ).rejects.toMatchObject({ code: 'USAGE_PAGE_CHANGED' })
  const raw = await page(f.port, { limit: 2 })
  expect(raw.rows[0].pricing).toBeUndefined()
  expect(raw.priceCursor).toBeUndefined()
  await expect(page(f.port, { cursor: original.priceCursor })).rejects.toMatchObject({
    code: 'INVALID_USAGE_PAGE',
  })
})
it('separates billed subscription, ambiguous old routes, unsupported protocols and explicit public price simulation', async () => {
  const f = fixture(),
    read = createUsageRequestReader(),
    query = { prices: 'deepseek-public' }
  f.rows.splice(
    0,
    3,
    usage(1, { billingKind: 'subscription' }),
    usage(2),
    usage(3, { protocol: 'bedrock' }),
    usage(4, { model: 'deepseek-flash-proxy' }),
  )
  let rows = (await read(f.port, query)).rows.reverse()
  expect(rows[0]).toMatchObject({
    billingKind: 'subscription',
    pricingBasis: 'observed-subscription',
    referenceAvailable: false,
    pricing: { billing: 'subscription', cost: null, cacheReadDifference: null },
  })
  expect(rows[0].publicReference).toBeUndefined()
  expect(rows[1].publicReference.quotedModel).toBe(model)
  expect(rows.slice(2).every((r) => !r.referenceAvailable && !r.publicReference)).toBe(true)
  f.set([
    { model, profile, protocol, billing: 'api', rates },
    { model, profile, protocol, billing: 'subscription' },
  ])
  rows = (await read(f.port, query)).rows.reverse()
  expect(rows[1]).toMatchObject({ pricing: { billing: 'unknown', cost: null }, referenceAvailable: false })
  f.break()
  const broken = await read(f.port, query)
  expect(broken.priceRevision).toBe(null)
  expect(broken.rows[0]).toMatchObject({
    priceUnavailable: true,
    referenceAvailable: false,
    totals: { input: 1000, cacheRead: 800 },
  })
  await expect(read(f.port, { prices: 'autodetect' })).rejects.toMatchObject({ code: 'INVALID_USAGE_PAGE' })
})
it('takes the billing hint from the selected runtime capability and never sends it in the provider request', async () => {
  let sent,
    cap = {
      version: 1,
      route: 'openai-responses-subscription',
      evidenceId: 'adapter-budget-v1:openai-responses-subscription',
    }
  const bound = {
    providerId: profile,
    modelId: model,
    protocol,
    client: {
      stream(req) {
        sent = req
        return {}
      },
    },
    get budgetBinding() {
      return { version: 1, capability: cap }
    },
    contextMetadata: { identityCoverage: 'complete', bindingConfigFingerprint: sha('route') },
  }
  const runtime = { resolveModel: async () => ({ status: 'ready', binding: bound }) }
  const load = async (name) => {
    throw new Error('Unexpected runtime entry: ' + name)
  }
  const restore = setModelRuntimeFactoryForTest(async (usedLoad) =>
    usedLoad === load ? runtime : undefined,
  )
  try {
  const client = await selectModel(load, { profile, model })
  expect(client.billingKind).toBe('subscription')
  expect(client.binding.billingKind).toBeUndefined()
  client.stream({ messages: [], signal: sig })
  expect(sent.billingKind).toBeUndefined()
  expect((await restoreInputModel(load, client.binding, sig)).billingKind).toBe('subscription')
  for (const invalid of [
    { ...cap, version: 2 },
    { ...cap, evidenceId: 'name-only' },
    { ...cap, route: 'openai-responses' },
  ]) {
    cap = invalid
    expect((await selectModel(load, { profile, model })).billingKind).toBeUndefined()
  }
  } finally {
    restore()
  }
})

it('quotes only the selected native receipt when a page anchor is supplied and keeps a measured zero meaningful without a local prefix', async () => {
  const f = fixture(),
    page = createUsageRequestReader(),
    first = await page(f.port, { prices: 'configured' })
  f.rows[1].attempts[0].cacheReadTokens = 0
  const fresh = await page(f.port, { prices: 'configured' })
  const receipt = fresh.rows.find((r) => r.inputId === 'ask2')
  const ref = { inputId: receipt.inputId, purpose: receipt.purpose, start: receipt.start, step: receipt.step }
  const compared = await page(f.port, {
    prices: 'deepseek-public',
    referenceFor: ref,
    cursor: fresh.priceCursor,
  })
  expect(compared.rows.filter((r) => r.publicReference).map((r) => r.inputId)).toEqual(['ask2'])
  const candidate = compared.rows.find((r) => r.publicReference)
  expect(candidate.inputComparison).toBeUndefined()
  for (const s of candidate.publicReference.scenarios) {
    expect(s.cacheReadDifference).toBe(0)
    expect(s.attempts[0].components.find((c) => c.kind === 'cacheRead').tokens).toBe(0)
    expect(s.attempts[0].cost).toBe(s.cost)
  }
  await expect(
    page(f.port, { prices: 'deepseek-public', referenceFor: { ...ref, untestedCharge: 100 } }),
  ).rejects.toMatchObject({ code: 'INVALID_USAGE_PAGE' })
  await expect(page(f.port, { prices: 'configured', referenceFor: ref })).rejects.toMatchObject({
    code: 'INVALID_USAGE_PAGE',
  })
  expect(first.rows.length).toBe(3)
})

it('rejects a priced cursor on cold reopen when a different restored catalog has the same revision', async () => {
  const f = fixture(),
    p = await createUsageRequestReader()(f.port, { limit: 1, prices: 'configured' }),
    readPrices = f.port.readPrices
  f.port.readPrices = async () => {
    const original = await readPrices()
    return { ...original, catalog: original.catalog.map((r) => ({ ...r, rates: { ...r.rates, input: 2 } })) }
  }
  await expect(
    createUsageRequestReader()(f.port, { limit: 1, prices: 'deepseek-public', cursor: p.priceCursor }),
  ).rejects.toMatchObject({ code: 'USAGE_PAGE_CHANGED' })
  const latest = await createUsageRequestReader()(f.port, { limit: 1, prices: 'configured' })
  expect(latest.priceRevision).toBe(p.priceRevision)
  expect(latest.rows[0].pricing.cost).not.toBe(p.rows[0].pricing.cost)
})
