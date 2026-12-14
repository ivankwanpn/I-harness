// Synthetic resolved subscription capability. Native storage is real; no account or remote provider is contacted.
import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { localWorkspace, selectModel, withResource } from '@ih-neo/local-session'
const q = await fs.realpath(process.argv[2]),
  home = await fs.mkdtemp(path.join(q, 'sub-purpose-')),
  work = path.join(home, 'books'),
  state = path.join(home, 'state'),
  real = process.env.IH_AUDIT_GATEWAY
await fs.mkdir(work)
const profile = 'fixture',
  model = 'deepseek-flash',
  protocol = 'openai-responses',
  selection = { profile, model },
  fingerprint = createHash('sha256').update('synthetic route').digest('hex')
const entered = Promise.withResolvers(),
  resume = Promise.withResolvers(),
  side = Promise.withResolvers()
let calls = 0,
  end
const bound = {
  providerId: profile,
  modelId: model,
  protocol,
  budgetBinding: {
    version: 1,
    capability: {
      version: 1,
      route: 'openai-responses-subscription',
      evidenceId: 'adapter-budget-v1:openai-responses-subscription',
    },
  },
  contextMetadata: { identityCoverage: 'complete', bindingConfigFingerprint: fingerprint },
  client: {
    async *stream(r) {
      calls++
      assert.equal(r.billingKind, undefined)
      if (calls === 1) {
        entered.resolve()
        await resume.promise
      }
      yield {
        type: 'usage',
        usage: {
          inputTokenSemantics: 'includes-cache',
          inputTokens: 70,
          cacheReadTokens: 20,
          outputTokens: 8,
        },
      }
      yield { type: 'text/chunk', text: 'The original count is supported by the supplied record.' }
      yield { type: 'end' }
    },
  },
}
async function bounded(p) {
  let t
  try {
    return await Promise.race([
      p,
      new Promise((_, reject) => {
        t = setTimeout(() => reject(Error('Synthetic action did not settle')), 12000)
      }),
    ])
  } finally {
    clearTimeout(t)
  }
}
await withResource(await localWorkspace(work, { home: state, runtime: real }), async (back) => {
  const runtime = {
    load: async (e) =>
      e === 'settings'
        ? { resolveSettingsPath: () => path.join(home, 'dummy.json') }
        : e === 'provider-runtime/file'
          ? {
              createFileProviderRuntime: () => ({
                resolveModel: async () => ({ status: 'ready', binding: bound }),
              }),
            }
          : back.load(e),
  }
  await withResource(await localWorkspace(work, { home: state, runtime }), async (ws) => {
    await ws.prices.save(0, [
      {
        profile,
        model,
        protocol,
        billing: 'api',
        rates: { currency: 'USD', input: 2, output: 4, cacheRead: 1, cacheWrite: 'input' },
      },
    ])
    const client = await selectModel(ws.load, selection),
      loc = ws.location('book')
    await withResource(await loc.writer(false), async (log) =>
      withResource(await loc.execute(log, client), async (a) => {
        const off = a.session.subscribe((n) => {
          const f = n.record?.fact
          if (f?.type === 'aside/end') side.resolve()
        })
        try {
          await a.submit('main', 'Review the synthetic entry.', client)
          await bounded(entered.promise)
          await a.session.aside('question', 'Which entry is being checked?')
          await bounded(side.promise)
          resume.resolve()
          assert.equal((await a.session.settled('main')).status, 'completed')
          end = log
            .records()
            .findIndex((r) =>
              r.ops?.some(
                (op) => op.patch?.neoTextFact?.type === 'turn/end' && op.patch.neoTextFact.inputId === 'main',
              ),
            )
          assert.ok(end >= 1)
        } finally {
          resume.resolve()
          off()
        }
      }),
    )
    await withResource(ws.backgroundJobs(), async (jobs) => {
      for (const req of [
        { kind: 'review', operationId: 'audit', selection, brief: 'Check the supplied facts.', files: [] },
        {
          kind: 'summary',
          operationId: 'history',
          selection,
          through: { sourceSessionId: 'book', inputId: 'main', end },
        },
      ]) {
        const job = await ws.modelWork.start('book', req, jobs, ws.load.signal),
          done = await bounded(jobs.join('book', job.id))
        assert.equal(done.status, 'completed', done.code)
      }
    })
  })
})

assert.equal(calls, 4)
await withResource(await localWorkspace(work, { home: state, runtime: real }), async (ws) => {
  const { rows } = await ws.usageRequests('book', { prices: 'deepseek-public' }),
    stats = await ws.usageStatistics()
  const purposes = rows.map((r) => r.purpose).sort()
  assert.deepEqual(purposes, ['aside', 'review', 'summary', 'turn'])
  for (const r of rows) {
    assert.equal(r.billingKind, 'subscription')
    assert.equal(r.pricingBasis, 'observed-subscription')
    assert.equal(r.pricing.cost, null)
    assert.equal(r.pricing.cacheReadDifference, null)
    assert.equal(r.referenceAvailable, false)
    assert.equal(r.publicReference, undefined)
  }
  assert.equal(stats.pricing.billingAttempts.subscription, 4)
  assert.deepEqual(stats.pricing.costs, [])
  console.log(
    JSON.stringify({
      purposes,
      hinted: rows.length,
      calls,
      realSubscriptionCalls: 0,
      appliedApiTariffs: 0,
      knownApiCharges: 0,
      storage: 'native',
    }),
  )
})
