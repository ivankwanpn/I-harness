import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { meteredModel, usageId } from '@ih-neo/model-usage'
import { summarizeUsagePricing } from '@ih-neo/usage-pricing'
import { presentModel, turnPresentations } from '../src/model-presentation.mjs'
import { withResource } from '../src/resource.mjs'
import { openRuntime } from '../src/runtime-modules.mjs'
import { createUsageRequestReader } from '../src/usage-requests.mjs'
import { modelUsageStore } from '../src/usage-store.mjs'

const installed = path.join(
  process.env.ProgramFiles || 'C:/Program Files',
  'I-harness Desktop/resources/gateway',
)
const runtime =
  process.env.IH_AUDIT_GATEWAY ??
  process.env.IH_NEO_RUNTIME ??
  (process.platform === 'win32' && existsSync(installed) ? installed : undefined)
const test = it.skipIf(!runtime)
const signal = new AbortController().signal
const sessionId = 'context-retry'
const coord = { inputId: 'request', start: 2, step: 2, purpose: 'turn' }
const retry = { ...coord, contextRetry: 1 }
const route = { profile: 'desk', protocol: 'openai-responses', model: 'deepseek-flash' }
const catalog = [
  {
    ...route,
    billing: 'api',
    rates: { currency: 'HKD', input: 5, output: 7, cacheRead: 1, cacheWrite: 'input' },
  },
]
const observed = (inputTokens, cacheReadTokens, outputTokens) => ({
  inputTokens,
  cacheReadTokens,
  outputTokens,
  cacheCreationTokens: 0,
  inputTokenSemantics: 'includes-cache',
})
const first = {
  version: 1,
  sessionId,
  ...coord,
  ...route,
  outcome: 'failed',
  attempts: [observed(100, 30, 4)],
}
const recovered = { ...first, contextRetry: 1, outcome: 'end', attempts: [observed(50, 10, 10)] }
const sha = (v) => createHash('sha256').update(v).digest('hex')

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-context-retry-'))
  let load, session, ledger
  onTestFinished(async () => {
    await ledger?.close()
    await session?.close()
    await load?.close()
    await rm(directory, { recursive: true, force: true })
  })
  load = await openRuntime(runtime)
  const storage = await load('session-commit-log')
  const sessionOptions = { root: path.join(directory, 'sessions'), sessionId }
  await mkdir(sessionOptions.root)
  session = await storage.createCommitLog(sessionOptions, { header: { workspace: 'fixture' } })
  const birth = session.records()[0].digest
  const root = path.join(directory, 'usage')
  const originalOptions = { root, sessionId: sha(JSON.stringify([sessionId, birth])) }
  const recoveryOptions = { ...originalOptions, root: path.join(root, '.context-recovery') }
  const authorize = () => {
    if (!session.open) throw Error('Original session writer is closed')
  }
  ledger = modelUsageStore(storage, root, sessionId, birth, authorize)
  const cold = (opened = ledger) => ({
    ledger: opened,
    id: sessionId,
    birth,
    scope: 'fixture',
    signal,
    jobs: {
      async usage() {
        return { unconfirmed: 0 }
      },
    },
    async readPrices() {
      return { revision: 1, catalog }
    },
  })
  return {
    directory,
    storage,
    session,
    sessionOptions,
    birth,
    root,
    originalOptions,
    recoveryOptions,
    authorize,
    ledger,
    cold,
  }
}

