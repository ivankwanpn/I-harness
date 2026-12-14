import { expect, it } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { localWorkspace, selectModel, withResource } from '@ih-neo/local-session'
const real = process.env.IH_AUDIT_GATEWAY
it.skipIf(!real)(
  'preserves observed subscription usage from a selected capability through real foreground and reviewer ledgers, including a fresh host',
  async () => {
    const root = await fs.mkdtemp(path.join(process.env.IH_NEO_TEST_ROOT ?? os.tmpdir(), 'observed-plan-')),
      workspace = path.join(root, 'books'),
      home = path.join(root, 'state')
    await fs.mkdir(workspace)
    await fs.writeFile(path.join(workspace, 'ledger.txt'), 'Synthetic quantity: 12')
    const profile = 'unit',
      protocol = 'openai-responses',
      model = 'deepseek-flash',
      fingerprint = createHash('sha256').update('fake-confirmed-binding').digest('hex')
    let calls = 0
    const transport = {
      async *stream(req) {
        calls++
        expect(req.billingKind).toBeUndefined()
        yield {
          type: 'usage',
          usage: {
            inputTokens: 100,
            cacheReadTokens: 40,
            outputTokens: 10,
            inputTokenSemantics: 'includes-cache',
          },
        }
        yield { type: 'text/chunk', text: 'Synthetic count confirmed.' }
        yield { type: 'end' }
      },
    }
    const bound = {
      client: transport,
      providerId: profile,
      modelId: model,
      protocol,
      contextMetadata: { identityCoverage: 'complete', bindingConfigFingerprint: fingerprint },
      budgetBinding: {
        version: 1,
        capability: {
          version: 1,
          route: 'openai-responses-subscription',
          evidenceId: 'adapter-budget-v1:openai-responses-subscription',
        },
      },
    }
    await withResource(await localWorkspace(workspace, { home, runtime: real }), async (back) => {
      const runtime = {
        load: async (entry) =>
          entry === 'provider-runtime/file'
            ? {
                createFileProviderRuntime: () => ({
                  resolveModel: async () => ({ status: 'ready', binding: bound }),
                }),
              }
            : entry === 'settings'
              ? { resolveSettingsPath: () => path.join(root, 'mock.json') }
              : back.load(entry),
      }
      await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) => {
        await ws.prices.save(0, [
          {
            profile,
            protocol,
            model,
            billing: 'api',
            rates: { currency: 'USD', input: 2, output: 5, cacheRead: 0.5, cacheWrite: 'input' },
          },
        ])
        const c = await selectModel(ws.load, { profile, model }),
          loc = ws.location('book')
        await withResource(await loc.writer(false), async (log) =>
          withResource(await loc.execute(log, c), async (a) => {
            await a.submit('human', 'Calculate the synthetic quantity.', c)
            expect((await a.session.settled('human')).status).toBe('completed')
          }),
        )
        await withResource(ws.backgroundJobs(), async (jobs) => {
          const job = await ws.modelWork.start(
            'book',
            {
              kind: 'review',
              operationId: 'review',
              selection: { profile, model },
              brief: 'Review the count.',
              files: ['ledger.txt'],
            },
            jobs,
            ws.load.signal,
          )
          const end = await jobs.join('book', job.id)
          expect(end.status).toBe('completed')
        })
      })
    })
    expect(calls).toBe(2)
    await withResource(await localWorkspace(workspace, { home, runtime: real }), async (cold) => {
      const { rows } = await cold.usageRequests('book', { prices: 'deepseek-public' })
      expect(rows.map((r) => r.purpose).sort()).toEqual(['review', 'turn'])
      for (const r of rows) {
        expect(r).toMatchObject({
          billingKind: 'subscription',
          pricingBasis: 'observed-subscription',
          pricing: { billing: 'subscription', cost: null, cacheReadDifference: null },
          referenceAvailable: false,
          totals: { input: 100, cacheRead: 40, output: 10 },
        })
        expect(r.publicReference).toBeUndefined()
      }
      const stats = await cold.usageStatistics()
      expect(stats.pricing.costs).toEqual([])
      expect(stats.pricing.billingAttempts.subscription).toBe(2)
    })
    expect(calls).toBe(2)
  },
  20000,
)
