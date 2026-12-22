import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { expect, onTestFinished, test } from 'vitest'
import { setModelRuntimeFactoryForTest } from '../../packages/local-session/src/model-runtime-host.mjs'

const it = test
const sessionId = 'ledger'
const selection = { profile: 'fixture', model: 'reviewer' }
const protocol = 'openai-compatible'
const review = {
  kind: 'review',
  operationId: 'inspect-balance',
  selection,
  brief: 'Check the closing balance.',
  files: ['balance.txt'],
  maxModelAttempts: 3,
}
const selected = 'Closing balance = 47'
const answer = 'The closing balance is 47.'
const usage = [
  { inputTokens: 10, cacheReadTokens: 4, outputTokens: 2, inputTokenSemantics: 'includes-cache' },
  { inputTokens: 4, cacheReadTokens: 0, outputTokens: 1, inputTokenSemantics: 'includes-cache' },
  { inputTokens: 20, cacheReadTokens: 8, outputTokens: 3, inputTokenSemantics: 'includes-cache' },
]

// The commit log is the Neo-owned package. Cold readers have no provider at all.
async function fixture() {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-review-attempts-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  const home = join(root.path, 'state')
  await mkdir(project)
  await writeFile(join(project, review.files[0]), selected)
  const storage = neoCommitLog
  return async function open(run, stream) {
    const runtime = {
      load(entry) {
        throw new Error('Unexpected legacy runtime load: ' + entry)
      },
    }
    if (!stream) return withResource(await localWorkspace(project, { home, runtime }), run)
    const binding = {
      providerId: selection.profile,
      modelId: selection.model,
      protocol,
      client: { stream },
    }
    const restore = setModelRuntimeFactoryForTest(async () => ({
      resolveModel: () => ({ status: 'ready', binding }),
    }))
    try {
      return await withResource(await localWorkspace(project, { home, runtime }), run)
    } finally {
      restore()
    }
  }
}

function attempts(...ordinals) {
  return ordinals.map((n, index) => {
    const { inputTokens: input, cacheReadTokens: cacheRead, outputTokens: output } = usage[n - 1]
    return { attempt: index + 1, input, cacheRead, output, total: input + output }
  })
}

async function checkTotals(ws, receipts, expected) {
  const location = ws.location(sessionId)
  const local = await withResource(await location.read(), (log) => location.usage(log))
  const stats = await ws.usageStatistics()
  const modelWork = { receipts, unconfirmed: 0 }
  expect(stats).toMatchObject({ issues: 0, modelWork, sessions: [{ sessionId, modelWork }] })
  for (const summary of [local, stats.usage, stats.sessions[0].usage]) {
    expect(summary).toMatchObject(expected)
    if (!expected.pendingRetrySteps) expect(summary).not.toHaveProperty('pendingRetrySteps')
  }
}

function reviewProvider(retryStep, finish) {
  const steps = []
  const dispatched = []
  const continuation = { cursor: 'after-read' }
  async function* stream({ messages, tools, signal }) {
    const step = steps.push({ messages, offered: tools.map((tool) => tool.name).sort() })
    function dispatch() {
      signal.throwIfAborted()
      const ordinal = dispatched.push(step)
      return { type: 'usage', usage: { ...usage[ordinal - 1] } }
    }
    function* retry() {
      yield { type: 'retry', retry: { phase: 'waiting' } }
      yield { type: 'retry', retry: { phase: 'attempting' } }
      // The next pull after attempting is the actual retry, even within the same stream.
      yield dispatch()
    }
    yield dispatch()
    if (step === retryStep) yield* retry()
    if (step === 1) {
      const { files } = JSON.parse(messages.find((m) => m.role === 'user').content)
      yield { type: 'tool_call', call: { id: 'read', name: 'review_read', args: { id: files[0].id } } }
      yield { type: 'end', providerContinuation: continuation }
      return
    }
    if (step === 2 && finish === 'retry') yield* retry()
    if (step === 2 && finish === 'tool') {
      yield { type: 'tool_call', call: { id: 'search', name: 'review_search', args: { query: '47' } } }
    } else {
      yield { type: 'text/chunk', text: answer }
    }
    yield { type: 'end' }
  }
  return { stream, steps, dispatched, continuation }
}

