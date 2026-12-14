import { it, expect } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'shows the true paid steps, retry coverage and input changes offline without exposing conversation content',
  async () => {
    const root = await fs.mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-request-history-'),
      ),
      workspace = path.join(root, 'workspace'),
      home = path.join(root, 'state')
    await fs.mkdir(workspace)
    await fs.writeFile(path.join(workspace, 'book.txt'), 'sensitive-receipt-text')
    const config = { workspace, home, runtime },
      wire = []
    const model = (name, fp) => ({
      protocol: 'fixture',
      binding: { version: 1, model: name, fingerprint: fp, profile: null },
      async generate(r, emit) {
        const messages = r.messages
        wire.push([r.inputId, r.step, messages.length])
        if (r.inputId === 'april' && !messages.some((m) => m.role === 'tool')) {
          r.onUsage({ attempt: 1 })
          r.onUsage({
            attempt: 2,
            usage: {
              inputTokens: 1000,
              inputTokenSemantics: 'includes-cache',
              cacheReadTokens: 62,
              outputTokens: 11,
            },
          })
          return {
            type: 'tools',
            calls: [{ id: 'source', name: 'read_file', argumentsJson: '{"path":"book.txt"}' }],
          }
        }
        if (r.inputId !== 'unknown')
          r.onUsage({
            attempt: 1,
            usage: {
              inputTokens: 1100,
              inputTokenSemantics: 'includes-cache',
              cacheReadTokens: 1000,
              outputTokens: 21,
            },
          })
        emit('sensitive-answer-text')
        return { type: 'end' }
      },
    })
    await withResource(await localWorkspace(workspace, config), async (ws) => {
      const loc = ws.location('ledger'),
        a = model('a', 'a'.repeat(64)),
        b = model('b', 'b'.repeat(64))
      await withResource(await loc.writer(false), async (log) =>
        withResource(await loc.execute(log, a), async (active) => {
          for (const [id, m] of [
            ['april', a],
            ['may', a],
            ['unknown', b],
          ]) {
            await active.submit(id, 'sensitive-user-text ' + id, m)
            await active.session.settled(id)
          }
        }),
      )
    })
    const host = await createDesktopHost(config, () => {}),
      q = (params = {}) => host.request('usage/requests', { sessionId: 'ledger', ...params })
    let cursor
    try {
      const page = await q({ limit: 2 })
      expect(page.totalRequests).toBe(4)
      expect(page.rows).toHaveLength(2)
      cursor = page.next
      const next = await q({ limit: 2, cursor })
      expect(next.next).toBeNull()
      expect(next.offset).toBe(2)
      const rows = [...page.rows, ...next.rows]
      expect(rows.map((r) => r.recordedAt)).toEqual(
        rows
          .map((r) => r.recordedAt)
          .toSorted()
          .toReversed(),
      )
      expect(JSON.stringify(rows)).not.toMatch(/sensitive-|book\.txt|argumentsJson|apiKey/)
      const retry = rows.find((r) => r.attempts.length === 2)
      expect(retry.attempts).toMatchObject([
        { attempt: 1, state: 'missing', total: null },
        { attempt: 2, state: 'complete', input: 1000, cacheRead: 62, cacheMiss: 938, total: 1011 },
      ])
      expect(retry.coverage.total).toBe(1)
      expect(retry.inputComparison.previous).toBeUndefined()
      const toolFollowup = rows.find((r) => r.inputId === 'april' && r.attempts.length === 1)
      expect(toolFollowup.inputComparison).toMatchObject({
        commonMessages: retry.inputComparison.messages,
        previous: { inputId: 'april', step: retry.step },
        toolsChanged: false,
        route: 'same',
      })
      const unknown = rows.find((r) => r.inputId === 'unknown')
      expect(unknown.totals.total).toBeNull()
      expect(unknown.inputComparison.route).toBe('changed')
      expect((await q({ purpose: 'summary' })).rows).toEqual([])
      await expect(q({ purpose: 'review', cursor })).rejects.toMatchObject({ code: 'USAGE_PAGE_CHANGED' })
      await expect(q({ limit: 0 })).rejects.toMatchObject({ code: 'INVALID_USAGE_PAGE' })
      const stats = await host.request('usage/statistics')
      expect(stats.usage.totalTokens).toBe(rows.reduce((n, r) => n + (r.totals.total ?? 0), 0))
      expect(wire).toHaveLength(4)
    } finally {
      await host.close()
    }
    const cold = await createDesktopHost(config, () => {})
    try {
      const next = await cold.request('usage/requests', { sessionId: 'ledger', limit: 2, cursor })
      expect(next.offset).toBe(2)
      expect(next.totalRequests).toBe(4)
    } finally {
      await cold.close()
    }
  },
  15000,
)
