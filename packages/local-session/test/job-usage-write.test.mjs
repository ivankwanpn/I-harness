import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUsageSummary, meteredModel } from '@ih-neo/model-usage'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createWorkspaceJobs } from '../src/jobs.mjs'
import { withResource } from '../src/resource.mjs'
import { openRuntime } from '../src/runtime-modules.mjs'

const gateway = process.env.IH_AUDIT_GATEWAY ?? process.env.IH_NEO_RUNTIME
const sessionId = 'job-usage'
const birth = 'a'.repeat(64)
const origin = {
  trigger: 'operator',
  kind: 'review',
  sessionId,
  birth,
  operationId: 'review-1',
  requestDigest: 'b'.repeat(64),
  revision: 'c'.repeat(40),
  sourceKind: 'workspace',
  sources: [],
  brief: 'Synthetic review',
  binding: { profile: 'fixture', model: 'reviewer' },
  protocol: 'openai-responses',
}
const route = { ...origin.binding, protocol: origin.protocol, billingKind: 'subscription' }
const step = { sessionId, start: 1, step: 1, purpose: 'review' }
const first = { inputTokens: 10, cacheReadTokens: 4, inputTokenSemantics: 'includes-cache', outputTokens: 2 }
const second = { ...first, inputTokens: 30, cacheReadTokens: 20, outputTokens: 5 }
const different = { ...first, outputTokens: 3 }
const otherJob = 'd'.repeat(64)
const output = { type: 'stage', stage: 'output' }
const patch = (neoJob) => ({ ops: [{ kind: 'meta', patch: { neoJob } }] })

// Keep the native lease, append queue and lastRecord check. Only interrupt the first retry.
function interruptRetry(log, fault, state) {
  return Object.create(log, {
    append: {
      async value(input) {
        let retry, terminal
        const receipt = await log.append((context) => {
          const draft = typeof input === 'function' ? input(context) : input
          const event = draft.ops[0].patch.neoJob
          state.writes.push(event.type)
          if (event.type === 'model-usage' && fault.startsWith('terminal-')) {
            terminal = event
            if (fault === 'terminal-other')
              return patch({ ...event, receipt: { ...event.receipt, attempts: [first, different] } })
            return draft
          }
          if (event.type !== 'model-retry' || state.prefix) return draft
          state.prefix = context.lastRecord.digest
          retry = event
          if (fault === 'before') throw Error('Rejected before persistence')
          if (fault === 'sequence') return patch(output)
          if (fault === 'usage')
            return patch({ type: event.type, observation: { ...event.observation, usage: different } })
          if (fault === 'dispatch')
            return patch({ type: event.type, observation: { ...event.observation, inputId: otherJob } })
          return draft
        })
        if (terminal) throw Error('Lost terminal acknowledgement')
        if (!retry || fault === 'delivered' || fault.startsWith('terminal-')) return receipt
        // Match just the last payload, or just the original slot, but never both.
        if (fault === 'sequence') await log.append(patch(retry))
        if (fault === 'head') await log.append(patch(output))
        throw Error('Lost retry acknowledgement')
      },
    },
  })
}

async function runReview(fault) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-job-usage-'))
  onTestFinished(() => root.remove())
  const load = await openRuntime(gateway)
  onTestFinished(() => load.close())
  const native = await load('session-commit-log')
  const state = { writes: [], flow: [], offered: [], recordError: vi.fn(), afterUsage: vi.fn() }
  const storage = {
    ...native,
    async createCommitLog(spec, initial) {
      state.spec = spec
      return interruptRetry(await native.createCommitLog(spec, initial), fault, state)
    },
  }
  const options = { root: root.path, sessionBirth: () => birth }
  const jobs = createWorkspaceJobs({
    ...options,
    storage,
    afterRetry(job, pending) {
      state.flow.push({ id: job.id, seq: job.seq, pending })
    },
    afterUsage: state.afterUsage,
  })
  const provider = {
    async generate(request) {
      state.flow.push('attempt 1')
      request.onUsage({ attempt: 1, usage: first })
      try {
        if ((await request.onRetryWait(1)) === false) throw Error('Host declined retry')
      } catch (error) {
        state.flow.push(error.code)
        throw error
      }
      request.signal.throwIfAborted()
      state.flow.push('attempt 2')
      request.onUsage({ attempt: 2, usage: second })
      return { type: 'end' }
    },
  }
  async function runner(signal, stage, events) {
    await stage('running')
    await events.dispatch()
    const model = meteredModel(provider, {
      ...route,
      recordRetry: events.recordRetry,
      async record(receipt) {
        state.offered.push(receipt)
        // A second writer must still be excluded while the meter hands back its final receipt.
        try {
          const other = await native.openCommitLog(state.spec, 'write')
          await other.close()
        } catch (error) {
          state.lockError = error.name
        }
        await events.recordUsage(receipt)
      },
      recordError: state.recordError,
    })
    try {
      await model.generate({ ...step, inputId: events.id, signal, messages: [], tools: [] }, () => {})
      return { status: 'completed' }
    } catch (error) {
      return { status: 'failed', code: error.code }
    }
  }
  try {
    const { id } = await jobs.start(origin, runner)
    state.id = id
    state.settled = await jobs.join(sessionId, id).catch((error) => ({ error }))
  } finally {
    state.closeError = await jobs.close().catch((error) => error)
  }
  const records = await withResource(await native.openCommitLog(state.spec, 'read'), (log) => log.records())
  expect(state.spec.sessionId).toBe(state.id)
  expect(records[2]).toMatchObject({ seq: 3, digest: state.prefix })
  expect(state.writes.filter((type) => type === 'model-retry')).toHaveLength(1)
  expect(state.lockError).toBe('SessionLockConflictError')
  state.events = records.slice(1).map((r) => r.ops[0].patch.neoJob)
  state.identity = { version: 1, ...step, inputId: state.id, ...route }
  state.cold = createWorkspaceJobs({ ...options, storage: native })
  onTestFinished(() => state.cold.close())
  return state
}

