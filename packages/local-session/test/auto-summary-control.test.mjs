import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { autoSummaryControl } from '../src/auto-summary-control.mjs'
import { featureJournal } from '../src/feature-journal.mjs'
import { createWorkspaceJobs, operatorJobId } from '../src/jobs.mjs'
import { openRuntime } from '../src/runtime-modules.mjs'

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
const sessionId = 'session'
const birth = 'b'.repeat(64)
const route = { profile: 'fixture', model: 'summarizer', fingerprint: 'a'.repeat(64), protocol: 'fixture' }
const switched = { ...route, reasoningEffort: 'high' }
const key = (digit) => 'history-summary/v1/' + digit.repeat(64)
const oldKey = key('1')
const newKey = key('2')

function intent(n = 3, overrides = {}) {
  const end = n * 10
  return {
    sessionBirth: birth,
    selection: route,
    manualSelectionVersion: 0,
    priorSummaryKey: null,
    through: { sourceSessionId: sessionId, inputId: 'cut-' + n, end: end - 5 },
    evidence: {
      turn: { inputId: 'turn-' + n, admitted: end - 3, start: end - 2, end },
      input: { step: end - 2, tokens: 900, ceiling: 1000 },
      output: { step: end - 2, tokens: 75 },
      source: { sha256: n.toString(16).padStart(64, '0'), turnCount: n - 1, messageCount: 2 * (n - 1) },
    },
    ...overrides,
  }
}

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-auto-summary-'))
  let load
  onTestFinished(async () => {
    await load?.close()
    await rm(directory, { recursive: true, force: true })
  })
  load = await openRuntime(runtime)
  const storage = await load('session-commit-log')
  const root = path.join(directory, 'control')
  const open = (options = {}) =>
    autoSummaryControl(options.storage ?? storage, root, sessionId, options.birth ?? birth, options.authorize)
  const selection = featureJournal(storage, path.join(directory, 'manual'), 'selection', {
    kind: 'fixture-selection',
  })
  const selected = () =>
    selection.read((rows, decode) => ({
      version: rows.length,
      key: rows.length ? decode(rows.at(-1)) : null,
    }))
  return { directory, storage, open, selection, selected }
}

async function pending(control, request = intent()) {
  expect(await control.reserve(1, request)).toBe(true)
  return (await control.read()).pending
}

async function receiptJob({ directory, storage }, intent) {
  const jobs = createWorkspaceJobs({ root: path.join(directory, 'jobs'), storage, sessionBirth: () => birth })
  const ready = Promise.withResolvers()
  const finish = Promise.withResolvers()
  onTestFinished(async () => {
    finish.resolve()
    await jobs.close()
  })
  const job = await jobs.start(
    {
      trigger: 'automatic-summary',
      kind: 'summary',
      sessionId,
      birth,
      operationId: intent.operationId,
      requestDigest: intent.evidence.source.sha256,
      revision: intent.evidence.source.sha256,
      binding: intent.selection,
      protocol: intent.selection.protocol,
      sourceKind: 'history',
      through: intent.through,
      autoTurn: intent.evidence.turn,
      summaryKey: newKey,
    },
    async (_signal, stage, events) => {
      await stage('running')
      ready.resolve(events.dispatch)
      await finish.promise
      return { status: 'unconfirmed', result: {} }
    },
  )
  expect(job.id).toBe(intent.jobId)
  const dispatch = await ready.promise
  return {
    dispatch,
    async read() {
      finish.resolve()
      await jobs.join(sessionId, job.id)
      return jobs.lookup(sessionId, birth, intent.operationId)
    },
    usage: () => jobs.usage(sessionId, birth, vi.fn()),
  }
}

