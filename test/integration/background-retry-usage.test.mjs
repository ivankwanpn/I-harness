import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it } from 'vitest'

const gateway = process.env.IH_AUDIT_GATEWAY
const entry = pathToFileURL(createRequire(import.meta.url).resolve('@ih-neo/local-session')).href
const sessionId = 'book'
const request = {
  kind: 'review',
  operationId: 'manual-review',
  selection: { profile: 'fixture', model: 'reviewer' },
  brief: 'Check the synthetic closing balance.',
}
const route = { ...request.selection, protocol: 'openai-responses', billingKind: 'subscription' }
const first = {
  inputTokens: 137,
  cacheReadTokens: 96,
  outputTokens: 3,
  inputTokenSemantics: 'includes-cache',
}
const second = { ...first, inputTokens: 153, cacheReadTokens: 128, outputTokens: 7 }

// Only storage comes from the gateway. The real review, adapter and meter consume a controlled stream.
const owner = `
  import { once } from 'node:events'
  const [, entry, storageURL, fixture] = process.argv
  const { sessionId, request, first, second } = JSON.parse(fixture)
  const { localWorkspace, withResource } = await import(entry)
  const storage = await import(storageURL)
  const binding = {
    providerId: request.selection.profile,
    modelId: request.selection.model,
    protocol: 'openai-responses',
    budgetBinding: {
      version: 1,
      capability: {
        version: 1,
        route: 'openai-responses-subscription',
        evidenceId: 'adapter-budget-v1:openai-responses-subscription',
      },
    },
    client: {
      async *stream() {
        const extra = { text: request.brief, reasoning: 'fixture thought', apiKey: 'fixture key' }
        yield { type: 'usage', usage: { ...first, ...extra } }
        yield { type: 'retry', retry: { phase: 'waiting' } }
        // The adapter has consumed waiting. No second attempt can start until the parent replies.
        const resume = once(process, 'message')
        process.send((await accepted).id)
        const [action] = await resume
        if (action === 'failed') throw Error('Synthetic failure during the wait')
        yield { type: 'retry', retry: { phase: 'attempting' } }
        yield { type: 'usage', usage: second }
        yield { type: 'text/chunk', text: 'Balance confirmed.' }
        yield { type: 'end' }
      },
    },
  }
  const runtime = {
    load(name) {
      if (name === 'session-commit-log') return storage
      if (name === 'settings')
        return { resolveSettingsPath: () => process.env.IH_CONFIG_DIR + '/fixture.json' }
      if (name === 'provider-runtime/file') return {
        createFileProviderRuntime: () => ({ resolveModel: async () => ({ status: 'ready', binding }) }),
      }
    },
  }
  let accepted
  await withResource(await localWorkspace(process.cwd(), { runtime }), ws =>
    withResource(ws.backgroundJobs(), async jobs => {
      accepted = ws.modelWork.start(sessionId, request, jobs, ws.load.signal)
      await jobs.join(sessionId, (await accepted).id)
    }))
`

async function runReview(root, workspace, home, storageURL, status) {
  const fixture = JSON.stringify({ sessionId, request, first, second })
  const args = ['--input-type=module', '--eval', owner, entry, storageURL, fixture]
  const child = spawn(process.execPath, args, {
    cwd: workspace,
    env: {
      SystemRoot: process.env.SystemRoot,
      HOME: root,
      USERPROFILE: root,
      APPDATA: root,
      LOCALAPPDATA: root,
      TEMP: root,
      TMP: root,
      TMPDIR: root,
      IH_NEO_HOME: home,
      IH_CONFIG_DIR: root,
    },
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    timeout: 12000,
    killSignal: 'SIGKILL',
  })
  const closed = once(child, 'close')
  let error = ''
  child.stderr.setEncoding('utf8').on('data', (s) => (error += s))
  try {
    const [id] = await Promise.race([
      once(child, 'message'),
      closed.then(([code, signal]) => {
        throw Error(error || 'Review exited before retry-wait (' + (signal ?? code) + ')')
      }),
    ])
    if (status === 'unconfirmed') expect(child.kill('SIGKILL')).toBe(true)
    else child.send(status)
    const [code] = await closed
    if (status !== 'unconfirmed') expect(code, error).toBe(0)
    return id
  } finally {
    if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill('SIGKILL')
    await closed
  }
}

async function readModelEvents(ws, id) {
  const storage = await ws.load('session-commit-log')
  const parent = createHash('sha256').update(sessionId).digest('hex')
  const root = join(ws.root, '.jobs', ws.directoryId, parent, 'models')
  return withResource(await storage.openCommitLog({ root, sessionId: id }, 'read'), (log) =>
    log
      .records()
      .slice(1)
      .map((r) => r.ops[0].patch.neoJob)
      .filter((e) => e.type.startsWith('model-')),
  )
}