it.each([
  { retryStep: 1, finish: 'answer', outcome: 'end' },
  { retryStep: 1, finish: 'retry', outcome: 'failed', code: 'MODEL_RETRY_DECLINED' },
  { retryStep: 2, finish: 'answer', outcome: 'end' },
  { retryStep: 2, finish: 'retry', outcome: 'failed', code: 'MODEL_RETRY_DECLINED' },
  { retryStep: 2, finish: 'tool', outcome: 'tools', code: 'REVIEW_ATTEMPTS_EXHAUSTED' },
])('enforces the review budget for $finish after retrying step $retryStep', async (scenario) => {
  const { retryStep, finish, outcome, code } = scenario
  const open = await fixture()
  const { stream, steps, dispatched, continuation } = reviewProvider(retryStep, finish)
  const start = (ws, jobs) => ws.modelWork.start(sessionId, review, jobs, ws.load.signal)
  const job = await open(
    (ws) =>
      withResource(ws.backgroundJobs(), async (jobs) => {
        const accepted = await start(ws, jobs)
        return jobs.join(sessionId, accepted.id)
      }),
    stream,
  )
  expect(dispatched).toEqual(retryStep === 1 ? [1, 1, 2] : [1, 2, 2])
  const offered = ['review_read', 'review_search']
  expect(steps.map((s) => s.offered)).toEqual([offered, retryStep === 1 ? [] : offered])
  const messages = steps[1].messages
  expect(messages.find((m) => m.role === 'assistant')?.providerContinuation).toEqual(continuation)
  expect(messages.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'read' })
  expect(JSON.parse(messages.at(-1).content)).toMatchObject({ content: selected })
  expect(job.trigger).toBe('operator')
  if (code) {
    expect(job).toMatchObject({ status: 'failed', code })
    expect(job.result?.text).toBeUndefined()
  } else {
    expect(job).toMatchObject({ status: 'completed', result: { text: answer } })
  }

  await open(async (ws) => {
    const replay = await withResource(ws.backgroundJobs(), (jobs) => start(ws, jobs))
    expect(replay).toMatchObject({
      id: job.id,
      owned: false,
      status: job.status,
      modelSteps: 2,
      modelAttempts: 3,
    })
    const page = await ws.usageRequests(sessionId)
    expect(page).toMatchObject({ totalRequests: 2, unconfirmedJobs: 0 })
    const route = { inputId: job.id, start: 1, purpose: 'review', origin: 'operator', ...selection, protocol }
    expect(page.rows.toSorted((a, b) => a.step - b.step)).toMatchObject([
      { ...route, step: 1, outcome: 'tools', attempts: retryStep === 1 ? attempts(1, 2) : attempts(1) },
      { ...route, step: 2, outcome, attempts: retryStep === 1 ? attempts(3) : attempts(2, 3) },
    ])
    await checkTotals(ws, 2, {
      steps: 2,
      attempts: 3,
      reportedAttempts: 3,
      knownInputTokens: 34,
      cacheReadTokens: 12,
      cacheMissTokens: 22,
      outputTokens: 6,
      totalTokens: 40,
    })
  })
  expect(dispatched).toHaveLength(3)
})

it('keeps 12 + 5 tokens pending on disk after a late conflict with the sealed first attempt', async () => {
  const open = await fixture()
  const inputId = 'reconcile'
  const dispatched = []
  const routeChecks = []
  const notices = []
  let sealed
  const model = {
    binding: { version: 1, ...selection, fingerprint: 'a'.repeat(64) },
    protocol,
    async generate(request) {
      dispatched.push(1)
      request.onUsage({ attempt: 1, usage: { ...usage[0] } })
      if ((await request.onRetryWait(1)) === false) throw Error('First retry declined')
      sealed = await open((peer) => peer.usageRequests(sessionId))
      // The foreground model is injected directly. Revalidate its saved
      // named route at the retry gate, leaving both cold reads provider-free.
      const restore = setModelRuntimeFactoryForTest(async () => ({
        directory() {
          routeChecks.push('directory')
          return [{ id: selection.profile, configured: true, models: [{ id: selection.model }] }]
        },
        resolveModel({ sessionSelection }) {
          routeChecks.push(sessionSelection)
          return { status: 'ready', binding: {
            providerId: selection.profile, modelId: selection.model, protocol,
            contextMetadata: { identityCoverage: 'complete', bindingConfigFingerprint: model.binding.fingerprint },
            client: { stream() { throw Error('Route verification must not send a request') } },
          } }
        },
      }))
      try {
        if ((await request.beforeRetry(2)) === false) throw Error('Second attempt declined')
      } finally {
        restore()
      }
      dispatched.push(2)
      request.onUsage({ attempt: 2, usage: { ...usage[1] } })
      request.onUsage({ attempt: 1, usage: { outputTokens: 3 } })
      if ((await request.onRetryWait(2)) === false) throw Error('Expected a conflict, got a veto')
      dispatched.push(3)
      return { type: 'end' }
    },
  }
  const result = await open(async (ws) => {
    const location = ws.location(sessionId)
    return withResource(await location.writer(false), async (log) => {
      const active = await location.execute(log, model, { onModelUsage: (notice) => notices.push(notice) })
      return withResource(active, async ({ submit, session }) => {
        await submit(inputId, 'Reconcile the balance.')
        return session.settled(inputId)
      })
    })
  })
  const code = 'MODEL_RETRY_UNCONFIRMED'
  expect(result).toMatchObject({ status: 'failed', code })
  expect(routeChecks).toEqual(['directory', { provider: selection.profile, model: selection.model }])
  expect(dispatched).toEqual([1, 2])
  const pending = { inputId, purpose: 'turn', ...selection, protocol, outcome: 'retry-pending' }
  expect(sealed).toMatchObject({
    totalRequests: 1,
    rows: [{ ...pending, attempts: attempts(1), totals: { total: 12 } }],
  })
  const { start, step } = sealed.rows[0]
  expect(notices).toMatchObject([{ type: 'model/usage-unconfirmed', inputId, start, step, code }])

  await open(async (ws) => {
    const page = await ws.usageRequests(sessionId)
    expect(page).toMatchObject({
      totalRequests: 1,
      unconfirmedJobs: 0,
      rows: [
        { ...pending, start, step, attempts: attempts(1, 2), totals: { input: 14, output: 3, total: 17 } },
      ],
    })
    expect(page.rows[0]).not.toHaveProperty('inputComparison')
    await checkTotals(ws, 0, {
      steps: 1,
      pendingRetrySteps: 1,
      attempts: 2,
      reportedAttempts: 2,
      knownInputTokens: 14,
      cacheReadTokens: 4,
      cacheMissTokens: 10,
      outputTokens: 3,
      totalTokens: 17,
    })
  })
})