describe.skipIf(!runtime)('auto-summary control with the native commit log', () => {
  it('reads without creating files and binds policy revisions to one session birth', async () => {
    const { directory, open } = await fixture()
    const a = open()
    expect(await a.read()).toEqual({
      policyVersion: 0,
      enabled: false,
      selection: null,
      pending: null,
      lastSettled: null,
      recovery: null,
    })
    expect(await readdir(directory)).toEqual([])
    expect(await a.reserve(0, intent())).toBe(false)
    expect(await a.configure(0, route)).toBe(true)
    expect(await open().configure(0, null)).toBe(false)
    expect(await open().configure(1, { ...route, reasoningEffort: null })).toBe(true)
    expect(await open().read()).toMatchObject({ policyVersion: 1, enabled: true, selection: route })
    expect(await open({ birth: 'c'.repeat(64) }).read()).toMatchObject({ policyVersion: 0, enabled: false })
  })

  it('serializes reservations and dispatch claims across reopened controls and accepts fresh pressure', async () => {
    const { open } = await fixture()
    const a = open()
    const b = open()
    await a.configure(0, route)
    const requests = [intent(3), intent(4)]
    expect((await Promise.all([a.reserve(1, requests[0]), b.reserve(1, requests[1])])).sort()).toEqual([
      false,
      true,
    ])
    const saved = (await b.read()).pending
    const req = requests.find((value) => value.evidence.turn.end === saved.evidence.turn.end)
    expect(saved).toMatchObject({ ...req, policyVersion: 1, dispatchClaimed: false })
    expect(saved.jobId).toBe(operatorJobId(sessionId, birth, saved.operationId))
    const dispatch = vi.fn()
    const claims = await Promise.all([
      a.withPolicyIfCurrent(saved.operationId, route, dispatch),
      b.withPolicyIfCurrent(saved.operationId, route, dispatch),
    ])
    expect(claims.sort()).toEqual([false, true])
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ ...saved, dispatchClaimed: true })
    expect(await open().withPolicyIfCurrent(saved.operationId, route, dispatch)).toBe(false)
    expect(await b.settle(saved.operationId, () => ({ status: 'failed' }))).toBe(true)
    expect(await a.reserve(1, req)).toBe(false)
    expect(await a.reserve(1, intent(5))).toBe(true)
    expect((await b.read()).pending.operationId).not.toBe(saved.operationId)
  })

  it.each([
    { selection: null, status: 'disabled' },
    { selection: switched, status: 'superseded' },
  ])('invalidates a claimed old job when the policy records $status', async (change) => {
    const { open } = await fixture()
    const a = open()
    await a.configure(0, route)
    const saved = await pending(a)
    expect(await a.withPolicyIfCurrent(saved.operationId, route, () => {})).toBe(true)
    const b = open()
    expect(await b.configure(1, change.selection)).toBe(true)
    const callback = vi.fn()
    expect(await a.settle(saved.operationId, callback)).toBe(false)
    expect(await a.withPolicyIfCurrent(saved.operationId, route, callback)).toBe(false)
    expect(callback).not.toHaveBeenCalled()
    expect(await b.read()).toMatchObject({
      policyVersion: 2,
      pending: null,
      lastSettled: { status: change.status, intent: { ...saved, dispatchClaimed: true }, receipt: null },
    })
    const active = change.selection ?? route
    const version = change.selection ? 2 : 3
    if (!change.selection) await b.configure(2, active)
    expect(await b.reserve(version, { ...intent(), selection: active })).toBe(false)
    expect(await b.reserve(version, intent(4, { selection: active, through: saved.through }))).toBe(false)
    expect(await b.reserve(version, intent(4, { selection: active }))).toBe(true)
  })

  it('rejects a stale preflight under the control writer even before dispatch authorization', async () => {
    const { open, storage } = await fixture()
    const owner = open()
    await owner.configure(0, route)
    const previous = await pending(owner)
    expect(await owner.supersedeUnclaimed(previous.operationId)).toBe(true)
    const saved = await pending(owner, intent(4))
    expect(await owner.supersedeUnclaimed(previous.operationId)).toBe(false)

    const waiting = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const slow = open({
      storage: {
        ...storage,
        async openCommitLog(options, mode) {
          if (mode === 'write') {
            waiting.resolve()
            await resume.promise
          }
          return storage.openCommitLog(options, mode)
        },
      },
    })
    const rejected = slow.supersedeUnclaimed(saved.operationId)
    await waiting.promise
    try {
      expect(await owner.withPolicyIfCurrent(saved.operationId, route, () => {})).toBe(true)
    } finally {
      resume.resolve()
    }
    expect(await rejected).toBe(false)
    const state = await open().read()
    expect(state.pending).toEqual({ ...saved, dispatchClaimed: true })
    expect(state.lastSettled).toEqual({ intent: previous, status: 'superseded', receipt: null })
    expect(await owner.authorizeModelDispatch(saved.operationId, route, () => true)).toBe(true)
  })

  it('rechecks the policy after the durable claim and before dispatch', async () => {
    const { open } = await fixture()
    const a = open()
    await a.configure(0, route)
    const saved = await pending(a)
    const between = Promise.withResolvers()
    const resume = Promise.withResolvers()
    let checks = 0
    const b = open({
      async authorize() {
        if (++checks === 3) {
          between.resolve()
          await resume.promise
        }
      },
    })
    const dispatch = vi.fn()
    const handoff = b.withPolicyIfCurrent(saved.operationId, route, dispatch)
    await between.promise
    try {
      expect((await a.read()).pending.dispatchClaimed).toBe(true)
      expect(await a.configure(1, null)).toBe(true)
    } finally {
      resume.resolve()
    }
    expect(await handoff).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('skips the native model-dispatch receipt when disabling wins after the authorization claim', async () => {
    const f = await fixture()
    const a = f.open()
    await a.configure(0, route)
    const saved = await pending(a)
    const receipt = vi.fn()
    expect(await a.authorizeModelDispatch(saved.operationId, route, receipt)).toBe(false)
    await a.withPolicyIfCurrent(saved.operationId, route, () => {})
    expect(await a.authorizeModelDispatch(saved.operationId, switched, receipt)).toBe(false)

    const job = await receiptJob(f, (await a.read()).pending)
    receipt.mockImplementation(job.dispatch)
    const between = Promise.withResolvers()
    const resume = Promise.withResolvers()
    let checks = 0
    const contender = f.open({
      async authorize() {
        if (++checks === 3) {
          between.resolve()
          await resume.promise
        }
      },
    })
    const authorizing = contender.authorizeModelDispatch(saved.operationId, route, receipt)
    await between.promise
    try {
      expect((await a.read()).pending.modelDispatchAuthorizationUsed).toBe(true)
      expect(await a.configure(1, null)).toBe(true)
    } finally {
      resume.resolve()
    }
    expect(await authorizing).toBe(false)
    expect(receipt).not.toHaveBeenCalled()
    expect((await job.read()).modelDispatch).toBeUndefined()
    expect(await job.usage()).toEqual({ receipts: 0, unconfirmed: 0 })
  })

  it('makes disabling wait for the native receipt and fences a dispatch whose acknowledgement was lost', async () => {
    const f = await fixture()
    const a = f.open()
    await a.configure(0, route)
    const saved = await pending(a)
    await a.withPolicyIfCurrent(saved.operationId, route, () => {})
    const job = await receiptJob(f, (await a.read()).pending)
    const writing = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const authorizing = a.authorizeModelDispatch(saved.operationId, route, async (own) => {
      writing.resolve()
      await resume.promise
      expect(own.jobId).toBe(saved.jobId)
      await job.dispatch()
    })
    await writing.promise
    const trying = Promise.withResolvers()
    const contender = f.open({
      storage: {
        ...f.storage,
        async openCommitLog(options, mode) {
          const opening = f.storage.openCommitLog(options, mode)
          if (mode === 'write') trying.resolve()
          return opening
        },
      },
    })
    const disable = contender.configure(1, null).then(async (disabled) => {
      expect(await job.usage()).toEqual({ receipts: 0, unconfirmed: 1 })
      return disabled
    })
    try {
      await trying.promise
      expect((await a.read()).enabled).toBe(true)
      expect(await job.usage()).toEqual({ receipts: 0, unconfirmed: 0 })
    } finally {
      resume.resolve()
    }
    expect(await authorizing).toBe(true)
    expect(await disable).toBe(true)
    expect((await job.read()).modelDispatch).toBe(true)

    expect(await a.configure(2, route)).toBe(true)
    expect(await a.reserve(3, intent(4))).toBe(true)
    const next = (await a.read()).pending
    await a.withPolicyIfCurrent(next.operationId, route, () => {})
    const unacknowledged = await receiptJob(f, (await a.read()).pending)
    const write = vi.fn(async () => {
      await unacknowledged.dispatch()
      throw Error('lost dispatch acknowledgement')
    })
    await expect(a.authorizeModelDispatch(next.operationId, route, write)).rejects.toThrow(
      'lost dispatch acknowledgement',
    )
    const reopened = f.open()
    expect((await reopened.read()).pending.modelDispatchAuthorizationUsed).toBe(true)
    expect(await reopened.authorizeModelDispatch(next.operationId, route, write)).toBe(false)
    expect(write).toHaveBeenCalledTimes(1)
    expect((await unacknowledged.read()).modelDispatch).toBe(true)
    expect(await unacknowledged.usage()).toEqual({ receipts: 0, unconfirmed: 2 })
  })

  it('holds the native control writer through async settlement while policy configuration waits', async () => {
    const { open, storage, selection } = await fixture()
    const a = open()
    await a.configure(0, route)
    const saved = await pending(a)
    await a.withPolicyIfCurrent(saved.operationId, route, () => {})
    const entered = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const apply = a.settle(saved.operationId, async (own) => {
      entered.resolve()
      await resume.promise
      expect(await selection.append(own.manualSelectionVersion, newKey)).toBe(true)
      return { status: 'applied', receipt: { jobId: own.jobId, selectionVersion: 1, summaryKey: newKey } }
    })
    await entered.promise
    const trying = Promise.withResolvers()
    const contender = open({
      storage: {
        ...storage,
        async openCommitLog(options, mode) {
          const opening = storage.openCommitLog(options, mode)
          if (mode === 'write') trying.resolve()
          return opening
        },
      },
    })
    const disable = contender.configure(1, null)
    try {
      await trying.promise
      expect(await a.read()).toMatchObject({ enabled: true, pending: { operationId: saved.operationId } })
    } finally {
      resume.resolve()
    }
    expect(await apply).toBe(true)
    expect(await disable).toBe(true)
    expect(await a.read()).toMatchObject({ enabled: false, lastSettled: { status: 'applied' } })
  })

  it('reconciles selection CAS after losing the control acknowledgement and retains one restore point', async () => {
    const { open, storage, selection, selected } = await fixture()
    const a = open()
    await selection.append(0, oldKey)
    await a.configure(0, route)
    const saved = await pending(a, intent(3, { manualSelectionVersion: 1, priorSummaryKey: oldKey }))
    await a.withPolicyIfCurrent(saved.operationId, route, () => {})
    const unacknowledged = open({
      storage: {
        ...storage,
        async openCommitLog(options, mode) {
          const log = await storage.openCommitLog(options, mode)
          return {
            header: () => log.header(),
            records: () => log.records(),
            close: () => log.close(),
            append: () => {
              throw Error('synthetic acknowledgement failure')
            },
          }
        },
      },
    })
    const apply = async (own) => {
      expect(own.jobId).toBe(saved.jobId) // Fixture lookup verified this exact job and its output key.
      const before = await selected()
      const version = own.manualSelectionVersion
      if (before.version === version && before.key === own.priorSummaryKey) {
        expect(await selection.append(version, newKey)).toBe(true)
      } else {
        expect(before).toEqual({ version: version + 1, key: newKey })
      }
      return {
        status: 'applied',
        receipt: { jobId: own.jobId, selectionVersion: version + 1, summaryKey: newKey },
      }
    }
    await expect(unacknowledged.settle(saved.operationId, apply)).rejects.toThrow(
      'synthetic acknowledgement failure',
    )
    expect(await selected()).toEqual({ version: 2, key: newKey })
    const reopened = open()
    expect((await reopened.read()).pending.operationId).toBe(saved.operationId)
    expect(await reopened.settle(saved.operationId, apply)).toBe(true)
    expect(await reopened.settle(saved.operationId, apply)).toBe(false)
    const recovery = {
      operationId: saved.operationId,
      jobId: saved.jobId,
      manualSelectionVersion: 1,
      priorSummaryKey: oldKey,
      selectionVersion: 2,
      summaryKey: newKey,
    }
    expect(await reopened.read()).toMatchObject({
      pending: null,
      lastSettled: { status: 'applied' },
      recovery,
    })
    const next = await pending(reopened, intent(4, { manualSelectionVersion: 2, priorSummaryKey: newKey }))
    await reopened.settle(next.operationId, () => ({ status: 'skipped' }))
    expect((await reopened.read()).recovery).toEqual(recovery)
    expect(await selection.append(recovery.selectionVersion, recovery.priorSummaryKey)).toBe(true)
    expect(await selection.append(recovery.selectionVersion, recovery.priorSummaryKey)).toBe(false)
    expect(await selected()).toEqual({ version: 3, key: oldKey })
  })

  it('fails closed on route mismatch, unknown dispatch, and a newer manual selection', async () => {
    const { open, selection, selected } = await fixture()
    const a = open()
    await a.configure(0, route)
    const dispatch = vi.fn()
    expect(await a.reserve(1, intent(3, { selection: switched }))).toBe(false)
    const mismatch = await pending(a)
    expect(await a.withPolicyIfCurrent(mismatch.operationId, switched, dispatch)).toBe(false)
    expect((await a.read()).lastSettled.status).toBe('superseded')
    expect(dispatch).not.toHaveBeenCalled()

    const unbound = await pending(a, intent(4))
    expect(await a.withPolicyIfCurrent(unbound.operationId, null, dispatch)).toBe(false)
    expect(await a.reserve(1, intent(4))).toBe(false)

    const unknown = await pending(a, intent(5))
    await expect(
      a.withPolicyIfCurrent(unknown.operationId, route, () => {
        throw Error('lost handoff response')
      }),
    ).rejects.toThrow('lost handoff response')
    const reopened = open()
    expect(await reopened.reserve(1, intent(6))).toBe(false)
    expect(await reopened.withPolicyIfCurrent(unknown.operationId, route, dispatch)).toBe(false)
    expect(await reopened.settle(unknown.operationId, () => ({ status: 'unconfirmed' }))).toBe(true)
    expect(await reopened.reserve(1, intent(6, { through: unknown.through }))).toBe(false)
    expect(
      await reopened.reserve(
        1,
        intent(6, {
          evidence: { ...intent(6).evidence, source: unknown.evidence.source },
        }),
      ),
    ).toBe(false)
    const newer = await pending(reopened, intent(6))
    await reopened.withPolicyIfCurrent(newer.operationId, route, dispatch)
    await selection.append(0, oldKey)
    expect(
      await reopened.settle(newer.operationId, async (own) => {
        const before = await selected()
        expect(before.version).not.toBe(own.manualSelectionVersion)
        expect(before.key).not.toBe(own.priorSummaryKey)
        return { status: 'superseded' }
      }),
    ).toBe(true)
    expect(await selected()).toEqual({ version: 1, key: oldKey })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('reopens an unclaimed reservation with its original budget and pressure for the handoff', async () => {
    const { open } = await fixture()
    const a = open()
    await a.configure(0, route)
    const budget = { historyBytes: 4096, outputBytes: 768, maxRequestBytes: 8192, maxOutputTokens: 256 }
    const pressure = { provider: true, localHistory: true }
    const saved = await pending(a, intent(3, { budget, pressure }))
    budget.historyBytes = 12
    pressure.provider = false

    const reopened = open()
    const restored = (await reopened.read()).pending
    expect(restored).toEqual(saved)
    expect(restored).toMatchObject({
      budget: { historyBytes: 4096, outputBytes: 768, maxRequestBytes: 8192, maxOutputTokens: 256 },
      pressure: { provider: true, localHistory: true },
      dispatchClaimed: false,
    })
    const dispatch = vi.fn()
    expect(await reopened.withPolicyIfCurrent(restored.operationId, route, dispatch)).toBe(true)
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ ...restored, dispatchClaimed: true })
  })

  it('accepts budget and pressure independently, including zero byte counts', async () => {
    const { open } = await fixture()
    const a = open()
    await a.configure(0, route)
    const budget = { historyBytes: 0, outputBytes: 0 }
    const budgetOnly = await pending(a, intent(3, { budget }))
    expect(budgetOnly.budget).toEqual(budget)
    expect(budgetOnly).not.toHaveProperty('pressure')
    await a.settle(budgetOnly.operationId, () => ({ status: 'skipped' }))

    for (const [index, pressure] of [
      { provider: true, localHistory: false },
      { provider: false, localHistory: true },
    ].entries()) {
      const pressureOnly = await pending(a, intent(4 + index, { pressure }))
      expect(pressureOnly.pressure).toEqual(pressure)
      expect(pressureOnly).not.toHaveProperty('budget')
      await a.settle(pressureOnly.operationId, () => ({ status: 'skipped' }))
    }
  })

  it('rejects invalid budget or pressure before reserving work', async () => {
    const { open } = await fixture()
    const a = open()
    await a.configure(0, route)
    const budget = { historyBytes: 1024, outputBytes: 128 }
    for (const fields of [
      { budget: null },
      { budget: { historyBytes: 1024 } },
      { budget: { ...budget, historyBytes: -1 } },
      { budget: { ...budget, outputBytes: 0.5 } },
      { budget: { ...budget, maxRequestBytes: 0 } },
      { budget: { ...budget, maxRequestBytes: Number.MAX_SAFE_INTEGER + 1 } },
      { budget: { ...budget, maxOutputTokens: 0 } },
      { budget: { ...budget, maxOutputTokens: '256' } },
      { budget: { ...budget, credential: 'synthetic-secret' } },
      { pressure: null },
      { pressure: { provider: true } },
      { pressure: { provider: false, localHistory: false } },
      { pressure: { provider: 1, localHistory: false } },
      { pressure: { provider: true, localHistory: false, source: 'extra' } },
    ]) {
      await expect(a.reserve(1, intent(3, fields))).rejects.toMatchObject({
        code: 'AUTO_SUMMARY_CONTROL_INVALID',
      })
    }
    expect((await open().read()).pending).toBeNull()
  })

  it('rejects unbound routes, non-public payload fields and mismatched applied receipts', async () => {
    const { open } = await fixture()
    const a = open()
    const invalid = { code: 'AUTO_SUMMARY_CONTROL_INVALID' }
    await expect(a.configure(0, { ...route, fingerprint: null })).rejects.toMatchObject(invalid)
    await expect(a.configure(0, { ...route, credential: 'synthetic-secret' })).rejects.toMatchObject(invalid)
    await a.configure(0, route)
    await expect(a.reserve(1, intent(3, { sessionBirth: 'c'.repeat(64) }))).rejects.toMatchObject(invalid)
    const request = intent()
    request.evidence.turn.text = 'synthetic transcript'
    await expect(a.reserve(1, request)).rejects.toMatchObject(invalid)
    const saved = await pending(a)
    await a.withPolicyIfCurrent(saved.operationId, route, () => {})
    await expect(
      a.settle(saved.operationId, () => ({
        status: 'applied',
        receipt: { jobId: 'c'.repeat(64), selectionVersion: 1, summaryKey: newKey },
      })),
    ).rejects.toMatchObject(invalid)
    await expect(
      a.settle(saved.operationId, () => ({
        status: 'applied',
        receipt: { jobId: saved.jobId, selectionVersion: 2, summaryKey: newKey },
      })),
    ).rejects.toMatchObject(invalid)
    expect((await a.read()).pending.operationId).toBe(saved.operationId)
  })
})
