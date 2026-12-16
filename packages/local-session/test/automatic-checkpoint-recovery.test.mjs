import { existsSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { selectModel, withResource } from '@ih-neo/local-session'
import {
  nextBudget,
  recoveryFixture,
  sessionId,
  summaryText,
} from './automatic-checkpoint-recovery.fixture.mjs'

const installed = path.join(
  process.env.ProgramFiles || 'C:/Program Files',
  'I-harness Desktop',
  'resources',
  'gateway',
)
const runtime =
  process.env.IH_AUDIT_GATEWAY ??
  process.env.IH_NEO_RUNTIME ??
  (process.platform === 'win32' && existsSync(installed) ? installed : undefined)
const timeout = 30000
const tightRequestBytes = 9000
const knownWindow = 256 * 1024
const status = (ws) => ws.autoSummary.status(sessionId)
const selection = async (ws) => (await ws.modelWork.context(sessionId)).selected
const noSelection = { version: 0, summary: null }

describe.skipIf(!runtime)('automatic checkpoint recovery with the native commit log', () => {
  let fixture
  const cleanups = []

  beforeAll(async () => {
    fixture = await recoveryFixture(runtime, (close) => cleanups.unshift(close))
  }, timeout)
  afterAll(async () => {
    try {
      const failures = []
      for (const close of cleanups) {
        try {
          await close()
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length) throw new AggregateError(failures, 'Synthetic fixture cleanup failed')
    } finally {
      vi.unstubAllEnvs()
    }
  }, timeout)
  beforeEach(async () => fixture.restoreSnapshot(), timeout)

  async function withHost(task, fault, hits) {
    await withResource(await fixture.open(fault, hits), async (ws) =>
      withResource(ws.backgroundJobs(), (jobs) => task(ws, jobs)),
    )
  }

  async function assertPassive(ws, jobs, validate) {
    const before = fixture.counts()
    await validate(await status(ws), await selection(ws))
    for (let i = 0; i < 2; i++) {
      await ws.autoSummary.reconcile(sessionId, jobs)
      await ws.autoSummary.drain(sessionId)
      await validate(await status(ws), await selection(ws))
    }
    expect(fixture.counts()).toEqual(before)
  }

  function originalJob(jobs) {
    const { jobId, sessionBirth } = fixture.intent
    return jobs.get(sessionId, jobId, true, sessionBirth)
  }

  async function assertCompletedJob(jobs) {
    const { intent } = fixture
    const job = await originalJob(jobs)
    expect(job).toMatchObject({
      id: intent.jobId,
      operationId: intent.operationId,
      birth: intent.sessionBirth,
      sessionId,
      trigger: 'automatic-summary',
      kind: 'summary',
      revision: intent.evidence.source.sha256,
      through: intent.through,
      autoTurn: intent.evidence.turn,
      maxSummaryBytes: intent.budget.outputBytes,
      maxRequestBytes: intent.budget.maxRequestBytes,
      binding: { model: intent.selection.model, fingerprint: intent.selection.fingerprint },
      protocol: intent.selection.protocol,
      status: 'completed',
      owned: false,
      modelDispatch: true,
      receipt: { sequence: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
      usageReceipt: { inputId: intent.jobId, purpose: 'summary', outcome: 'end' },
      result: {
        status: 'published',
        summary: {
          text: summaryText,
          source: { ...intent.evidence.source, through: intent.through, sessionBirth: intent.sessionBirth },
        },
      },
    })
    expect(job.summaryKey).toBe(job.result.summary.key)
    expect((await jobs.list(sessionId, intent.sessionBirth)).map(({ id }) => id)).toEqual([intent.jobId])
    return job
  }

  it.each([
    { phase: 'before selection commit', selected: false },
    { phase: 'after selection commit and before control settlement', selected: true },
  ])(
    'settles the original completed job on a cold reopen $phase',
    async ({ phase, selected }) => {
      const hits = []
      const fault = (header, patch) => {
        if (!selected && header.kind === 'ih-neo/summary-selection' && patch?.value?.key)
          return { before: phase }
        if (
          selected &&
          header.kind === 'ih-neo/auto-summary-control' &&
          patch?.value?.lastSettled?.status === 'applied'
        )
          return { before: phase }
      }
      const { intent } = fixture
      let original
      await withHost(
        async (ws, jobs) => {
          await fixture.foreground(ws, 'resume', nextBudget)
          original = await assertCompletedJob(jobs)
          expect(await status(ws)).toMatchObject({
            pending: { ...intent, dispatchClaimed: true, modelDispatchAuthorizationUsed: true },
            lastSettled: null,
            recovery: null,
          })
          expect(await selection(ws)).toEqual(
            selected ? { version: 1, summary: original.result.summary } : noSelection,
          )
        },
        fault,
        hits,
      )
      expect(hits).toContain(phase)
      expect(fixture.counts()).toEqual({ foreground: 1, summary: 1 })

      const receipt = { jobId: intent.jobId, selectionVersion: 1, summaryKey: original.summaryKey }
      await withHost(async (ws, jobs) => {
        expect(await status(ws)).toMatchObject({
          pending: { operationId: intent.operationId },
          lastSettled: null,
        })
        expect(await selection(ws)).toEqual(
          selected ? { version: 1, summary: original.result.summary } : noSelection,
        )
        expect(await originalJob(jobs)).toEqual(original)
        expect(fixture.counts()).toEqual({ foreground: 1, summary: 1 })
        await ws.autoSummary.reconcile(sessionId, jobs)
        await assertPassive(ws, jobs, async (control, chosen) => {
          expect(control).toMatchObject({
            pending: null,
            canRestore: true,
            lastSettled: { intent: { operationId: intent.operationId }, status: 'applied', receipt },
            recovery: { operationId: intent.operationId, ...receipt },
          })
          expect(chosen).toEqual({ version: 1, summary: original.result.summary })
          expect(await originalJob(jobs)).toEqual(original)
        })
      })
      expect(fixture.counts()).toEqual({ foreground: 1, summary: 1 })
    },
    timeout,
  )

  it(
    'preserves a claim with no confirmed job or dispatch across reads, reconciliation and a later turn',
    async () => {
      const { intent } = fixture
      const hits = []
      await withHost(
        async (ws, jobs) => {
          await fixture.foreground(ws, 'handoff-interrupted', nextBudget)
          expect(await status(ws)).toMatchObject({
            pending: { ...intent, dispatchClaimed: true },
            lastSettled: null,
            recovery: null,
          })
          expect(await originalJob(jobs)).toBeUndefined()
        },
        (header) => {
          if (header.kind === 'ih-neo/background-job' && header.origin.trigger === 'automatic-summary')
            return { before: 'job creation' }
        },
        hits,
      )
      expect(hits).toEqual(['job creation'])
      expect(fixture.counts()).toEqual({ foreground: 1, summary: 0 })

      await withHost(async (ws, jobs) => {
        const validate = async (control, chosen) => {
          expect(control).toMatchObject({
            pending: { ...intent, dispatchClaimed: true },
            lastSettled: null,
            recovery: null,
          })
          expect(control.pending.modelDispatchAuthorizationUsed).toBeUndefined()
          expect(chosen).toEqual(noSelection)
          expect(await originalJob(jobs)).toBeUndefined()
          expect(await jobs.list(sessionId, intent.sessionBirth)).toEqual([])
        }
        await assertPassive(ws, jobs, validate)
        await fixture.foreground(ws, 'later-turn', nextBudget)
        await assertPassive(ws, jobs, validate)
      })
      expect(fixture.counts()).toEqual({ foreground: 2, summary: 0 })
    },
    timeout,
  )

  it(
    'leaves an orphaned running job unconfirmed when the dispatch receipt was never written',
    async () => {
      const { intent } = fixture
      const hits = []
      const fault = (header, patch) => {
        if (header.kind !== 'ih-neo/background-job' || header.id !== intent.jobId) return
        if (patch?.neoJob?.type === 'model-dispatch') return { before: 'dispatch receipt' }
      }

      await withResource(await fixture.open(fault, hits), async (ws) => {
        // A separately owned job registry lets the test check the expected interrupted close.
        const jobs = ws.backgroundJobs()
        try {
          await fixture.foreground(ws, 'dispatch-interrupted', { ...nextBudget, backgroundJobs: jobs })
        } finally {
          await expect(jobs.close()).rejects.toMatchObject({
            message: 'Background job shutdown incomplete',
            errors: [expect.objectContaining({ code: 'JOB_RECEIPT_UNCONFIRMED' })],
          })
        }
      })
      expect(hits).toEqual(['dispatch receipt'])
      expect(fixture.counts()).toEqual({ foreground: 1, summary: 0 })

      await withHost(async (ws, jobs) => {
        const job = await originalJob(jobs)
        expect(job).toMatchObject({
          id: intent.jobId,
          operationId: intent.operationId,
          trigger: 'automatic-summary',
          revision: intent.evidence.source.sha256,
          through: intent.through,
          owned: false,
          status: 'unconfirmed',
          lastObservedStatus: 'running',
          receipt: { sequence: 2, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
        })
        expect(job.modelDispatch).toBeUndefined()
        expect(job.usageReceipt).toBeUndefined()
        const validate = async (control, chosen) => {
          expect(control).toMatchObject({
            pending: { ...intent, dispatchClaimed: true, modelDispatchAuthorizationUsed: true },
            lastSettled: null,
            recovery: null,
          })
          expect(chosen).toEqual(noSelection)
          expect(await originalJob(jobs)).toEqual(job)
          expect((await jobs.list(sessionId, intent.sessionBirth)).map(({ id }) => id)).toEqual([
            intent.jobId,
          ])
        }
        await assertPassive(ws, jobs, validate)
        await fixture.foreground(ws, 'later-turn', nextBudget)
        await assertPassive(ws, jobs, validate)
      })
      expect(fixture.counts()).toEqual({ foreground: 2, summary: 0 })
    },
    timeout,
  )

  it.each([
    {
      cap: 'both host caps are wider',
      hostOutputTokens: nextBudget.maxOutputTokens,
      summaryOutputTokens: 137,
    },
    { cap: 'only the host output cap is tighter', hostOutputTokens: 53, summaryOutputTokens: 53 },
  ])(
    'resumes the original unclaimed job after a foreground turn when $cap',
    async ({ hostOutputTokens, summaryOutputTokens }) => {
      const { intent } = fixture
      const budget = { ...nextBudget, maxOutputTokens: hostOutputTokens }
      let packetBytes
      await withHost(async (ws, jobs) => {
        await assertPassive(ws, jobs, async (control, chosen) => {
          expect(control).toMatchObject({ pending: intent, lastSettled: null })
          expect(chosen).toEqual(noSelection)
          expect(await originalJob(jobs)).toBeUndefined()
        })
        packetBytes = await fixture.reservedPacketBytes(ws, summaryOutputTokens)
        expect(fixture.counts()).toEqual({ foreground: 0, summary: 0 })
        await fixture.foreground(ws, 'resume', budget)
        const job = await assertCompletedJob(jobs)
        expect(await status(ws)).toMatchObject({
          pending: null,
          lastSettled: {
            status: 'applied',
            receipt: { jobId: intent.jobId, selectionVersion: 1, summaryKey: job.summaryKey },
          },
        })
        expect(await selection(ws)).toEqual({ version: 1, summary: job.result.summary })
      })
      expect(fixture.counts()).toEqual({ foreground: 1, summary: 1 })
      const [foreground, summary] = fixture.requests
      expect(foreground).toMatchObject({ kind: 'foreground', body: { max_tokens: hostOutputTokens } })
      expect(summary).toMatchObject({ kind: 'summary', body: { max_tokens: summaryOutputTokens } })
      expect(summary.bytes).toBe(packetBytes)
      expect(summary.bytes).toBeLessThanOrEqual(intent.budget.maxRequestBytes)
      expect(JSON.stringify(summary.body.messages)).toContain(
        'within ' + intent.budget.outputBytes + ' UTF-8 bytes',
      )
    },
    timeout,
  )

  it.each([
    { limit: 'HTTP body', budget: { ...nextBudget, maxRequestBytes: tightRequestBytes } },
    { limit: 'history', budget: { ...nextBudget, historyBytes: 1024 } },
  ])(
    'supersedes an unclaimed reservation that exceeds the current $limit budget',
    async ({ limit, budget }) => {
      const { intent } = fixture
      await withHost(async (ws, jobs) => {
        await assertPassive(ws, jobs, async (control, chosen) => {
          expect(control).toMatchObject({ pending: intent, lastSettled: null })
          expect(chosen).toEqual(noSelection)
          expect(await originalJob(jobs)).toBeUndefined()
        })
        const packetBytes = await fixture.reservedPacketBytes(ws, intent.budget.maxOutputTokens)
        if (limit === 'history') {
          expect(intent.budget).toMatchObject({ historyBytes: 4096, outputBytes: 1024 })
          expect(intent.budget.outputBytes).toBeGreaterThan(Math.floor(budget.historyBytes / 4))
          expect(packetBytes).toBeLessThanOrEqual(budget.maxRequestBytes)
        } else expect(packetBytes).toBeGreaterThan(budget.maxRequestBytes)
        expect(packetBytes).toBeLessThanOrEqual(intent.budget.maxRequestBytes)
        expect(fixture.counts()).toEqual({ foreground: 0, summary: 0 })

        await fixture.foreground(ws, 'after-budget-change', budget)
        expect.soft(fixture.counts()).toEqual({ foreground: 1, summary: 0 })
        expect(fixture.requests[0].bytes).toBeLessThanOrEqual(budget.maxRequestBytes)
        await assertPassive(ws, jobs, async (control, chosen) => {
          expect(control).toMatchObject({
            pending: null,
            lastSettled: { intent, status: 'superseded', receipt: null },
            recovery: null,
          })
          expect(chosen).toEqual(noSelection)
          expect(await jobs.list(sessionId, intent.sessionBirth)).toEqual([])
        })
      })
    },
    timeout,
  )

  it.each([
    { capacity: 'missing', summaries: 0 },
    { capacity: 'missing with a new HTTP limit', maxRequestBytes: 512 * 1024, summaries: 0 },
    { capacity: 'still known', window: knownWindow, summaries: 1 },
  ])(
    'rechecks an oversized single exchange on reopen when capacity is $capacity',
    async ({ window, maxRequestBytes, summaries }) => {
      const large = await fixture.oversizedExchange()
      const { id } = large
      await withResource(await large.open(), async (ws) => {
        await large.seed(ws)
        await large.foreground(ws, 'unknown-capacity')
        expect(await ws.autoSummary.status(id)).toMatchObject({
          pending: null,
          lastSettled: null,
          observation: { reason: 'summary-size-unavailable' },
        })
      })
      const hits = []
      const intent = await withResource(await large.open(knownWindow, { hits }), async (ws) => {
        await large.foreground(ws, 'reserve')
        return (await ws.autoSummary.status(id)).pending
      })
      expect(hits).toEqual(['reserved before handoff'])
      expect(intent).toMatchObject({
        dispatchClaimed: false,
        through: { inputId: 'history-9' },
        evidence: { input: { ceiling: knownWindow }, source: { turnCount: 10 } },
        budget: { historyBytes: 4096, outputBytes: 1024 },
      })
      expect(intent.budget.maxRequestBytes).toBeUndefined()
      await withResource(await large.open(window), async (ws) => {
        await withResource(ws.backgroundJobs(), async (jobs) => {
          await ws.autoSummary.reconcile(id, jobs)
          expect((await ws.autoSummary.status(id)).pending).toEqual(intent)
          expect(fixture.counts()).toEqual({ foreground: 2, summary: 0 })
          await large.foreground(ws, 'resume', maxRequestBytes)
          await ws.autoSummary.reconcile(id, jobs)
          expect(fixture.counts()).toEqual({ foreground: 3, summary: summaries })
          const state = await ws.autoSummary.status(id)
          const selected = (await ws.modelWork.context(id)).selected
          const records = await jobs.list(id, intent.sessionBirth)
          expect(state.pending).toBeNull()
          if (!summaries) {
            expect(state.observation).toEqual({ reason: 'current-budget' })
            expect(state.lastSettled).toEqual({ intent, status: 'superseded', receipt: null })
            expect(selected).toEqual(noSelection)
            expect(records).toEqual([])
          } else {
            expect(state.lastSettled).toMatchObject({ status: 'applied', receipt: { jobId: intent.jobId } })
            expect(selected).toMatchObject({
              version: 1,
              summary: { key: state.lastSettled.receipt.summaryKey },
            })
            expect(records.map(({ id }) => id)).toEqual([intent.jobId])
          }
        })
      })
    },
    timeout,
  )

  it.each([false, true])(
    'keeps a concurrent claim when a slow capacity check fails (manual switch: %s)',
    async (manual) => {
      const large = await fixture.oversizedExchange()
      const { id } = large
      const hits = []
      const intent = await withResource(await large.open(knownWindow, { hits }), async (ws) => {
        await large.seed(ws)
        await large.foreground(ws, 'reserve')
        return (await ws.autoSummary.status(id)).pending
      })
      expect(hits).toEqual(['reserved before handoff'])
      expect(intent.dispatchClaimed).toBe(false)

      const checking = Promise.withResolvers()
      const resume = Promise.withResolvers()
      const onSummaryPrepare = () => {
        checking.resolve(true)
        return resume.promise
      }
      await withResource(await large.open(undefined, { onSummaryPrepare }), async (a) => {
        await withResource(await large.open(knownWindow), async (b) => {
          const slow = large.foreground(a, 'unknown-window')
          let owner, response
          try {
            expect(await Promise.race([checking.promise, slow])).toBe(true)
            expect((await a.autoSummary.status(id)).pending).toEqual(intent)
            const sent = large.holdSummaryReply()
            owner = large.foreground(b, 'known-window')
            response = await Promise.race([sent, owner])
            expect(response).toBeDefined()
            const claimed = (await b.autoSummary.status(id)).pending
            expect(claimed).toEqual({
              ...intent,
              dispatchClaimed: true,
              modelDispatchAuthorizationUsed: true,
            })
            if (manual) await a.modelWork.select(id, intent.manualSelectionVersion, null)
            resume.resolve()
            await slow
            const observed = await a.autoSummary.status(id)
            expect(observed.pending).toEqual(claimed)
            expect(observed.lastSettled).toBeNull()
            expect(observed.observation).toBeUndefined()
            expect(response.expired()).toBe(false)
          } finally {
            resume.resolve()
            response?.release()
            await Promise.all([slow, owner])
          }

          const { pending, lastSettled, jobEvidence } = await a.autoSummary.status(id)
          expect(pending).toBeNull()
          expect(jobEvidence).toMatchObject({
            id: intent.jobId,
            status: 'completed',
            dispatchRecorded: true,
            usageRecorded: true,
          })
          expect(lastSettled).toMatchObject({
            status: manual ? 'superseded' : 'applied',
            receipt: { jobId: intent.jobId, summaryKey: jobEvidence.summaryKey },
          })
          const chosen = (await a.modelWork.context(id)).selected
          expect(chosen).toMatchObject({
            version: 1,
            summary: manual ? null : { key: jobEvidence.summaryKey },
          })
          expect(fixture.counts()).toEqual({ foreground: 3, summary: 1 })
        })
      })
    },
    timeout,
  )

  it.each(['model fingerprint', 'source', 'manual selection'])(
    'supersedes the unclaimed reservation without dispatch when the %s changes',
    async (changed) => {
      const { intent } = fixture
      let expectedSelection = noSelection
      await withHost(async (ws) => {
        expect((await status(ws)).pending).toEqual(intent)
        if (changed === 'model fingerprint') {
          fixture.changeRoute()
          const client = await selectModel(ws.load, { model: intent.selection.model })
          expect(client.binding.model).toBe(intent.selection.model)
          expect(client.protocol).toBe(intent.selection.protocol)
          expect(client.binding.fingerprint).not.toBe(intent.selection.fingerprint)
        } else if (changed === 'source') {
          await fixture.changeSource(ws)
          const proof = await fixture.sourceProof(ws, intent)
          expect(proof.birth).toBe(intent.sessionBirth)
          expect(proof.source.sha256).not.toBe(intent.evidence.source.sha256)
        } else {
          await ws.modelWork.select(sessionId, intent.manualSelectionVersion, null)
          expectedSelection = { version: 1, summary: null }
          expect(await selection(ws)).toEqual(expectedSelection)
        }
      })
      await withHost(async (ws, jobs) => {
        await assertPassive(ws, jobs, async (control, chosen) => {
          expect(control).toMatchObject({ pending: intent, lastSettled: null })
          expect(chosen).toEqual(expectedSelection)
          expect(await originalJob(jobs)).toBeUndefined()
        })
        expect(fixture.counts()).toEqual({ foreground: 0, summary: 0 })
        await fixture.foreground(ws, 'after-change', nextBudget)
        await assertPassive(ws, jobs, async (control, chosen) => {
          expect(control).toMatchObject({
            pending: null,
            lastSettled: { intent, status: 'superseded', receipt: null },
            recovery: null,
          })
          expect(chosen).toEqual(expectedSelection)
          expect(await jobs.list(sessionId, intent.sessionBirth)).toEqual([])
        })
      })
      expect(fixture.counts()).toEqual({ foreground: 1, summary: 0 })
    },
    timeout,
  )
})
