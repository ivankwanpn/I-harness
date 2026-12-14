import { expect, it, vi } from 'vitest'
import { createUsageSummary } from '@ih-neo/model-usage'
import { usageReporter } from '../src/usage-reporter.mjs'

function receipt(inputId, purpose = 'turn') {
  return {
    version: 1,
    sessionId: 'ledger',
    inputId,
    purpose,
    step: 1,
    start: 1,
    outcome: 'end',
    profile: purpose === 'review' ? 'reviewer' : 'primary',
    model: 'same',
    protocol: 'openai-compatible',
    attempts: [
      { inputTokenSemantics: 'includes-cache', inputTokens: 100, cacheReadTokens: 40, outputTokens: 8 },
    ],
  }
}
const summary = (...receipts) => {
  const meter = createUsageSummary()
  for (const r of receipts) meter.add(r)
  return meter.snapshot()
}
function state() {
  const committed = [],
    notices = [],
    readJobs = vi.fn().mockResolvedValue(new Map())
  const ledger = {
    record: async (r) => {
      committed.push(r)
      return summary(...committed)
    },
    read: vi.fn(async (add) => committed.forEach(add)),
  }
  const { record } = usageReporter({
    ledger,
    readJobs,
    account: vi.fn(),
    notify: (e) => notices.push([e.inputId, e.summary.steps, e.summary.totalTokens]),
  })
  return { record, ledger, readJobs, committed, notices }
}
const extra = () => new Map([['job', { digest: 'd1', receipt: receipt('job', 'review') }]])
it('orders concurrent turn and side-question updates without delaying native writes', async () => {
  const { record, readJobs, committed, notices } = state()
  const started = Promise.withResolvers(),
    gate = Promise.withResolvers()
  readJobs.mockImplementationOnce(() => {
    started.resolve()
    return gate.promise
  })
  const a = record(receipt('A'))
  await started.promise
  const b = record(receipt('B', 'aside'))
  await new Promise((r) => setImmediate(r))
  expect(committed).toHaveLength(2)
  expect(notices).toHaveLength(0)
  gate.resolve(new Map())
  await Promise.all([a, b])
  expect(notices).toEqual([
    ['A', 1, 108],
    ['B', 2, 216],
  ])
})
it('does not lose an already committed charge on intermittent failure reading a peer', async () => {
  const { record, readJobs, ledger, notices } = state()
  readJobs.mockResolvedValue(extra())
  await record(receipt('A'))
  readJobs.mockRejectedValueOnce(Error('temporary read error'))
  await expect(record(receipt('B'))).rejects.toThrow('temporary')
  await record(receipt('C'))
  await record(receipt('D'))
  expect(ledger.read).toHaveBeenCalledTimes(2)
  expect(notices).toEqual([
    ['A', 2, 216],
    ['C', 4, 432],
    ['D', 5, 540],
  ])
})
it('rechecks a replaced or rolled back job without accumulating the prior receipt', async () => {
  const { record, readJobs, notices } = state()
  const after = extra()
  after.get('job').receipt.attempts[0].outputTokens = 18
  after.get('job').digest = 'd2'
  readJobs.mockResolvedValueOnce(extra()).mockResolvedValueOnce(after)
  await record(receipt('A'))
  await record(receipt('B'))
  await record(receipt('C'))
  expect(notices).toEqual([
    ['A', 2, 216],
    ['B', 3, 334],
    ['C', 3, 324],
  ])
})

it('keeps a later write failure visible when a slow successful read finishes', async () => {
  const a = receipt('A'),
    b = receipt('B', 'aside'),
    started = Promise.withResolvers(),
    gate = Promise.withResolvers()
  const failure = Object.assign(Error('disk failure'), { code: 'WRITE_FAILED' })
  const report = []
  const events = usageReporter({
    ledger: {
      record: async (r) => {
        if (r === b) throw failure
        return summary(r)
      },
    },
    readJobs: () => {
      started.resolve()
      return gate.promise
    },
    account: vi.fn(),
    notify: (e) => report.push([e.type, e.inputId, e.code]),
  })
  const success = events.record(a)
  await started.promise
  const failed = events.record(b).catch((e) => events.recordError(e, b))
  await new Promise((resolve) => setImmediate(resolve))
  expect(report).toEqual([])
  gate.resolve(new Map())
  await Promise.all([success, failed])
  expect(report).toEqual([
    ['model/usage', 'A', undefined],
    ['model/usage-unconfirmed', 'B', 'WRITE_FAILED'],
  ])
})

it('shows the pending foreground prefix while a side question settles and replaces it exactly once', async () => {
  const calls = [],
    rows = new Map(),
    pending = { ...receipt('turn'), outcome: 'retry-pending' }
  const ledger = {
    record: async (r) => {
      rows.set(r.inputId, r)
      return summary(...rows.values())
    },
    recordRetry: async () => {
      rows.set('turn', pending)
      return pending
    },
    read: async (add) => {
      for (const r of rows.values()) add(r)
    },
  }
  const events = usageReporter({
    ledger,
    readJobs: async () => extra(),
    account: vi.fn(),
    notify: (e) => calls.push(e.summary),
  })
  await events.record(receipt('initial'))
  await events.recordRetry({})
  await events.record(receipt('side', 'aside'))
  expect(calls.at(-1)).toMatchObject({ steps: 4, pendingRetrySteps: 1, attempts: 4, totalTokens: 432 })
  await events.record({ ...receipt('turn'), attempts: [...pending.attempts, ...receipt('turn').attempts] })
  expect(calls.at(-1)).toMatchObject({ steps: 4, attempts: 5, totalTokens: 540 })
  expect(calls.at(-1).pendingRetrySteps).toBeUndefined()
})
