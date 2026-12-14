import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { completedTextTurns } from '@ih-neo/core'
import { prepareHistorySummary } from '@ih-neo/history-summary'
import {
  localWorkspace,
  relocateNativeSession,
  verifyNativeRelocation,
  withResource,
} from '@ih-neo/local-session'
import { operatorJobId } from '../src/jobs.mjs'
import { digest, hashFields, identity } from '../src/relocation/inventory.mjs'
import { receiptBindingEdits } from '../src/relocation/receipt-bindings.mjs'
import { modelUsageStore } from '../src/usage-store.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY ?? process.env.IH_NEO_RUNTIME
const test = it.skipIf(!runtime)
const sessionId = 'retry-transfer'
const unclassified = {
  version: 1,
  sessionId,
  inputId: 'first',
  start: 2,
  step: 2,
  purpose: 'turn',
  model: 'fixture',
  protocol: 'chat',
  profile: null,
}
const request = { ...unclassified, billingKind: 'subscription' }
const recovery = { ...request, contextRetry: 1 }
const usage = (inputTokens) => ({ inputTokens, inputTokenSemantics: 'includes-cache', outputTokens: 1 })
const retry = (id, attempt, tokens) => ({ ...id, attempt, usage: usage(tokens) })
const terminal = (id, outcome, ...tokens) => ({ ...id, outcome, attempts: tokens.map(usage) })
const retries = 'ih-neo/model-usage-retries'
const fixtureText = 'Retry relocation fixture\n'

async function fixture(populate) {
  const base = await mkdtemp(path.join(tmpdir(), 'neo-retry-transfer-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const args = {
    sessionId,
    runtime,
    sourceWorkspace: path.join(base, 'source'),
    sourceHome: path.join(base, 'source-state'),
    destinationWorkspace: path.join(base, 'destination'),
    destinationHome: path.join(base, 'destination-state'),
    archiveRoot: path.join(base, 'archive'),
  }
  await mkdir(args.sourceWorkspace)
  const git = (...command) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@invalid',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.hooksPath=' + path.join(base, 'no-hooks'),
        ...command,
      ],
      { cwd: args.sourceWorkspace, windowsHide: true },
    )
  git('init', '--quiet', '--template=')
  await writeFile(path.join(args.sourceWorkspace, 'fixture.txt'), fixtureText)
  git('add', 'fixture.txt')
  git('commit', '--quiet', '-m', 'Fixture')
  const work = await identity(args.sourceWorkspace)
  const root = path.join(args.sourceHome, 'usage', work.key, work.directoryId)
  const summaries = path.join(args.sourceHome, 'history-summaries', work.key, work.directoryId)
  const jobs = path.join(
    args.sourceHome,
    'sessions',
    work.key,
    '.jobs',
    work.directoryId,
    digest(sessionId),
    'models',
  )
  await withResource(
    await localWorkspace(args.sourceWorkspace, { home: args.sourceHome, runtime }),
    async (ws) => {
      const storage = await ws.load('session-commit-log')
      await withResource(await ws.location(sessionId, { propose: true }).writer(false), async (log) => {
        for (const fact of [
          { type: 'input/admitted', inputId: 'first', text: 'Fixture.' },
          { type: 'turn/start', inputId: 'first' },
          { type: 'turn/end', inputId: 'first', start: 2, answer: 'Done.' },
        ])
          await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: fact } }] })
        const birth = log.records()[0].digest
        const write = async (root, id, header, patches) => {
          await mkdir(root, { recursive: true })
          const writer = await storage.createCommitLog({ root, sessionId: id }, { header })
          await withResource(writer, async (out) => {
            for (const patch of patches) await out.append({ ops: [{ kind: 'meta', patch }] })
          })
        }
        await populate({
          storage,
          root,
          jobs,
          birth,
          write,
          summaries,
          turns: () => completedTextTurns(readTextJournal(log)),
          authorize: () => expect(log.open).toBe(true),
        })
      })
    },
  )
  return args
}

const cold = async (args, read) =>
  withResource(
    await localWorkspace(args.destinationWorkspace, { home: args.destinationHome, runtime: args.runtime }),
    read,
  )

