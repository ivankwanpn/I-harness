import { expect, it } from 'vitest'
import { probeAtomic } from '../../../audit/probe-atomic-patch.mjs'

it.skipIf(!process.env.IH_AUDIT_GATEWAY)(
  'publishes on three protocols and observes real CLI process cuts at the Git transaction',
  async () => {
    const results = await probeAtomic(undefined)
    expect(results).toHaveLength(6)
    expect(results.map((r) => r.publication)).toEqual([
      'confirmed',
      'confirmed',
      'confirmed',
      'unconfirmed',
      'confirmed',
      'confirmed',
    ])
    expect(results.filter((r) => !r.resultRecorded).map((r) => r.cut)).toEqual(['before', 'after'])
  },
  120000,
)
