import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { nodeTestTool } from '@ih-neo/proposal-verifier'
import { createWorkspaceJobs, jobStatusTool, startVerification } from '../src/jobs.mjs'
import { openRuntime } from '../src/runtime-modules.mjs'
import { typeCheckTool } from '../src/typecheck.mjs'

const gateway = process.env.IH_AUDIT_GATEWAY
const revision = 'a'.repeat(40)
const sessionId = 'verification'
const ctx = {
  sessionId,
  inputId: 'input',
  start: 1,
  request: 2,
  callId: 'check',
  signal: new AbortController().signal,
}
const terminal = ['passed', 'completed', 'stopped', 'failed', 'incomplete', 'unconfirmed']

async function fixture(beforeAck) {
  const root = await mkdtempDisposable(path.join(tmpdir(), 'neo-verification-stop-'))
  onTestFinished(() => root.remove())
  const load = await openRuntime(gateway)
  onTestFinished(() => load.close())
  const native = await load('session-commit-log')
  const events = []
  const open = (storage = native) => {
    const jobs = createWorkspaceJobs({ root: root.path, storage, onEvent: (row) => events.push(row) })
    onTestFinished(() => jobs.close())
    return jobs
  }
  // Interleave the competing action after the native append, before the queue gets its acknowledgement.
  const jobs = open({
    ...native,
    async createCommitLog(spec, initial) {
      const log = await native.createCommitLog(spec, initial)
      return Object.create(log, {
        append: {
          async value(record) {
            const receipt = await log.append(record)
            await beforeAck?.(receipt.ops[0].patch.neoJob, spec.sessionId)
            return receipt
          },
        },
      })
    },
  })
  async function readBack(id) {
    const settled = await jobs.join(sessionId, id)
    await jobs.close()
    const cold = open()
    expect(await cold.get(sessionId, id, true)).toEqual(settled)
    expect(await cold.list(sessionId)).toMatchObject([{ id, status: settled.status, owned: false }])
    const out = await jobStatusTool(cold).execute({ id }, ctx)
    expect(JSON.parse(out.content)).toMatchObject({ id, status: settled.status, owned: false })
    expect(await cold.cancel(sessionId, id)).toMatchObject({ status: settled.status, owned: false })
    expect(events.filter((row) => terminal.includes(row.status))).toMatchObject([
      { id, status: settled.status, seq: settled.seq },
    ])
    return settled
  }
  return { jobs, readBack }
}

const tests = {
  name: 'start_tests',
  verifier: nodeTestTool({}, {}),
  kind: 'verify_tests',
  code: 'VERIFY_STOPPED',
  result: {
    revision,
    verdict: 'passed',
    launched: true,
    treeDrained: true,
    exitCode: 0,
    terminalReason: 'natural-exit',
    summary: { counts: { tests: 1, passed: 1 } },
  },
}
const types = {
  name: 'start_typecheck',
  verifier: typeCheckTool({}, ''),
  kind: 'verify_types',
  code: 'TYPECHECK_STOPPED',
  result: {
    revision,
    verdict: 'passed',
    status: 'completed',
    ok: true,
    checkedFiles: 3,
    worker: { threadId: 1, exitCode: 0 },
    diagnostics: [],
  },
}

async function cancelFirst({ name, verifier, kind, result, errorCode }) {
  const finish = Promise.withResolvers()
  const { jobs, readBack } = await fixture(({ type }) => {
    if (type === 'cancel-requested') finish.resolve()
  })
  onTestFinished(() => finish.resolve())
  const running = Promise.withResolvers()
  let abortedAtReturn
  const start = startVerification(
    jobs,
    (onStage) => ({
      ...verifier,
      async execute(_, { signal }) {
        await onStage({ stage: 'launched', runId: 'run' })
        running.resolve()
        await finish.promise
        abortedAtReturn = signal.aborted
        return { content: JSON.stringify(result), errorCode }
      },
    }),
    name,
  )
  const { id } = JSON.parse((await start.execute({ revision }, ctx)).content)
  await running.promise
  const [stop] = await Promise.all([jobs.cancel(sessionId, id), jobs.cancel(sessionId, id)])
  expect(abortedAtReturn).toBe(false)
  expect(stop).toMatchObject({ kind, stopRequested: true, status: 'running' })
  const saved = await readBack(id)
  expect(saved.seq).toBe(stop.seq + 1)
  return saved
}

describe.skipIf(!gateway)('background verification stop receipts', () => {
  it.each([tests, types])('orders $name settlement after its queued stop', async (tool) => {
    expect(await cancelFirst(tool)).toMatchObject({
      status: 'stopped',
      code: tool.code,
      stopRequested: true,
      result: { ...tool.result, verdict: 'stopped', observedVerdict: 'passed', stopRequested: true },
    })
  })

  it('keeps a pass if the stop queues while settlement is being acknowledged', async () => {
    let stopping
    const { jobs, readBack } = await fixture(({ type }, id) => {
      if (type === 'settled') stopping = jobs.cancel(sessionId, id)
    })
    const start = startVerification(
      jobs,
      () => ({ ...tests.verifier, execute: async () => ({ content: JSON.stringify(tests.result) }) }),
      tests.name,
    )
    const { id } = JSON.parse((await start.execute({ revision }, ctx)).content)
    const saved = await readBack(id)
    expect(await stopping).toMatchObject({ id, status: 'passed' })
    expect(saved).toMatchObject({ status: 'passed', result: tests.result })
    expect(saved).not.toHaveProperty('stopRequested')
  })

  it('keeps an unconfirmed guest exit unconfirmed', async () => {
    const result = {
      verdict: 'unconfirmed',
      launched: true,
      treeDrained: false,
      diagnostic: 'VERIFY_RECEIPT_MISSING',
    }
    const errorCode = 'VERIFY_UNCONFIRMED'
    const saved = await cancelFirst({ ...tests, result, errorCode })
    expect(saved).toMatchObject({
      status: 'unconfirmed',
      code: errorCode,
      stopRequested: true,
    })
    expect(saved.result).toEqual(result)
  })

  it('stops start_tests during proposal capture without starting a guest', async () => {
    const { jobs, readBack } = await fixture()
    const capturing = Promise.withResolvers()
    const proposal = {
      async capture(_, signal) {
        capturing.resolve()
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        signal.throwIfAborted()
      },
    }
    const start = startVerification(jobs, (onStage) => nodeTestTool(proposal, { onStage }), 'start_tests')
    const { id } = JSON.parse((await start.execute({ revision }, ctx)).content)
    await capturing.promise
    await jobs.cancel(sessionId, id)
    expect(await readBack(id)).toMatchObject({
      kind: 'verify_tests',
      status: 'stopped',
      code: 'VERIFY_STOPPED',
      stopRequested: true,
      result: { revision, launched: false, verdict: 'stopped', stopRequested: true },
    })
  })
})
