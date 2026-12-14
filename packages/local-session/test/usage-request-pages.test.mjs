import { it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { createUsageRequestReader } from '../src/usage-requests.mjs'
const sha = (v) => createHash('sha256').update(v).digest('hex')
function sample(id, offset) {
  return {
    receipt: {
      version: 1,
      sessionId: 'ledger',
      inputId: id,
      start: offset + 1,
      step: offset + 1,
      purpose: 'turn',
      outcome: 'end',
      model: 'm',
      attempts: [
        { inputTokens: 10, inputTokenSemantics: 'includes-cache', cacheReadTokens: 0, outputTokens: 1 },
      ],
    },
    point: { at: new Date(1700000000000 + offset).toISOString(), digest: sha(id) },
  }
}
it('holds one immutable local page while newer receipts arrive, rejects a stale cold cursor, and never crosses a birth or purpose', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => sample('r' + i, i))
  let reads = 0
  const port = {
    id: 'ledger',
    scope: 'site',
    birth: sha('birth'),
    signal: new AbortController().signal,
    ledger: {
      async read(cb) {
        reads++
        for (const { receipt, point } of rows) cb(receipt, point)
      },
    },
    jobs: {
      async usage() {
        return { unconfirmed: 1 }
      },
    },
  }
  const page = createUsageRequestReader(),
    first = await page(port, { limit: 2 })
  expect(first.rows.map((r) => r.inputId)).toEqual(['r4', 'r3'])
  rows.push(sample('new', 5))
  const second = await page(port, { limit: 2, cursor: first.next })
  expect(second.rows.map((r) => r.inputId)).toEqual(['r2', 'r1'])
  expect(second.totalRequests).toBe(5)
  expect(reads).toBe(1)
  await expect(createUsageRequestReader()(port, { cursor: first.next })).rejects.toMatchObject({
    code: 'USAGE_PAGE_CHANGED',
  })
  await expect(page({ ...port, birth: sha('replacement') }, { cursor: first.next })).rejects.toMatchObject({
    code: 'USAGE_PAGE_CHANGED',
  })
  await expect(page(port, { cursor: first.next, purpose: 'aside' })).rejects.toMatchObject({
    code: 'USAGE_PAGE_CHANGED',
  })
  expect((await page(port, { limit: 1 })).rows[0].inputId).toBe('new')
})