test('reconciles both prefixes once on cold open and after a late settlement', async () => {
  const pending = { ...request, step: 3 }
  const failed = terminal(request, 'failed', 10, 20)
  const end = terminal(recovery, 'end', 30, 40)
  const args = await fixture(({ storage, root, birth, authorize }) =>
    withResource(modelUsageStore(storage, root, sessionId, birth, authorize), async (ledger) => {
      await ledger.recordRetry(retry(request, 1, 10))
      await ledger.recordRetry(retry(recovery, 1, 30))
      await ledger.recordRetry(retry(request, 2, 20))
      await ledger.record(failed)
      await ledger.record(end)
      await ledger.recordRetry(retry(pending, 1, 50))
    }),
  )
  const proof = await relocateNativeSession(args)
  const copy = proof.copied.find((c) => c.kind === retries)
  expect(proof.target.birth).not.toBe(proof.source.birth)
  for (const [file, birth] of [
    [copy.sourcePath, proof.source.birth],
    [copy.targetPath, proof.target.birth],
  ]) {
    expect(file.split(path.sep).slice(-3, -1)).toEqual(['.retry-attempts', hashFields([sessionId, birth])])
  }
  expect(await readFile(path.join(args.archiveRoot, 'original', copy.sourcePath))).toEqual(
    await readFile(path.join(args.sourceHome, copy.sourcePath)),
  )
  const target = await identity(args.destinationWorkspace)
  const root = path.join(args.destinationHome, 'usage', target.key, target.directoryId)
  const check = async (ws, expected) => {
    const storage = await ws.load('session-commit-log')
    const rows = []
    const ledger = modelUsageStore(storage, root, sessionId, proof.target.birth)
    const totals = await ledger.read((r) => rows.push(r))
    expect(rows).toEqual(expected)
    expect(totals).toMatchObject({ steps: 3, attempts: 5, knownInputTokens: 150, outputTokens: 5 })
  }
  const stopped = terminal(pending, 'stopped', 50)
  await cold(args, async (ws) => {
    await check(ws, [failed, end, terminal(pending, 'retry-pending', 50)])
    const storage = await ws.load('session-commit-log')
    await withResource(await ws.location(sessionId).writer(true), async (log) => {
      const authorize = () => expect(log.open).toBe(true)
      const ledger = modelUsageStore(storage, root, sessionId, proof.target.birth, authorize)
      await withResource(ledger, async (store) => {
        await store.recordRetry(retry(pending, 1, 50))
        await store.record(stopped)
      })
    })
  })
  await cold(args, (ws) => check(ws, [failed, stopped, end]))
  expect(await verifyNativeRelocation(args)).toMatchObject({ verified: true, verifiedNativeGenerations: 4 })
}, 30000)

