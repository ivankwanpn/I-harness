import { it, expect } from 'vitest'
import { mkdtempDisposable, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { shellInputs } from '../src/shell-input.mjs'
import { shellPlan, verifyShellEvidence } from '../src/isolated-shell.mjs'
import { goalRoundObservation } from '../src/goal-round-evidence.mjs'

const revision = '3'.repeat(40),
  runtimeSha256 = 'a'.repeat(64)
it('does not create a runtime observation from a requested WSL distribution or a policy digest', () => {
  const plan = shellPlan(
    { scope: 'test', sessionId: 'sample', birth: 'initial', revision, runtimeSha256, distribution: 'Ubuntu' },
    { command: 'wc -l example.txt' },
  )
  const runId = 'e'.repeat(64)
  const native = {
    recipe: plan.recipe,
    launched: true,
    treeDrained: true,
    interactive: false,
    timeoutMs: null,
    runtimeSha256,
    runId,
    runtimeProfile: { runtimeSha256 },
    revision,
    commandSha256: plan.commandSha256,
    policyDigest: plan.digest,
    limits: plan.limits,
    interpreter: { name: 'sh' },
    isolation: {
      uid: 1000,
      memoryBytes: 700 * 1024 * 1024,
      tasks: 64,
      swapBytes: 0,
      cpuQuotaMicros: 150000,
      cpuPeriodMicros: 100000,
    },
    launcher: {
      uid: 1000,
      capabilitiesDropped: true,
      workspaceReadOnly: true,
      tmpBytes: 64 * 1024 * 1024,
      cwd: '/workspace',
      networkNamespaceIsolated: true,
      loopbackOnly: true,
      stdin: 'closed',
    },
  }
  expect(verifyShellEvidence(plan, native, runId)).toBe(false)
  expect(
    verifyShellEvidence(
      plan,
      { ...native, observedTarget: { platform: 'wsl2', distribution: 'Different' } },
      runId,
    ),
  ).toBe(false)
  expect(verifyShellEvidence(plan, { ...native, observedTarget: { ...plan.target } }, runId)).toBe(true)
})

it('revokes one pending write on a view change without stopping the job or reporting delivery', async () => {
  const job = {
    id: 'job',
    sessionId: 'main',
    kind: 'project_shell',
    birth: 'a',
    owned: true,
    status: 'running',
    interactive: true,
    runId: 'run',
  }
  const inputs = shellInputs(),
    messages = [],
    records = []
  const waiting = Promise.withResolvers(),
    gate = Promise.withResolvers()
  const owner = new AbortController(),
    view = new AbortController()
  const off = inputs.attach(
    job,
    {
      runId: job.runId,
      async send(input, signal) {
        waiting.resolve()
        await gate.promise
        signal.throwIfAborted()
        messages.push(input.text)
        return { requestId: input.requestId, bytes: Buffer.byteLength(input.text), eof: false }
      },
    },
    owner.signal,
    async (rec) => {
      records.push(rec)
    },
  )
  try {
    const input = { jobId: job.id, runId: job.runId, text: 'test line', eof: false, requestId: 'a' }
    const jobs = { get: async () => job }
    const pending = inputs.write(job.sessionId, input, jobs, view.signal)
    await waiting.promise
    view.abort()
    gate.resolve()
    const result = await pending
    expect(result.confirmed).toBe(false)
    expect(owner.signal.aborted).toBe(false)
    expect(messages).toEqual([])
    expect(records).toMatchObject([{ requestId: 'a', confirmed: false, bytes: 9 }])
    expect(JSON.stringify(records)).not.toContain(input.text)
    expect(await inputs.write(job.sessionId, input, jobs, owner.signal)).toEqual(result)
    expect(records).toHaveLength(1)
  } finally {
    gate.resolve()
    await off()
  }
})
const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'does not turn stale job results back into evidence through saved outputs or previous rounds',
  async () => {
    const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-evidence-'))
    try {
      const root = path.join(scratch.path, 'project'),
        home = path.join(scratch.path, 'home')
      await mkdir(root)
      await withResource(await localWorkspace(root, { home, runtime }), async (ws) => {
        await withResource(await ws.location('main').writer(false), async (log) => {
          const append = (neoTextFact) =>
            log.append({ entries: [], ops: [{ kind: 'meta', patch: { neoTextFact } }] })
          const goalId = 'goal',
            rounds = new Map(),
            evidence = new Map(),
            selected = new Set()
          const data = { state: { goalId }, rounds, evidence, roundsByGoal: new Map([[goalId, selected]]) }
          for (const number of [1, 2]) {
            const inputId = 'turn-' + number
            rounds.set(inputId, { goalId, number })
            selected.add(inputId)
            await append({ type: 'input/admitted', inputId, text: 'Review' })
            const start = log.records().length
            await append({ type: 'turn/start', inputId })
            const request = log.records().length
            const calls = ['read_saved_output', 'read_tool_result', 'read_job', 'read_command_output'].map(
              (name, i) => ({ id: 'call' + i, name, argumentsJson: '{}' }),
            )
            await append({ type: 'tool/request', inputId, start, text: '', calls })
            for (const c of calls) {
              await append({
                type: 'tool/result',
                inputId,
                start,
                request,
                callId: c.id,
                content: 'cached exit 0',
              })
              const id = 'round:' + number + '/tool:' + request + '/' + c.id
              if (number === 1)
                evidence.set(id, { id, usable: true, digest: 'd'.repeat(64), summary: 'old result' })
            }
            await append({ type: 'turn/end', start, inputId, answer: 'Review complete' })
            const observed = goalRoundObservation(log, inputId, data, [])
            expect(observed.evidence.map((x) => x.id)).toEqual(['answer'])
          }
        })
      })
    } finally {
      await scratch.remove()
    }
  },
)