async function checkTerminal(state, receipt, status, totalTokens) {
  const { id, cold, events } = state
  expect(state.offered).toStrictEqual([receipt])
  expect(state.recordError).not.toHaveBeenCalled()
  expect(state.afterUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }), receipt)
  expect(state.closeError).toBeUndefined()
  expect(state.settled).toMatchObject({ id, status, owned: false, usageReceipt: receipt })
  expect(state.settled).not.toHaveProperty('retryUsage')
  expect(state.writes).toEqual(['stage', 'model-dispatch', 'model-retry', 'model-usage', 'settled'])
  expect(events.slice(-2)).toMatchObject([
    { type: 'model-usage', receipt },
    { type: 'settled', status },
  ])
  expect(await cold.get(sessionId, id, true)).toStrictEqual(state.settled)
  const summary = createUsageSummary()
  const rows = []
  const counts = await cold.usage(sessionId, birth, (row) => {
    rows.push(row)
    summary.add(row)
  })
  expect(counts).toStrictEqual({ receipts: 1, unconfirmed: 0 })
  expect(rows).toStrictEqual([receipt])
  expect(summary.snapshot()).toMatchObject({ steps: 1, attempts: receipt.attempts.length, totalTokens })
}

describe.skipIf(!gateway)('background model retry commits', () => {
  it('rejects a failed wait but settles the known attempt on the original dispatch', async () => {
    const state = await runReview('before')
    expect(state.flow).toEqual(['attempt 1', 'MODEL_RETRY_UNCONFIRMED'])
    expect(state.events.map((e) => e.type)).toEqual(['stage', 'model-dispatch', 'model-usage', 'settled'])
    expect(state.settled.code).toBe('MODEL_RETRY_UNCONFIRMED')
    await checkTerminal(state, { ...state.identity, outcome: 'failed', attempts: [first] }, 'failed', 12)
  })

  it.each(['delivered', 'lost'])('confirms one retry with a %s acknowledgement', async (ack) => {
    const state = await runReview(ack)
    const { identity, id } = state
    const pending = { ...identity, outcome: 'retry-pending', attempts: [first] }
    expect(state.flow).toStrictEqual(['attempt 1', { id, seq: 4, pending }, 'attempt 2'])
    expect(state.events.map((e) => e.type)).toEqual(state.writes)
    expect(state.events[2]).toStrictEqual({
      type: 'model-retry',
      observation: { ...identity, attempt: 1, usage: first },
    })
    await checkTerminal(state, { ...identity, outcome: 'end', attempts: [first, second] }, 'completed', 47)
  })

  it('preserves a result when only its exact terminal usage acknowledgement was lost', async () => {
    const state = await runReview('terminal-lost')
    await checkTerminal(
      state,
      { ...state.identity, outcome: 'end', attempts: [first, second] },
      'completed',
      47,
    )
  })
  it('does not settle the job on a different terminal observation', async () => {
    const state = await runReview('terminal-other')
    expect(state.settled.error).toMatchObject({ code: 'JOB_RECEIPT_UNCONFIRMED' })
    expect(state.afterUsage).not.toHaveBeenCalled()
    expect(state.events.at(-1)).toMatchObject({
      type: 'model-usage',
      receipt: { attempts: [first, different] },
    })
  })

  it.each(['sequence', 'head', 'usage', 'dispatch'])('does not confirm a different %s', async (fault) => {
    const state = await runReview(fault)
    expect(state.flow).toEqual(['attempt 1', 'MODEL_RETRY_UNCONFIRMED'])
    expect(state.afterUsage).not.toHaveBeenCalled()
    expect(state.recordError).toHaveBeenCalledTimes(1)
    expect(state.settled.error).toMatchObject({ code: 'JOB_RECEIPT_UNCONFIRMED' })
    expect(state.closeError).toMatchObject({ errors: [{ code: 'JOB_RECEIPT_UNCONFIRMED' }] })
    const observation = { ...state.identity, attempt: 1, usage: first }
    if (fault === 'usage') observation.usage = different
    if (fault === 'dispatch') observation.inputId = otherJob
    expect(state.events.slice(2)).toStrictEqual([
      ...(fault === 'sequence' ? [output] : []),
      { type: 'model-retry', observation },
      ...(fault === 'head' ? [output] : []),
    ])
  })
})
