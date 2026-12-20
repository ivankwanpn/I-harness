import { expect, it } from 'vitest'
import { qualifyBatchedReads, qualifyHistory } from '../../../audit/probe-model-history.mjs'
import { qualifyResultPages } from '../../../audit/probe-tool-result-pages.mjs'

it.skipIf(!process.env.IH_AUDIT_GATEWAY)(
  'follows dependent references from one original large result across three native protocols',
  async () => {
    const evidence = await qualifyResultPages({ links: 3 })
    expect(evidence.runs).toHaveLength(3)
    for (const r of evidence.runs) {
      expect(r.firstViewBytes).toBeLessThan(2000)
      expect(r.originalResultBytes).toBeGreaterThan(50000)
      expect(r).toMatchObject({ sourceReadCount: 1, requests: 6, offlineDuplicateRequests: 0 })
    }
  },
  60000,
)

it.skipIf(!process.env.IH_AUDIT_GATEWAY)(
  'returns independent original receipts in pages over the three native protocols with offline idempotence',
  async () => {
    const result = await qualifyBatchedReads({ turns: 32, count: 17, compareSerial: false })
    expect(result.runs).toHaveLength(3)
    for (const r of result.runs) {
      expect(r).toMatchObject({
        records: 17,
        requests: 3,
        checksum: result.checksum,
        duplicateNetworkRequests: 0,
      })
    }
  },
  60000,
)
it.skipIf(!process.env.IH_AUDIT_GATEWAY)(
  'leaves space for a real lookup and read while keeping every issued HTTP body within a small hard limit',
  async () => {
    const run = await qualifyHistory({ turns: 80, maxRequestBytes: 10000, protocols: ['chat'] })
    const bounded = run.results.find((r) => r.bounded)
    expect(bounded.localPreparations).toEqual([3, 1, 1])
    expect(bounded.toolResults).toEqual(['find', 'read'])
    expect(bounded.window.retention).toMatchObject({ leadingTurns: 1, recentTurns: 1 })
    expect(bounded.window.previousTurn.retained).toBe('full')
    expect(Math.max(...bounded.packetBytes)).toBeLessThanOrEqual(10000)
  },
  40000,
)
it.skipIf(!process.env.IH_AUDIT_GATEWAY)(
  'recovers an omitted original tool result on all three native protocols and preserves the durable prefix on offline retry',
  async () => {
    const run = await qualifyHistory({ turns: 64, budgetBytes: 6000 })
    expect(run.results).toHaveLength(6)
    for (const result of run.results.filter((r) => r.bounded))
      expect(result.window.selectedBytes).toBeLessThanOrEqual(6000)
  },
  60000,
)
