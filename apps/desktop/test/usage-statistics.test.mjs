import { it, expect } from 'vitest'
import { mkdir, mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'reads observed tokens by session and model across just the selected physical workspace on a cold Desktop',
  async () => {
    const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-statistics-'))
    const cfg = { home: path.join(root, 'state'), runtime, workspace: path.join(root, 'work') }
    const other = path.join(root, 'other')
    await Promise.all([mkdir(cfg.workspace), mkdir(other)])
    const model = (id, usage) => ({
      binding: { version: 1, profile: null, model: id, fingerprint: null },
      protocol: id === 'alpha' ? 'openai-responses' : 'anthropic-messages',
      async generate(req, emit) {
        req.onUsage({ attempt: 1, usage })
        emit('ok')
        return { type: 'end' }
      },
    })
    const a = model('alpha', {
      inputTokens: 1000,
      cacheReadTokens: 750,
      outputTokens: 20,
      inputTokenSemantics: 'includes-cache',
    })
    const b = model('alpha', {
      inputTokens: 800,
      cacheReadTokens: 0,
      outputTokens: 10,
      inputTokenSemantics: 'includes-cache',
    })
    const c = model('beta', {
      inputTokens: 20,
      cacheReadTokens: 60,
      cacheCreationTokens: 20,
      outputTokens: 5,
      inputTokenSemantics: 'excludes-cache',
    })
    async function conversation(folder, id, models) {
      await withResource(await localWorkspace(folder, cfg), async (ws) => {
        const loc = ws.location(id)
        await withResource(await loc.writer(false), async (writer) => {
          if (!models.length) return
          await withResource(await loc.execute(writer, models[0]), async (active) => {
            for (const [i, m] of models.entries()) {
              await active.submit('q' + i, id + ' request ' + i, m)
              expect((await active.session.settled('q' + i)).status).toBe('completed')
            }
          })
        })
      })
    }
    await conversation(cfg.workspace, 'one', [a])
    await conversation(cfg.workspace, 'two', [b, c])
    await conversation(cfg.workspace, 'old', [])
    await conversation(other, 'private-other', [a])
    const host = await createDesktopHost(cfg, () => {})
    await withResource(host, async () => {
      const report = await host.request('usage/statistics')
      expect(report.issues).toBe(0)
      expect(report.pricing.unpricedAttempts).toBe(3)
      const viewId = 'settings-usage'
      const overview = (query = {}) => host.request('usage/overview', { viewId, query })
      const alpha = { connection: { profile: null, protocol: 'openai-responses' }, model: 'alpha' }
      const [before, second] = await Promise.all([overview(alpha), overview({ sessionId: 'two' })])
      expect(before.pricing.unpricedAttempts).toBe(2)
      expect(before.usage).toMatchObject({ knownInputTokens: 1800, cacheReadTokens: 750 })
      expect(second.usage).toMatchObject({ knownInputTokens: 900, cacheReadTokens: 60 })
      expect(before.sessionOptions.map((s) => s.sessionId).sort()).toEqual(['old', 'one', 'two'])
      expect(JSON.stringify(before)).not.toContain('private-other')
      expect(before.days.reduce((total, d) => total + (d.usage?.cacheReadTokens ?? 0), 0)).toBe(750)
      const catalog = [
        {
          profile: null,
          protocol: 'openai-responses',
          model: 'alpha',
          billing: 'api',
          rates: { currency: 'USD', input: 2, output: 5, cacheRead: 0.5, cacheWrite: 'input' },
        },
      ]
      expect(before.priceStamp).toMatch(/^[0-9a-f]{64}$/)
      const edit = await host.request('usage/save-prices', {
        revision: 0,
        catalog,
        priceStamp: before.priceStamp,
      })
      expect(edit.revision).toBe(1)
      const after = await overview(alpha)
      expect(after.priceList).toEqual(edit)
      expect(after.priceStamp).not.toBe(before.priceStamp)
      await expect(
        host.request('usage/save-prices', {
          revision: edit.revision,
          catalog: [],
          priceStamp: before.priceStamp,
        }),
      ).rejects.toMatchObject({ code: 'PRICE_CATALOG_CHANGED' })
      expect((await overview(alpha)).priceList).toEqual(edit)
      expect(after.pricing.providers).toMatchObject([
        { ...alpha.connection, attempts: 2, costs: [{ currency: 'USD', amount: 0.002625 }] },
      ])
      after.priceList.catalog[0].rates.input = 999
      after.routes[0].profile = 'do-not-save'
      after.sessionOptions.length = 0
      after.providers[0].usage.attempts = 999
      const again = await overview(alpha)
      expect(again.priceList).toEqual(edit)
      expect(again.routes.map((r) => r.profile)).not.toContain('do-not-save')
      expect(again.sessionOptions).toHaveLength(3)
      expect(again.providers[0].usage.attempts).toBe(2)
      const focused = await overview({ ...alpha, sessionId: 'two' })
      expect(focused.usage).toMatchObject({ attempts: 1, cacheReadTokens: 0, cacheHitRate: 0 })
      const detail = await host.request('usage/requests', {
        sessionId: 'two',
        filter: focused.filter,
        prices: 'configured',
      })
      expect(detail.totalRequests).toBe(1)
      expect(detail.rows[0]).toMatchObject({ model: 'alpha', totals: { cacheRead: 0 } })
      expect(await host.request('usage/overview', { viewId, release: true })).toBe(true)
      expect(await host.request('usage/save-prices', { revision: 0, catalog })).toEqual(edit)
      await expect(host.request('usage/save-prices', { revision: 0, catalog: [] })).rejects.toMatchObject({
        code: 'PRICE_CATALOG_CHANGED',
      })
      const priced = await host.request('usage/statistics')
      expect(priced.pricing).toMatchObject({
        pricedAttempts: 2,
        unpricedAttempts: 1,
        costs: [{ currency: 'USD', amount: 0.002625 }],
      })
      expect(priced.pricing.sessions.find((s) => s.sessionId === 'one')).toMatchObject({
        costs: [{ currency: 'USD', amount: 0.000975 }],
      })
      expect(report.usage).toMatchObject({
        attempts: 3,
        inputReports: 3,
        outputReports: 3,
        totalReports: 3,
        knownInputTokens: 1900,
        cacheReadTokens: 810,
        cacheMissTokens: 1090,
        cacheWriteTokens: 20,
        outputTokens: 35,
        totalTokens: 1935,
      })
      expect(report.sessions.map((s) => s.sessionId).sort()).toEqual(['old', 'one', 'two'])
      expect(report.sessions.find((s) => s.sessionId === 'old').usage).toMatchObject({
        attempts: 0,
        knownInputTokens: null,
        cacheMissTokens: null,
        outputTokens: null,
        totalTokens: null,
      })
      expect(report.sessions.find((s) => s.sessionId === 'two')).toMatchObject({
        title: 'two request 0',
        usage: {
          knownInputTokens: 900,
          cacheReadTokens: 60,
          cacheMissTokens: 840,
          outputTokens: 15,
          totalTokens: 915,
        },
      })
      expect(report.usage.models.find((m) => m.model === 'alpha')).toMatchObject({
        knownInputTokens: 1800,
        cacheReadTokens: 750,
        cacheMissTokens: 1050,
        outputTokens: 30,
        totalTokens: 1830,
      })
      expect(report.usage.models.find((m) => m.model === 'beta')).toMatchObject({
        cacheReadTokens: 60,
        cacheWriteTokens: 20,
        cacheMissTokens: 40,
        totalTokens: 105,
      })
    })
  },
  15000,
)
