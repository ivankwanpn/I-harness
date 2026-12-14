import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { withResource } from '../src/resource.mjs'
import { openRuntime } from '../src/runtime-modules.mjs'
import { modelUsageStore } from '../src/usage-store.mjs'

const birth = 'a'.repeat(64)
const sessionId = 'retry-fixture'
const locator = createHash('sha256')
  .update(JSON.stringify([sessionId, birth]))
  .digest('hex')
const step = {
  version: 1,
  sessionId,
  inputId: 'request',
  start: 2,
  step: 2,
  purpose: 'turn',
  profile: 'desk',
  protocol: 'openai-responses',
  model: 'fixture',
  billingKind: 'subscription',
}
const recovery = { ...step, contextRetry: 1, model: 'recovery' }
const usage = (inputTokens) => ({ inputTokenSemantics: 'includes-cache', inputTokens, outputTokens: 1 })
const retry = (id, attempt, tokens) => ({ ...id, attempt, usage: usage(tokens) })
const terminal = (id, outcome, ...tokens) => ({ ...id, outcome, attempts: tokens.map(usage) })

async function fixture(storage, authorize = () => {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-usage-retries-'))
  const ledger = modelUsageStore(storage, root, sessionId, birth, authorize)
  const cold = modelUsageStore(storage, root, sessionId, birth)
  onTestFinished(async () => {
    await ledger.close()
    await rm(root, { recursive: true, force: true })
  })
  return { root, ledger, cold }
}

const runtime = process.env.IH_AUDIT_GATEWAY ?? process.env.IH_NEO_RUNTIME
function afterLastStop(snapshot, model) {
  const { pendingRetrySteps, models, ...total } = snapshot
  expect(pendingRetrySteps).toBe(1)
  expect(models.filter((r) => r.pendingRetrySteps).map((r) => [r.model, r.pendingRetrySteps])).toEqual([
    [model, 1],
  ])
  return { ...total, models: models.map(({ pendingRetrySteps, ...row }) => row) }
}

it.skipIf(!runtime)('projects the last durable retry point until its terminal replaces it', async () => {
  const load = await openRuntime(runtime)
  onTestFinished(() => load.close())
  const storage = await load('session-commit-log')
  const { root, ledger, cold } = await fixture(storage)
  expect(await cold.read()).toMatchObject({ steps: 0, attempts: 0 })
  expect(await readdir(root)).toEqual([])
  const retryRoot = path.join(root, '.retry-attempts')
  const first = retry(step, 1, 10)
  const second = retry(step, 2, 20)
  const other = retry(recovery, 1, 40)
  const observed = {
    ...first,
    text: 'synthetic prompt',
    inputComparison: { version: 1 },
    usage: { ...first.usage, reasoning: 'synthetic reasoning', key: 'synthetic key' },
  }
  const save = ledger.recordRetry(observed)
  observed.usage.inputTokens = 99
  await Promise.all([save, ledger.recordRetry(first), ledger.recordRetry(other), ledger.recordRetry(second)])
  expect(await readdir(root)).toEqual(['.retry-attempts'])
  const records = await withResource(
    await storage.openCommitLog({ root: retryRoot, sessionId: locator }, 'read'),
    (log) => {
      expect(log.header()).toEqual({ kind: 'ih-neo/model-usage-retries', schema: 1, sessionId, birth })
      return log.records().slice(1)
    },
  )
  expect(records.map((r) => r.ops)).toEqual(
    [first, other, second].map((modelRetryUsage) => [{ kind: 'meta', patch: { modelRetryUsage } }]),
  )
  const rows = []
  const pending = await cold.read((r, point) => rows.push([r, point]), true)
  expect(pending).toMatchObject({ steps: 2, attempts: 3, knownInputTokens: 70, pendingRetrySteps: 2 })
  const unrelated = modelUsageStore(storage, root, sessionId, 'b'.repeat(64))
  expect(await unrelated.read()).toMatchObject({ steps: 0, attempts: 0 })
  const point = ({ at, digest }) => ({ at, digest })
  expect(rows).toEqual([
    [terminal(step, 'retry-pending', 10, 20), point(records[2])],
    [terminal(recovery, 'retry-pending', 40), point(records[1])],
  ])
  const extra = terminal({ ...step, step: 3, model: 'other' }, 'end', 5)
  const mixed = await ledger.record(extra)
  expect(mixed).toMatchObject({ steps: 3, attempts: 4, knownInputTokens: 75 })
  expect(await cold.read()).toEqual(mixed)
  const completed = terminal(step, 'end', 10, 20, 30)
  const saved = await ledger.record(completed)
  expect(saved).toMatchObject({ steps: 3, attempts: 5, knownInputTokens: 105 })
  expect(await cold.read()).toEqual(saved)
  const visited = []
  await cold.visit((r, p) => visited.push([r, p]))
  expect(visited.map(([r]) => r)).toEqual([extra, completed, rows[1][0]])
  expect(visited[1][1].digest).not.toEqual(records[2].digest)
  expect(visited[2]).toEqual(rows[1])
  const stopped = terminal(recovery, 'stopped', 40)
  const closed = afterLastStop(saved, recovery.model)
  expect(await ledger.record(stopped)).toStrictEqual(closed)
  expect(await ledger.record(completed)).toStrictEqual(closed)
  expect(await cold.read()).toStrictEqual(closed)
  const final = []
  await cold.visit((r) => final.push(r))
  expect(final).toEqual([extra, completed, stopped])
  expect(rows[0][0]).toEqual(terminal(step, 'retry-pending', 10, 20))
})

function memoryStorage({ beforeAppend, afterAppend } = {}) {
  class Missing extends Error {}
  const logs = new Map()
  let writing = false
  function open(directory, mode) {
    const log = logs.get(directory)
    if (!log) throw new Missing()
    if (mode === 'write') {
      expect(writing).toBe(false)
      writing = true
    }
    return {
      header: () => log.header,
      records() {
        log.scans++
        return log.records
      },
      async append(record) {
        beforeAppend?.(log.header.kind)
        log.records.push({ ...record, entries: [] })
        afterAppend?.(log.header.kind)
      },
      async close() {
        if (mode === 'write') writing = false
      },
    }
  }
  return {
    logs,
    CommitLogNotFoundError: Missing,
    openCommitLog: (options, mode) => open(options.root, mode),
    createCommitLog({ root }, { header }) {
      expect(logs.has(root)).toBe(false)
      logs.set(root, { header, records: [{}], scans: 0 })
      return open(root, 'write')
    },
  }
}

it('reconciles lost acknowledgements on the original writer queue and never appends a replay', async () => {
  const writes = []
  const storage = memoryStorage({
    afterAppend(kind) {
      writes.push(kind)
      throw Error('Lost acknowledgement')
    },
  })
  let owner = true
  const { ledger, cold } = await fixture(storage, () => {
    if (!owner) throw Error('Original writer closed')
  })
  const progress = retry(recovery, 1, 10)
  const complete = terminal(recovery, 'failed', 10)
  await expect(cold.recordRetry(progress)).rejects.toMatchObject({ code: 'MODEL_USAGE_WRITER_REQUIRED' })
  const [, , summary] = await Promise.all([
    ledger.recordRetry(progress),
    ledger.recordRetry(progress),
    ledger.record(complete),
  ])
  expect(summary).toMatchObject({ steps: 1, attempts: 1, knownInputTokens: 10 })
  expect(await cold.read()).toEqual(summary)
  await ledger.recordRetry(progress)
  expect(writes).toEqual(['ih-neo/model-usage-retries', 'ih-neo/model-usage-recovery'])
  owner = false
  await expect(ledger.recordRetry(progress)).rejects.toThrow('Original writer closed')
  await ledger.close()
  await expect(ledger.recordRetry(progress)).rejects.toMatchObject({ code: 'MODEL_USAGE_CLOSED' })
})

it('checks the durable attempt even if the acknowledgement of the second append is lost', async () => {
  let writes = 0
  const storage = memoryStorage({
    beforeAppend() {
      if (++writes === 1) throw Error('Failed before commit')
    },
    afterAppend() {
      throw Error('Lost acknowledgement')
    },
  })
  const { ledger, cold } = await fixture(storage)
  await ledger.recordRetry(retry(step, 1, 10))
  expect(writes).toBe(2)
  expect(await cold.read()).toMatchObject({ steps: 1, attempts: 1, knownInputTokens: 10 })
})

it('keeps the original prefix when both writes of the next attempt fail before commit', async () => {
  let writes = 0
  const storage = memoryStorage({
    beforeAppend() {
      if (++writes > 1) throw Error('Failed before commit')
    },
  })
  const { ledger, cold } = await fixture(storage)
  await ledger.recordRetry(retry(step, 1, 10))
  await expect(ledger.recordRetry(retry(step, 2, 20))).rejects.toThrow('Failed before commit')
  expect(writes).toBe(3)
  expect(await cold.read()).toMatchObject({ steps: 1, attempts: 1, knownInputTokens: 10 })
})

it('rechecks ownership and keeps a rejected terminal out of subsequent snapshots', async () => {
  let owner = true
  let failures = 0
  const storage = memoryStorage({
    beforeAppend(kind) {
      if (kind === 'ih-neo/model-usage' && !failures) {
        owner = false
        failures++
        throw Error('Failed before commit')
      }
    },
  })
  const { ledger, cold } = await fixture(storage, () => {
    if (!owner) throw Error('Lost writer')
  })
  await ledger.recordRetry(retry(step, 1, 10))
  await expect(ledger.record(terminal(step, 'end', 10, 20))).rejects.toThrow('Lost writer')
  owner = true
  const other = await ledger.record(terminal({ ...step, step: 3 }, 'end', 5))
  expect(other).toMatchObject({ steps: 2, attempts: 2, knownInputTokens: 15 })
  expect(await cold.read()).toEqual(other)
  const closed = afterLastStop(other, step.model)
  expect(await ledger.record(terminal(step, 'stopped', 10))).toStrictEqual(closed)
  expect(await cold.read()).toStrictEqual(closed)
})

it('rejects gaps, changed identities and inconsistent terminals without advancing another step', async () => {
  const storage = memoryStorage()
  const { ledger, cold, root } = await fixture(storage)
  await expect(ledger.recordRetry(retry({ ...step, sessionId: 'other' }, 1, 1))).rejects.toMatchObject({
    code: 'MODEL_USAGE_SOURCE_INVALID',
  })
  await expect(ledger.recordRetry(retry(step, 2, 1))).rejects.toThrow()
  expect(await readdir(root)).toEqual([])
  await ledger.recordRetry(retry(step, 1, 10))
  await expect(ledger.recordRetry(retry(step, 1, 11))).rejects.toThrow()
  for (const change of [
    { model: 'other' },
    { protocol: 'other' },
    { profile: 'other' },
    { billingKind: undefined },
    { contextRetry: 1 },
    { step: 3 },
    { purpose: 'aside' },
    { inputId: 'other' },
    { start: 1 },
  ]) {
    await expect(ledger.recordRetry(retry({ ...step, ...change }, 2, 20))).rejects.toThrow()
  }
  await ledger.recordRetry(retry(step, 2, 20))
  await expect(ledger.record(terminal(step, 'failed', 10))).rejects.toThrow()
  await expect(ledger.record(terminal(step, 'end', 10, 21, 30))).rejects.toThrow()
  await expect(ledger.record(terminal({ ...step, model: 'new' }, 'failed', 10, 20))).rejects.toThrow()
  await expect(ledger.record(terminal(step, 'retry-pending', 10, 20))).rejects.toMatchObject({
    code: 'MODEL_USAGE_INVALID',
  })
  const saved = await ledger.record(terminal(step, 'failed', 10, 20))
  await expect(ledger.recordRetry(retry(step, 3, 30))).rejects.toThrow()
  expect(await cold.read()).toEqual(saved)
  expect(saved).toMatchObject({ steps: 1, attempts: 2, knownInputTokens: 30 })
})

it('keeps ordinary writes incremental and validates all lanes before visiting any receipt', async () => {
  const storage = memoryStorage()
  const { ledger, cold, root } = await fixture(storage)
  const complete = terminal(step, 'end', 10)
  for (let i = 1; i <= 100; i++) {
    const summary = await ledger.record({ ...complete, step: step.step + i })
    expect(summary.attempts).toBe(i)
  }
  const original = storage.logs.get(root)
  expect(original.scans).toBeLessThanOrEqual(1)
  await expect(ledger.recordRetry(retry({ ...step, step: 3 }, 1, 10))).rejects.toMatchObject({
    code: 'MODEL_USAGE_CONFLICT',
  })
  expect(storage.logs.size).toBe(1)
  expect(await readdir(root)).toEqual([])
  await ledger.recordRetry(retry(step, 1, 10))
  await ledger.record(terminal(step, 'failed', 10))
  await ledger.close()
  const patch = original.records.at(-1).ops[0].patch
  patch.modelUsage = terminal(step, 'failed', 99)
  const visited = []
  await expect(cold.visit((r) => visited.push(r))).rejects.toThrow()
  patch.modelUsage = terminal(step, 'retry-pending', 10)
  await expect(cold.read((r) => visited.push(r))).rejects.toMatchObject({ code: 'MODEL_USAGE_INVALID' })
  expect(visited).toEqual([])
})