test('extends a pre-existing native ledger, cold-pages both physical calls, and prices each exactly once', async () => {
  const f = await fixture()
  expect((await f.ledger.read()).attempts).toBe(0)
  expect(await readdir(f.directory)).toEqual(['sessions'])
  const header = { kind: 'ih-neo/model-usage', schema: 1, sessionId, birth: f.birth }
  await mkdir(f.root)
  await withResource(await f.storage.createCommitLog(f.originalOptions, { header }), (log) =>
    log.append({ ops: [{ kind: 'meta', patch: { modelUsage: first } }] }),
  )
  const legacyFile = path.join(
    f.root,
    f.originalOptions.sessionId,
    `session.v${f.storage.COMMIT_LOG_GENERATION}.jsonl`,
  )
  const legacyBytes = await readFile(legacyFile)
  expect((await f.ledger.record(first)).attempts).toBe(1)
  expect(await readdir(f.root)).not.toContain('.context-recovery')

  const [total, replay] = await Promise.all([f.ledger.record(recovered), f.ledger.record(recovered)])
  expect(total).toMatchObject({
    steps: 2,
    attempts: 2,
    knownInputTokens: 150,
    outputTokens: 14,
    totalTokens: 164,
  })
  expect(replay).toEqual(total)
  await expect(f.ledger.record({ ...recovered, outcome: 'failed' })).rejects.toMatchObject({
    code: 'MODEL_USAGE_CONFLICT',
  })
  await expect(f.ledger.record({ ...first, outcome: 'end' })).rejects.toMatchObject({
    code: 'MODEL_USAGE_CONFLICT',
  })
  await f.ledger.close()
  await expect(f.ledger.record(recovered)).rejects.toMatchObject({ code: 'MODEL_USAGE_CLOSED' })
  expect(await readFile(legacyFile)).toEqual(legacyBytes)
  await withResource(await f.storage.openCommitLog(f.originalOptions, 'read'), (log) => {
    expect(log.header()).toEqual(header)
    expect(
      log
        .records()
        .slice(1)
        .map((r) => r.ops[0].patch.modelUsage),
    ).toEqual([first])
  })
  await withResource(await f.storage.openCommitLog(f.recoveryOptions, 'write'), (log) => {
    expect(log.header()).toEqual({ ...header, kind: 'ih-neo/model-usage-recovery' })
    expect(
      log
        .records()
        .slice(1)
        .map((r) => r.ops[0].patch.modelUsage),
    ).toEqual([recovered])
  })
  await f.session.close()
  await withResource(await f.storage.openCommitLog(f.sessionOptions, 'read'), (log) => {
    expect(log.records().map((r) => r.digest)).toEqual([f.birth])
  })

  const ledger = modelUsageStore(f.storage, f.root, sessionId, f.birth)
  const receipts = [],
    digests = new Set()
  expect(
    await ledger.read((r, p) => {
      receipts.push(r)
      digests.add(p.digest)
    }, true),
  ).toEqual(total)
  expect(receipts).toEqual([first, recovered])
  expect(digests.size).toBe(2)
  expect(summarizeUsagePricing(receipts, { catalog })).toMatchObject({
    attempts: 2,
    pricedAttempts: 2,
    costs: [{ currency: 'HKD', amount: 0.000688 }],
  })
  expect((await modelUsageStore(f.storage, f.root, sessionId, sha('another birth')).read()).attempts).toBe(0)

  const port = f.cold(ledger)
  const page = createUsageRequestReader()
  const query = { limit: 1, prices: 'configured', purpose: 'turn' }
  const one = await page(port, query)
  const two = await createUsageRequestReader()(port, { ...query, cursor: one.next })
  expect(one.totalRequests).toBe(2)
  expect(two.next).toBeNull()
  const rows = [one.rows[0], two.rows[0]]
  expect(rows.map(usageId).sort()).toEqual([usageId(first), usageId(recovered)].sort())
  expect(rows.map((r) => r.pricing.cost).sort()).toEqual([0.00028, 0.000408])

  const all = await page(port, { prices: 'configured' })
  for (const referenceFor of [coord, retry]) {
    const quote = await page(port, { prices: 'deepseek-public', cursor: all.priceCursor, referenceFor })
    expect(quote.rows.filter((r) => r.publicReference).map(usageId)).toEqual([usageId(referenceFor)])
  }
  await expect(
    page(port, { prices: 'deepseek-public', referenceFor: { ...retry, contextRetry: 0 } }),
  ).rejects.toMatchObject({ code: 'INVALID_USAGE_PAGE' })
})