async function refused(args, code = 'TRANSFER_STATE_MISMATCH') {
  await expect(relocateNativeSession(args)).rejects.toMatchObject({ code })
  await expect(stat(args.destinationWorkspace)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(args.archiveRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  for (const area of ['sessions', 'transfers'])
    await expect(stat(path.join(args.destinationHome, area))).rejects.toMatchObject({ code: 'ENOENT' })
}

for (const [name, observations, receipt] of [
  ['changed ordinary counts', [retry(request, 1, 10)], terminal(request, 'failed', 11)],
  [
    'changed recovery route',
    [retry(recovery, 1, 10)],
    terminal({ ...recovery, model: 'other' }, 'end', 10, 20),
  ],
  ['pending as a final receipt', [], terminal(request, 'retry-pending', 10)],
  ['pending as a recovery receipt', [], terminal(recovery, 'retry-pending', 10)],
  ['an ordinal gap', [retry(request, 2, 10)]],
  ['a repeated ordinal with different counts', [retry(request, 1, 10), retry(request, 1, 11)]],
  ['a billing change', [retry(request, 1, 10), retry(unclassified, 2, 20)]],
  ['unexpected progress fields', [{ ...retry(request, 1, 10), inputComparison: {} }]],
]) {
  test('rejects ' + name + ' before archiving or publishing', async () => {
    const args = await fixture(async ({ write, root, birth }) => {
      const id = hashFields([sessionId, birth])
      const header = { schema: 1, sessionId, birth }
      if (observations.length)
        await write(
          path.join(root, '.retry-attempts'),
          id,
          { ...header, kind: retries },
          observations.map((modelRetryUsage) => ({ modelRetryUsage })),
        )
      if (receipt)
        await write(
          receipt.contextRetry ? path.join(root, '.context-recovery') : root,
          id,
          { ...header, kind: receipt.contextRetry ? 'ih-neo/model-usage-recovery' : 'ih-neo/model-usage' },
          [{ modelUsage: receipt }],
        )
    })
    await refused(args)
  }, 30000)
}

test('refuses another birth at the expected retry locator', async () => {
  const args = await fixture(({ write, root, birth }) =>
    write(
      path.join(root, '.retry-attempts'),
      hashFields([sessionId, birth]),
      { kind: retries, schema: 1, sessionId, birth: digest('other') },
      [{ modelRetryUsage: retry(request, 1, 10) }],
    ),
  )
  await refused(args)
}, 30000)

const jobRequest = (inputId) => ({ ...request, inputId, start: 1, step: 1, purpose: 'review' })

it('plans both job inputId edits and refuses a pending terminal without progress', () => {
  const oldBirth = digest('original')
  const newBirth = digest('destination')
  const expected = operatorJobId(sessionId, oldBirth, 'review')
  const value = operatorJobId(sessionId, newBirth, 'historical')
  const edit = (neoJob) =>
    receiptBindingEdits({
      kind: 'ih-neo/background-job',
      ops: [{ kind: 'meta', patch: { neoJob } }],
      oldBirth,
      newBirth,
      jobIds: new Map([[expected, value]]),
    })
  const id = jobRequest(expected)
  expect(edit({ type: 'model-retry', observation: retry(id, 1, 10) })).toEqual([
    { opIndex: 0, path: ['neoJob', 'observation', 'inputId'], expected, value },
  ])
  expect(edit({ type: 'model-usage', receipt: terminal(id, 'end', 10, 20) })).toEqual([
    { opIndex: 0, path: ['neoJob', 'receipt', 'inputId'], expected, value },
  ])
  expect(() => edit({ type: 'model-usage', receipt: terminal(id, 'retry-pending', 10) })).toThrow(
    expect.objectContaining({ code: 'RELOCATION_RECEIPT_MISMATCH' }),
  )
})

function reviewOrigin(birth, operationId) {
  return {
    trigger: 'operator',
    kind: 'review',
    sessionId,
    birth,
    operationId,
    requestDigest: digest('fixture'),
    revision: digest('revision'),
    sourceKind: 'workspace',
    sources: [],
    brief: 'Fixture',
    binding: { model: request.model, profile: request.profile },
    protocol: request.protocol,
  }
}

async function modelJob(
  { jobs, write, birth, sessionId: parent = sessionId },
  { withRetry = true, stoppedBeforeReceipt = false, change = {} } = {},
) {
  const origin = { ...reviewOrigin(birth, 'review'), sessionId: parent }
  const id = operatorJobId(parent, birth, origin.operationId)
  const input = { ...jobRequest(id), sessionId: parent }
  const header = { kind: 'ih-neo/background-job', version: 2, id, origin }
  const events = [
    { type: 'stage', stage: 'running' },
    { type: 'model-dispatch' },
    ...(withRetry ? [{ type: 'model-retry', observation: retry(input, 1, 10) }] : []),
  ]
  if (stoppedBeforeReceipt) events.push({ type: 'settled', status: 'stopped' })
  else
    events.push(
      { type: 'model-usage', receipt: { ...terminal(input, 'end', 10, 20), ...change } },
      { type: 'settled', status: 'completed' },
    )
  await write(jobs, id, header, events.map((neoJob) => ({ neoJob })))
  return id
}

async function checkJob(withRetry) {
  const args = await fixture((data) => modelJob(data, { withRetry }))
  const proof = await relocateNativeSession(args)
  const oldId = operatorJobId(sessionId, proof.source.birth, 'review')
  const newId = proof.jobIds[oldId]
  const copy = proof.copied.find((c) => c.kind === 'ih-neo/background-job')
  expect(newId).not.toBe(oldId)
  expect(copy.checks.reboundFields).toBe(withRetry ? 2 : 1)
  expect(proof.copied.some((c) => c.kind === retries)).toBe(false)
  const receipt = terminal(jobRequest(newId), 'end', 10, 20)
  await cold(args, async (ws) => {
    const storage = await ws.load('session-commit-log')
    const root = path.dirname(path.dirname(path.join(args.destinationHome, copy.targetPath)))
    await withResource(await storage.openCommitLog({ root, sessionId: newId }, 'read'), (log) => {
      const events = log.records().slice(3, -1).map((r) => r.ops[0].patch.neoJob)
      expect(events).toEqual([
        ...(withRetry ? [{ type: 'model-retry', observation: retry(jobRequest(newId), 1, 10) }] : []),
        { type: 'model-usage', receipt },
      ])
    })
    await withResource(ws.backgroundJobs(), async (jobs) => {
      const job = await jobs.get(sessionId, newId)
      expect(job.usageReceipt).toEqual(receipt)
      expect(job.retryUsage).toBeUndefined()
      const rows = []
      await jobs.usage(sessionId, proof.target.birth, (r) => rows.push(r))
      expect(rows).toEqual([receipt])
    })
  })
  expect(await verifyNativeRelocation(args)).toMatchObject({ verified: true, historicalJobs: 1 })
}

test('rebinds a legacy background receipt without creating a retry ledger', () => checkJob(false), 30000)
test('rebinds background retry and terminal to the same historical job', () => checkJob(true), 30000)

for (const [name, change] of [
  ['a different background prefix', { attempts: [usage(9), usage(20)] }],
  ['a pending background terminal', { outcome: 'retry-pending' }],
]) {
  test('rejects ' + name, async () => {
    await refused(await fixture((data) => modelJob(data, { change })))
  }, 30000)
}

function scopedReviewJob({ jobs, write, birth }, change) {
  const bytes = Buffer.byteLength(fixtureText)
  const origin = {
    ...reviewOrigin(birth, 'scoped-review'),
    sources: [
      { path: 'fixture.txt', offset: 0, bytes, totalBytes: bytes, excerptSha256: digest(fixtureText) },
    ],
    maxModelAttempts: 4,
  }
  const id = operatorJobId(sessionId, birth, origin.operationId)
  const header = { kind: 'ih-neo/background-job', version: 8, id, origin }
  const at = (step) => ({ ...jobRequest(id), step })
  const events = {
    running: { type: 'stage', stage: 'running' },
    dispatch1: { type: 'model-dispatch' },
    first: { type: 'model-usage', receipt: terminal(at(1), 'tools', 10) },
    dispatch2: { type: 'model-dispatch', step: 2 },
    pending: { type: 'model-retry', observation: retry(at(2), 1, 20) },
    second: { type: 'model-usage', receipt: terminal(at(2), 'tools', 20, 30) },
    dispatch3: { type: 'model-dispatch', step: 3 },
    third: { type: 'model-usage', receipt: terminal(at(3), 'end', 40) },
    settled: { type: 'settled', status: 'completed' },
  }
  change?.(events, origin)
  return write(jobs, id, header, Object.values(events).map((neoJob) => ({ neoJob })))
}

test('replays three relocated v8 operator steps and counts the middle retry exactly once', async () => {
  const args = await fixture(scopedReviewJob)
  const proof = await relocateNativeSession(args)
  const oldId = operatorJobId(sessionId, proof.source.birth, 'scoped-review')
  const newId = proof.jobIds[oldId]
  expect(newId).not.toBe(oldId)
  const copy = proof.copied.find((c) => c.kind === 'ih-neo/background-job')
  expect(copy.checks.reboundFields).toBe(4)
  const first = jobRequest(newId)
  const second = { ...first, step: 2 }
  const expected = [
    terminal(first, 'tools', 10),
    terminal(second, 'tools', 20, 30),
    terminal({ ...first, step: 3 }, 'end', 40),
  ]
  await cold(args, async (ws) => {
    const storage = await ws.load('session-commit-log')
    const root = path.dirname(path.dirname(path.join(args.destinationHome, copy.targetPath)))
    const reader = await storage.openCommitLog({ root, sessionId: newId }, 'read')
    const native = await withResource(reader, (log) => {
      expect(log.header()).toMatchObject({
        version: 8,
        id: newId,
        origin: { trigger: 'operator', birth: proof.target.birth, maxModelAttempts: 4 },
      })
      const entries = log.records()
        .slice(1)
        .map(({ digest, ops }) => ({ digest, event: ops[0].patch.neoJob }))
      expect(entries.map((r) => r.event).filter((e) => e.type === 'model-retry')).toEqual([
        { type: 'model-retry', observation: retry(second, 1, 20) },
      ])
      return entries
        .filter((r) => r.event.type === 'model-usage')
        .map(({ digest, event }) => ({ digest, receipt: event.receipt }))
    })
    expect(native.map((row) => row.receipt)).toEqual(expected)
    await withResource(ws.backgroundJobs(), async (jobs) => {
      expect(await jobs.list(sessionId)).toMatchObject([
        { id: newId, status: 'completed', modelSteps: 3, modelAttempts: 4 },
      ])
      const rows = []
      const counts = await jobs.usage(sessionId, proof.target.birth, (receipt, { digest }) =>
        rows.push({ digest, receipt }),
      )
      expect(counts).toEqual({ receipts: 3, unconfirmed: 0 })
      expect(rows).toEqual(native)
      const observe = jobs.observeUsage(sessionId, proof.target.birth)
      expect([...(await observe()).values()]).toEqual(native)
    })
    const location = ws.location(sessionId)
    await withResource(await location.read(), async (log) => {
      expect(await location.usage(log)).toMatchObject({
        steps: 3,
        attempts: 4,
        knownInputTokens: 100,
        outputTokens: 4,
      })
    })
  })
  expect(await verifyNativeRelocation(args)).toMatchObject({
    verified: true,
    historicalJobs: 1,
    verifiedNativeGenerations: 2,
  })
}, 30000)

for (const [name, change] of [
  ['a skipped dispatch step', ({ dispatch2 }) => Object.assign(dispatch2, { step: 3 })],
  ['a receipt for a skipped step', ({ third }) => Object.assign(third.receipt, { step: 4 })],
  ['another dispatch after end', ({ first }) => Object.assign(first.receipt, { outcome: 'end' })],
  [
    'a dispatch before the pending step settles',
    (events) => Object.assign(events, { second: events.dispatch3, dispatch3: events.second }),
  ],
  ['completion after tools', ({ third }) => Object.assign(third.receipt, { outcome: 'tools' })],
  ['a dispatch at the header limit', (_, origin) => Object.assign(origin, { maxModelAttempts: 3 })],
  ['a final attempt beyond the header limit', ({ third }) => third.receipt.attempts.push(usage(50))],
  [
    'a changed retry prefix in step two',
    ({ pending }) => Object.assign(pending.observation, { usage: usage(21) }),
  ],
]) {
  test('blocks v8 operator relocation for ' + name, async () => {
    const args = await fixture((data) => scopedReviewJob(data, change))
    await refused(args)
  }, 30000)
}

function comparison(inputId, step, previousMessages) {
  return {
    version: 1,
    messages: previousMessages + 2,
    tools: 2,
    checkpoint: { state: 'continued', elapsedMs: 25 },
    previous: { inputId, start: 1, step },
    previousMessages,
    commonMessages: 1,
    instructionsChanged: false,
    toolsChanged: false,
    route: 'same',
  }
}

// A1 and B1 share a step number. B2 is a predecessor only once its retry is settled.
function comparedReview(data, priorId, change) {
  return scopedReviewJob(data, (events) => {
    const { first, second, third } = events
    first.receipt.inputComparison = comparison(priorId, 1, 1)
    second.receipt.inputComparison = comparison(first.receipt.inputId, 1, 3)
    third.receipt.inputComparison = comparison(second.receipt.inputId, 2, 5)
    change?.(events)
  })
}

for (const [status, outcome, result] of [
  ['completed', 'end', { status: 'completed', text: 'Reviewed.' }],
  ['failed', 'failed', { status: 'failed', code: 'REVIEW_MODEL_FAILED' }],
  ['stopped', 'stopped', { status: 'cancelled' }],
]) {
  test('rebinds A1 → B1 → B2 → B3 for a ' + status + ' review without new requests', async () => {
    let storage
    const args = await fixture(async (data) => {
      storage = data.storage
      const priorId = await modelJob(data)
      await comparedReview(data, priorId, (events) => {
        events.third.receipt.outcome = outcome
        events.settled = { type: 'settled', status, result, ...(result.code && { code: result.code }) }
      })
    })
    const loaded = new Set()
    args.runtime = {
      load(name) {
        loaded.add(name)
        if (name === 'session-commit-log') return storage
        throw new Error('Unexpected runtime entry during offline relocation: ' + name)
      },
    }
    const proof = await relocateNativeSession(args)
    const oldA = operatorJobId(sessionId, proof.source.birth, 'review')
    const oldB = operatorJobId(sessionId, proof.source.birth, 'scoped-review')
    const a = proof.jobIds[oldA]
    const b = proof.jobIds[oldB]
    expect(new Set([oldA, oldB, a, b]).size).toBe(4)
    const copy = proof.copied.find((c) => path.basename(path.dirname(c.sourcePath)) === oldB)
    expect(path.basename(path.dirname(copy.targetPath))).toBe(b)
    expect(copy.checks.reboundFields).toBe(7)
    expect(await readFile(path.join(args.archiveRoot, 'original', copy.sourcePath))).toEqual(
      await readFile(path.join(args.sourceHome, copy.sourcePath)),
    )
    const first = jobRequest(b)
    const expected = [
      { ...terminal(first, 'tools', 10), inputComparison: comparison(a, 1, 1) },
      { ...terminal({ ...first, step: 2 }, 'tools', 20, 30), inputComparison: comparison(b, 1, 3) },
      { ...terminal({ ...first, step: 3 }, outcome, 40), inputComparison: comparison(b, 2, 5) },
    ]
    await cold(args, async (ws) => {
      const root = path.dirname(path.dirname(path.join(args.destinationHome, copy.targetPath)))
      await withResource(await storage.openCommitLog({ root, sessionId: b }, 'read'), (log) => {
        const events = log.records().slice(1).map((r) => r.ops[0].patch.neoJob)
        expect(events.filter((e) => e.type === 'model-dispatch')).toEqual([
          { type: 'model-dispatch' },
          { type: 'model-dispatch', step: 2 },
          { type: 'model-dispatch', step: 3 },
        ])
        expect(events.filter((e) => e.type === 'model-usage').map((e) => e.receipt)).toEqual(expected)
        expect(events.at(-1)).toMatchObject({ type: 'settled', status, result })
      })
      await withResource(ws.backgroundJobs(), async (jobs) => {
        const job = await jobs.get(sessionId, b)
        expect(job).toMatchObject({ id: b, birth: proof.target.birth, status, result, owned: false })
        expect(job.code).toBe(result.code)
        expect(job.usageReceipt).toEqual(expected[2])
        expect(job.retryUsage).toBeUndefined()
        expect(await jobs.list(sessionId)).toHaveLength(2)
        const rows = []
        const counts = await jobs.usage(sessionId, proof.target.birth, (receipt) => rows.push(receipt))
        expect(counts).toEqual({ receipts: 4, unconfirmed: 0 })
        expect(rows).toHaveLength(4)
        expect(rows.filter((r) => r.inputId === a)).toEqual([terminal(jobRequest(a), 'end', 10, 20)])
        expect(rows.filter((r) => r.inputId === b)).toEqual(expected)
      })
      const location = ws.location(sessionId)
      await withResource(await location.read(), async (log) => {
        expect(await location.usage(log)).toMatchObject({
          steps: 4,
          attempts: 6,
          knownInputTokens: 130,
          outputTokens: 6,
        })
      })
    })
    expect(await verifyNativeRelocation(args)).toMatchObject({
      verified: true,
      currentRecords: proof.records,
      historicalJobs: 2,
      verifiedNativeGenerations: 3,
    })
    expect(loaded).toEqual(new Set(['session-commit-log']))
  }, 30000)
}

for (const [name, key, change] of [
  ['an unlisted job', 'first', { inputId: digest('missing-job') }],
  ['a missing step in a listed job', 'first', { step: 2 }],
  ['the same step', 'second', { step: 2 }],
  ['a later step of the same job', 'second', { step: 3 }],
  ['step zero', 'second', { step: 0 }],
  ['a different start', 'third', { start: 2 }],
  ['a context retry outside a turn', 'first', { contextRetry: 1 }],
]) {
  test('refuses a review comparison pointing to ' + name + ' before publication', async () => {
    const args = await fixture(async (data) => {
      const priorId = await modelJob(data)
      await comparedReview(data, priorId, (events) => {
        Object.assign(events[key].receipt.inputComparison.previous, change)
      })
    })
    await refused(args)
  }, 30000)
}

for (const [name, parent] of [
  ['another birth of the same session', { birth: digest('other-birth') }],
  ['another session', { sessionId: 'other-session' }],
]) {
  test('refuses a comparison to a recorded review from ' + name, async () => {
    const args = await fixture(async (data) => {
      const priorId = await modelJob({ ...data, ...parent })
      await comparedReview(data, priorId)
    })
    await refused(args, 'TRANSFER_ACTIVE_JOB')
  }, 30000)
}

test('refuses a cycle through otherwise complete steps of two reviews', async () => {
  const args = await fixture(async (data) => {
    const b = operatorJobId(sessionId, data.birth, 'scoped-review')
    const a = await modelJob(data, { change: { inputComparison: comparison(b, 3, 7) } })
    await comparedReview(data, a)
  })
  await refused(args)
}, 30000)

for (const [name, withRetry] of [
  ['an unmeasured dispatch', false],
  ['a retry-pending observation', true],
]) {
  test('refuses ' + name + ' as the predecessor even when its job has stopped', async () => {
    const args = await fixture(async (data) => {
      const priorId = await modelJob(data, { withRetry, stoppedBeforeReceipt: true })
      await comparedReview(data, priorId)
    })
    await refused(args)
  }, 30000)
}

test('refuses a review comparison to a published summary in the same session and birth', async () => {
  const args = await fixture(async (data) => {
    const { birth, write, jobs, summaries, turns } = data
    const operationId = 'summary'
    const id = operatorJobId(sessionId, birth, operationId)
    const prepared = prepareHistorySummary({
      sessionId,
      sessionBirth: birth,
      completed: turns(),
      through: { sourceSessionId: sessionId, inputId: 'first', end: 3 },
      recipeId: 'fixture',
    })
    const { summary } = await prepared.generate({
      summarize: () => ({ complete: true, text: 'Fixture summary.' }),
    })
    const { key, source } = summary
    await write(
      path.join(summaries, birth),
      key.split('/').at(-1),
      { kind: 'ih-neo/history-summary', schema: 1, sessionId, birth, key, firstJob: id },
      [{ phase: 'published', owner: id, record: summary }],
    )
    const origin = {
      trigger: 'operator',
      kind: 'summary',
      sessionId,
      birth,
      operationId,
      requestDigest: digest('summary-request'),
      revision: source.sha256,
      sourceKind: 'history',
      through: source.through,
      summaryKey: key,
      binding: { model: request.model, profile: request.profile },
      protocol: request.protocol,
    }
    const receipt = terminal({ ...jobRequest(id), purpose: 'summary' }, 'end', 15)
    await write(jobs, id, { kind: 'ih-neo/background-job', version: 2, id, origin }, [
      { neoJob: { type: 'stage', stage: 'running' } },
      { neoJob: { type: 'model-dispatch' } },
      { neoJob: { type: 'model-usage', receipt } },
      { neoJob: { type: 'settled', status: 'completed', result: { status: 'published', summary } } },
    ])
    await comparedReview(data, id)
  })
  await refused(args)
}, 30000)

for (const status of ['failed', 'stopped']) {
  it('refuses to rebind a ' + status + ' summary as a terminal review', () => {
    const neoJob = { type: 'settled', status }
    expect(() =>
      receiptBindingEdits({
        kind: 'ih-neo/background-job',
        jobKind: 'summary',
        ops: [{ kind: 'meta', patch: { neoJob } }],
        oldBirth: digest('original'),
        newBirth: digest('destination'),
      }),
    ).toThrow(expect.objectContaining({ code: 'RELOCATION_RECEIPT_MISMATCH' }))
  })
}