async function checkUsage(ws, coordinate, outcome) {
  const pending = outcome === 'retry-pending'
  const attempts = [{ attempt: 1, input: 137, cacheRead: 96, cacheMiss: 41, output: 3, total: 140 }]
  if (outcome === 'end')
    attempts.push({ attempt: 2, input: 153, cacheRead: 128, cacheMiss: 25, output: 7, total: 160 })
  const totals =
    outcome === 'end'
      ? { input: 290, cacheRead: 224, cacheMiss: 66, output: 10, total: 300 }
      : { input: 137, cacheRead: 96, cacheMiss: 41, output: 3, total: 140 }
  const modelWork = pending ? { receipts: 0, unconfirmed: 1 } : { receipts: 1, unconfirmed: 0 }
  const page = await ws.usageRequests(sessionId)
  expect(page).toMatchObject({
    sessionId,
    totalRequests: 1,
    unconfirmedJobs: modelWork.unconfirmed,
    rows: [{ ...coordinate, origin: 'operator', outcome, attempts, totals }],
  })
  if (pending) expect(page.rows[0]).not.toHaveProperty('inputComparison')

  const usage = {
    steps: 1,
    attempts: attempts.length,
    reportedAttempts: attempts.length,
    knownInputTokens: totals.input,
    cacheReadTokens: totals.cacheRead,
    cacheMissTokens: totals.cacheMiss,
    outputTokens: totals.output,
    totalTokens: totals.total,
  }
  const loc = ws.location(sessionId)
  expect(await withResource(await loc.read(), (log) => loc.usage(log))).toMatchObject(usage)
  expect(await ws.usageStatistics()).toMatchObject({
    issues: 0,
    modelWork,
    usage,
    sessions: [{ sessionId, modelWork, usage }],
  })
}

it.skipIf(!gateway).each([
  ['unconfirmed', 'retry-pending'],
  ['completed', 'end'],
  ['failed', 'failed'],
])(
  'counts each operator review attempt once when the reopened job is %s',
  async (status, outcome) => {
    const root = await mkdtemp(join(tmpdir(), 'neo-background-retry-'))
    try {
      const workspace = join(root, 'project')
      const home = join(root, 'state')
      await mkdir(workspace)
      const native = createRequire(resolve(gateway, 'cli', 'package.json'))
      const storageURL = pathToFileURL(native.resolve('@i-harness/session-commit-log')).href
      const id = await runReview(root, workspace, home, storageURL, status)
      // The reopened workspace has no model runtime, even when the operation ID is replayed.
      const runtime = { load: (name) => (name === 'session-commit-log' ? import(storageURL) : undefined) }
      await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) => {
        const pending = outcome === 'retry-pending'
        const coordinate = { inputId: id, start: 1, step: 1, purpose: 'review', ...route }
        const identity = { version: 1, sessionId, ...coordinate }
        const receipt = { ...identity, outcome, attempts: outcome === 'end' ? [first, second] : [first] }
        const job = await withResource(ws.backgroundJobs(), async (jobs) => {
          const found = await ws.modelWork.lookup(sessionId, request.operationId, jobs)
          const replay = await ws.modelWork.start(sessionId, request, jobs, ws.load.signal)
          expect(replay).toMatchObject({ id, status, owned: false })
          return found
        })
        expect(job).toMatchObject({
          id, sessionId, status, owned: false, trigger: 'operator', modelDispatch: true,
        })
        if (pending) {
          expect(job.lastObservedStatus).toBe('running')
          expect(job.retryUsage).toStrictEqual(receipt)
          expect(job).not.toHaveProperty('usageReceipt')
        } else {
          expect(job.usageReceipt).toMatchObject(receipt)
          expect(job).not.toHaveProperty('retryUsage')
        }

        const events = await readModelEvents(ws, id)
        expect(events.map((e) => e.type)).toEqual([
          'model-dispatch',
          'model-retry',
          ...(pending ? [] : ['model-usage']),
        ])
        expect(events[1]).toStrictEqual({
          type: 'model-retry',
          observation: { ...identity, attempt: 1, usage: first },
        })
        if (!pending) expect(events[2].receipt).toMatchObject(receipt)
        const files = await readdir(home, { recursive: true })
        expect(files.map((file) => basename(file))).not.toContain('.retry-attempts')
        await checkUsage(ws, coordinate, outcome)
      })
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    }
  },
  20000,
)
