import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localWorkspace, selectModel, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished } from 'vitest'

const id = 'invoices'
const selection = { profile: 'fixture', model: 'ledger' }
const first = { inputTokens: 10, outputTokens: 2, inputTokenSemantics: 'includes-cache' }
const second = { ...first, inputTokens: 20, outputTokens: 3 }
const summary = 'The invoice closes in April.'

async function startSummary() {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-auto-summary-retry-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  const home = join(root.path, 'state')
  await mkdir(project)
  const peer = await localWorkspace(project, { home, runtime: process.env.IH_AUDIT_GATEWAY })
  onTestFinished(() => peer.close())
  const jobs = peer.backgroundJobs()
  onTestFinished(() => jobs.close())

  const waiting = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const requests = []
  async function* stream({ tools }) {
    if (tools.length) {
      yield { type: 'usage', usage: { ...first, inputTokens: 3 } }
      yield { type: 'text/chunk', text: 'Recorded.' }
    } else {
      requests.push(1)
      yield { type: 'usage', usage: first }
      yield { type: 'retry', retry: { phase: 'waiting' } }
      // The adapter resumes here only after recording the first attempt.
      waiting.resolve('waiting')
      await resume.promise
      yield { type: 'retry', retry: { phase: 'attempting' } }
      // Only a pull after beforeRetry permits the provider to send again.
      requests.push(2)
      yield { type: 'usage', usage: second }
      yield { type: 'text/chunk', text: summary }
    }
    yield { type: 'end' }
  }

  const binding = {
    providerId: selection.profile,
    modelId: selection.model,
    protocol: 'openai-compatible',
    contextMetadata: { identityCoverage: 'complete', bindingConfigFingerprint: 'a'.repeat(64) },
    client: { stream },
  }
  const runtime = {
    load(name) {
      if (name === 'settings') return { resolveSettingsPath: () => join(root.path, 'settings.json') }
      if (name === 'provider-runtime/file')
        return {
          createFileProviderRuntime: () => ({ resolveModel: () => ({ status: 'ready', binding }) }),
        }
      return peer.load(name)
    },
  }
  const owner = await localWorkspace(project, { home, runtime })
  onTestFinished(() => owner.close())
  onTestFinished(() => resume.resolve())
  const client = await selectModel(owner.load, selection)
  const loc = owner.location(id)
  await withResource(await loc.writer(false), async (log) => {
    await withResource(await loc.execute(log, client, { historyBytes: 1024 }), async (actor) => {
      async function turn(inputId, text) {
        await actor.submit(inputId, text)
        expect(await actor.session.settled(inputId)).toMatchObject({ status: 'completed' })
      }
      await turn('history', 'April invoice evidence. '.repeat(80))
      await owner.autoSummary.drain(id)
      await owner.autoSummary.configure(id, 0, selection, owner.load.signal)
      await turn('trigger', 'Keep the closing date. '.repeat(32))
    })
  })

  const drained = owner.autoSummary.drain(id)
  expect(await Promise.race([waiting.promise, drained])).toBe('waiting')
  const state = await peer.autoSummary.status(id, jobs)
  expect(state).toMatchObject({
    enabled: true,
    pending: { dispatchClaimed: true, evidence: { turn: { inputId: 'trigger' } } },
    jobEvidence: { owned: false, dispatchRecorded: true },
  })
  const jobId = state.pending.jobId
  expect(requests).toEqual([1])
  const usage = () => peer.usageRequests(id, { purpose: 'summary' })
  expect(await usage()).toMatchObject({
    totalRequests: 1,
    unconfirmedJobs: 1,
    rows: [{ inputId: jobId, outcome: 'retry-pending', attempts: [{ attempt: 1, total: 12 }] }],
  })
  return {
    disable: () => peer.autoSummary.configure(id, state.policyVersion, null, peer.load.signal, jobs),
    async finish() {
      resume.resolve()
      await drained
      const job = await jobs.get(id, jobId)
      expect(job).toMatchObject({ trigger: 'automatic-summary', kind: 'summary' })
      expect(job).not.toHaveProperty('retryUsage')
      const page = await usage()
      expect(page).toMatchObject({ totalRequests: 1, unconfirmedJobs: 0, rows: [{ inputId: jobId }] })
      const [receipt] = page.rows
      const { selected } = await peer.modelWork.context(id)
      const stats = await peer.usageStatistics()
      expect(stats.modelWork).toEqual({ receipts: 1, unconfirmed: 0 })
      return { requests, job, receipt, selected, usage: stats.usage }
    },
  }
}

it('stops after one attempt when another window disables automatic summaries during backoff', async () => {
  const run = await startSummary()
  expect(await run.disable()).toMatchObject({
    enabled: false,
    pending: null,
    lastSettled: { status: 'disabled' },
  })
  const { requests, job, receipt, selected, usage } = await run.finish()
  expect({ requests, tokens: receipt.totals.total }).toEqual({ requests: [1], tokens: 12 })
  expect(['failed', 'stopped']).toContain(job.usageReceipt.outcome)
  expect(job.usageReceipt.attempts).toEqual([first])
  expect(receipt.attempts).toMatchObject([{ attempt: 1, total: 12 }])
  // Both foreground turns also reported five tokens each.
  expect(usage).toMatchObject({ steps: 3, attempts: 3, totalTokens: 22 })
  expect(selected).toEqual({ version: 0, summary: null })
})

it('retries an authorized automatic summary once and counts each attempt exactly once', async () => {
  const run = await startSummary()
  const { requests, job, receipt, selected, usage } = await run.finish()
  expect(requests).toEqual([1, 2])
  expect(job).toMatchObject({
    status: 'completed',
    usageReceipt: { outcome: 'end', attempts: [first, second] },
  })
  expect(receipt).toMatchObject({
    attempts: [
      { attempt: 1, total: 12 },
      { attempt: 2, total: 23 },
    ],
    totals: { input: 30, output: 5, total: 35 },
  })
  expect(usage).toMatchObject({ steps: 3, attempts: 4, totalTokens: 45 })
  expect(selected).toMatchObject({ version: 1, summary: { key: job.summaryKey, text: summary } })
})