test('keeps a rejected call with missing measurements unpriced and keeps a verified recovery comparison link', async () => {
  const f = await fixture()
  const dispatched = []
  const recordingErrors = []
  const overflow = Error('Fixture input overflow')
  const model = meteredModel(
    {
      async generate(request) {
        dispatched.push(request.contextRetry)
        if (request.contextRetry === undefined) throw overflow
        request.onUsage({ attempt: 1, usage: recovered.attempts[0] })
        return { type: 'end' }
      },
    },
    { ...route, record: f.ledger.record, recordError: (error) => recordingErrors.push(error) },
  )
  await expect(model.generate({ ...coord, sessionId, signal })).rejects.toBe(overflow)
  expect((await f.ledger.read()).knownInputTokens).toBeNull()
  await model.generate({ ...retry, sessionId, signal })
  expect(dispatched).toEqual([undefined, 1])
  expect(recordingErrors).toEqual([])
  const inputComparison = {
    version: 1,
    messages: 3,
    tools: 0,
    previousMessages: 2,
    commonMessages: 1,
    previous: { inputId: retry.inputId, start: retry.start, step: retry.step, contextRetry: 1 },
    instructionsChanged: false,
    toolsChanged: false,
    route: 'same',
    checkpoint: { state: 'restored' },
  }
  const next = { ...first, step: 3, outcome: 'end', inputComparison }
  await f.ledger.record(next)
  await f.ledger.record(next)
  await f.ledger.close()
  const cold = modelUsageStore(f.storage, f.root, sessionId, f.birth)
  const port = f.cold(cold)
  const page = createUsageRequestReader()
  const rows = (await page(port, { prices: 'configured' })).rows
  const unknown = rows.find((r) => usageId(r) === usageId(first))
  expect(unknown).toMatchObject({
    outcome: 'failed',
    totals: { input: null, output: null, total: null },
    attempts: [{ state: 'missing' }],
    pricing: { state: 'unpriced', cost: null, unpricedAttempts: 1 },
  })
  expect(await cold.read()).toMatchObject({ attempts: 3, reportedAttempts: 2, knownInputTokens: 150 })
  const link = rows.find((r) => r.step === next.step).inputComparison.previous
  expect(link).toEqual(inputComparison.previous)
  const quoted = await page(port, {
    prices: 'deepseek-public',
    referenceFor: { ...link, purpose: next.purpose },
  })
  expect(quoted.rows.filter((r) => r.publicReference).map(usageId)).toEqual([usageId(recovered)])
})

test('reopens the durable recovery prefix after a lost append acknowledgement without creating an ordinary ledger', async () => {
  const f = await fixture()
  let appends = 0
  const storage = {
    ...f.storage,
    async createCommitLog(options, first) {
      const log = await f.storage.createCommitLog(options, first)
      return Object.create(log, {
        append: {
          async value(record) {
            await log.append(record)
            appends++
            throw Error('Committed append lost its acknowledgement')
          },
        },
      })
    },
  }
  const writer = modelUsageStore(storage, f.root, sessionId, f.birth, f.authorize)
  const saved = await withResource(writer, (log) => log.record(recovered))
  expect(saved).toMatchObject({ steps: 1, attempts: 1, knownInputTokens: 50 })
  expect(appends).toBe(1)
  expect(await readdir(f.root)).not.toContain(f.originalOptions.sessionId)
  await withResource(await f.storage.openCommitLog(f.recoveryOptions, 'write'), (log) => {
    expect(log.records()).toHaveLength(2)
  })
  expect(await f.ledger.read()).toEqual(saved)
})

test('records an overflow reading and its recovery independently in the native presentation journal', async () => {
  const f = await fixture()
  const root = path.join(f.directory, 'presentations')
  const store = turnPresentations(f.storage, root, sessionId, f.birth, f.authorize)
  const events = []
  const model = presentModel(
    {
      async generate(request) {
        const recovered = request.contextRetry === 1
        request.onReasoningText(recovered ? 'Recovered' : 'Before rejection')
        request.onUsage({ attempt: 1, usage: observed(recovered ? 50 : 100, 0, 0) })
        if (!recovered) throw Error('Fixture input overflow')
        return { type: 'end' }
      },
    },
    store,
    route,
    (event) => events.push(event),
  )
  await expect(model.generate({ ...coord, signal })).rejects.toThrow('Fixture input overflow')
  await model.generate({ ...retry, signal })
  const cold = turnPresentations(f.storage, root, sessionId, f.birth)
  const rows = await cold.read([coord.inputId])
  expect(rows).toMatchObject([
    { inputId: coord.inputId, step: coord.step, input: 100, status: 'failed' },
    { inputId: coord.inputId, step: coord.step, contextRetry: 1, input: 50, status: 'completed' },
  ])
  expect(rows[0]).not.toHaveProperty('contextRetry')
  expect(events.filter((e) => e.type === 'model/reasoning-text').map((e) => e.contextRetry)).toEqual([
    undefined,
    1,
  ])
  expect(events.filter((e) => e.type === 'model/presentation').map((e) => e.reading)).toEqual(rows)
})
