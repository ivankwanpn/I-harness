import { expect, it } from 'vitest'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { modelUsageStore } from '../src/usage-store.mjs'

it('recovers a committed receipt after its acknowledgement is lost and never counts the call twice', async () => {
  const root = await mkdtemp(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'neo-usage-ack-'),
  )
  class Missing extends Error {}
  let header,
    owner = true,
    activeWriters = 0,
    appends = 0
  const records = [{ digest: 'a'.repeat(64) }]
  function open(mode) {
    if (mode === 'write') {
      expect(activeWriters).toBe(0)
      activeWriters++
    }
    return {
      records: () => records,
      header: () => header,
      async append(record) {
        records.push({ ...record, entries: [] })
        appends++
        if (appends === 1) throw Error('Lost response to committed append')
      },
      async close() {
        if (mode === 'write') activeWriters--
      },
    }
  }
  const storage = {
    CommitLogNotFoundError: Missing,
    async openCommitLog(_, mode) {
      if (!header) throw new Missing()
      return open(mode)
    },
    async createCommitLog(_, initial) {
      header = initial.header
      return open('write')
    },
  }
  const ledger = modelUsageStore(storage, root, 'one', records[0].digest, () => {
    if (!owner) throw Error('Original writer closed')
  })
  const observed = {
    version: 1,
    sessionId: 'one',
    inputId: 'request',
    start: 2,
    step: 2,
    purpose: 'turn',
    outcome: 'end',
    attempts: [{ inputTokens: 1000, cacheReadTokens: 750, inputTokenSemantics: 'includes-cache' }],
  }
  try {
    expect((await ledger.read()).attempts).toBe(0)
    const [first, replay] = await Promise.all([ledger.record(observed), ledger.record(observed)])
    expect(first).toMatchObject({ attempts: 1, comparableInputTokens: 1000, cacheHitRate: 0.75 })
    expect(replay).toEqual(first)
    expect(await ledger.read()).toEqual(first)
    await expect(ledger.record({ ...observed, outcome: 'failed' })).rejects.toMatchObject({
      code: 'MODEL_USAGE_CONFLICT',
    })
    owner = false
    await expect(ledger.record({ ...observed, step: 3 })).rejects.toThrow('Original writer closed')
    expect(appends).toBe(1)
  } finally {
    await ledger.close()
    await rmdir(root)
  }
  expect(activeWriters).toBe(0)
})
