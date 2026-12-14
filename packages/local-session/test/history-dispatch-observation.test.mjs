import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { copyCommitGeneration } from '@ih-neo/commit-log-journal'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { meteredModel, sameInputCoordinate } from '@ih-neo/model-usage'
import { cacheContinuity, comparisonReceiptHash } from '../src/cache-continuity.mjs'
import { messageSections, turnInputDetails, workspaceInputMeter } from '../src/input-meter.mjs'
import { observeForegroundInput } from '../src/meter-checkpoint-link.mjs'
import { presentModel, turnPresentations } from '../src/model-presentation.mjs'
import { withResource } from '../src/resource.mjs'
import { openRuntime } from '../src/runtime-modules.mjs'
import { modelUsageStore } from '../src/usage-store.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY ?? process.env.IH_NEO_RUNTIME
const birth = 'a'.repeat(64)
const sessionId = 'fixture'
const inputId = 'turn'
const signal = new AbortController().signal
const route = { model: 'fixture', protocol: 'fixture', fingerprint: 'private-route-fingerprint' }
const request = { sessionId, inputId, start: 2, step: 3, purpose: 'turn', messages: [], tools: [], signal }
const retention = {
  version: 1,
  strategy: 'prefix-and-recent',
  leadingTurns: 1,
  recentTurns: 2,
  leadingBytes: 40,
  recentBytes: 70,
  headroomBytes: 8,
}
const historyWindow = {
  configuredBytes: 240,
  budgetBytes: 180,
  selectedBytes: 171,
  fullBytes: 302,
  budgetSource: 'explicit',
  checkpoint: 12,
  reason: 'request-bytes',
  retention: { ...retention, digest: 'private-retention-digest' },
  messages: [{ role: 'user', content: 'private-history-payload' }],
  summary: {
    key: 'history-summary/v1/' + '1'.repeat(64),
    messageBytes: 60,
    suffixBudgetBytes: 119,
    text: 'private-summary-text',
    through: { sourceSessionId: sessionId, inputId: 'completed', end: 5, text: 'private-coordinate-extra' },
  },
}
const recordSha256 = '8'.repeat(64)
const anotherRecordSha256 = '9'.repeat(64)

function historyModel() {
  return {
    async prepare() {
      return {
        measurement: { coverage: 'incomplete' },
        async generate() {
          return { type: 'end' }
        },
      }
    },
  }
}

it('persists only the issued planner selection and keeps outer cap, summary price and suffix cap distinct', async () => {
  const rows = [],
    notices = []
  const model = presentModel(historyModel(), { record: (row) => rows.push(row) }, route, (e) =>
    notices.push(e),
  )
  await model.prepare({ ...request, historyWindow: { ...historyWindow, budgetBytes: 240 } })
  expect(rows).toEqual([])
  expect(notices).toEqual([])
  const issued = await model.prepare({ ...request, historyWindow })
  await issued.generate(() => {})
  expect(rows).toEqual([
    {
      inputId,
      start: 2,
      step: 3,
      model: 'fixture',
      profile: null,
      status: 'completed',
      historyBudget: {
        configuredBytes: 240,
        budgetBytes: 180,
        selectedBytes: 171,
        fullBytes: 302,
        budgetSource: 'explicit',
        source: 'summary',
        checkpoint: 12,
        reason: 'request-bytes',
        retention,
        summaryMessageBytes: 60,
        suffixBudgetBytes: 119,
        summaryKey: historyWindow.summary.key,
        summaryThrough: { sourceSessionId: sessionId, inputId: 'completed', end: 5 },
      },
    },
  ])
  expect(JSON.stringify(notices)).not.toContain('private-')
})

it('accepts exact native summary pointers and leaves provider payloads unchanged across selection versions', async () => {
  const rows = [],
    payloads = []
  const client = ihTextModel({
    async *stream({ onStreamActivity, ...payload }) {
      payloads.push(payload)
      yield { type: 'end' }
    },
  })
  const model = presentModel(client, { record: (row) => rows.push(row) }, route)
  const messages = [{ role: 'user', content: 'Fixture message' }]
  for (const selection of [
    {},
    { recordSha256, selectionVersion: 0 },
    { recordSha256: anotherRecordSha256, selectionVersion: 2 },
    { recordSha256: recordSha256 + '\n', selectionVersion: -1 },
    { recordSha256: 'A'.repeat(64), selectionVersion: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await model.generate(
      {
        ...request,
        messages,
        historyWindow: { ...historyWindow, summary: { ...historyWindow.summary, ...selection } },
      },
      () => {},
    )
  }
  const budgets = rows.map((row) => row.historyBudget)
  expect(budgets.map((b) => b.summaryKey)).toEqual(Array(5).fill(historyWindow.summary.key))
  expect(budgets.map((b) => [b.summaryRecordSha256, b.summarySelectionVersion])).toEqual([
    [undefined, undefined],
    [recordSha256, 0],
    [anotherRecordSha256, 2],
    [undefined, undefined],
    [undefined, undefined],
  ])
  expect(payloads).toHaveLength(5)
  for (const payload of payloads) expect(payload).toEqual(payloads[0])
  expect(JSON.stringify(payloads)).not.toContain(recordSha256)
  expect(payloads[0]).not.toHaveProperty('historyWindow')
})

it('records a deferred summary only as a sanitized decision on the issued fallback plan', async () => {
  const rows = [],
    payloads = []
  const model = presentModel(
    ihTextModel({
      async *stream({ onStreamActivity, ...payload }) {
        payloads.push(payload)
        yield { type: 'end' }
      },
    }),
    { record: (row) => rows.push(row) },
    route,
  )
  const omitted = { ...historyWindow, summary: undefined }
  const decision = { key: historyWindow.summary.key, reason: 'latest-handoff', selectionVersion: 3 }
  const messages = [{ role: 'user', content: 'Latest exchange' }]
  for (const variant of [
    { ...omitted, deferredSummary: { ...decision, text: 'private-deferred-copy' } },
    { ...omitted, deferredSummary: { ...decision, reason: 'no-saving', selectionVersion: -1 } },
    { ...omitted, deferredSummary: { ...decision, reason: 'private-fabricated-reason' } },
    { ...omitted, deferredSummary: { ...decision, key: 'private-fabricated-key' } },
    { ...historyWindow, deferredSummary: decision },
  ])
    await model.generate({ ...request, messages, historyWindow: variant }, () => {})
  expect(rows[0].historyBudget).toMatchObject({ source: 'checkpoint', deferredSummary: decision })
  for (const field of ['summaryKey', 'summaryRecordSha256', 'summaryThrough', 'summarySelectionVersion'])
    expect(rows[0].historyBudget).not.toHaveProperty(field)
  expect(rows[1].historyBudget.deferredSummary).toEqual({ key: decision.key, reason: 'no-saving' })
  for (const row of rows.slice(2)) expect(row.historyBudget).not.toHaveProperty('deferredSummary')
  expect(JSON.stringify(rows)).not.toContain('private-')
  for (const payload of payloads) expect(payload).toEqual(payloads[0])
})

it('records verified previous dispatch coordinates apart from provider counts, even when the meter is cold', async () => {
  const rows = [],
    rawCalls = [],
    observations = [],
    receipts = []
  const meter = workspaceInputMeter()
  const details = turnInputDetails((notice) => observations.push(notice), route)
  const previous = { inputId, start: 2, step: 3, contextRetry: 1 }
  const comparison = {
    version: 1,
    previous,
    messages: 1,
    previousMessages: 1,
    commonMessages: 1,
    tools: 0,
    route: 'same',
    instructionsChanged: false,
    toolsChanged: false,
    checkpoint: { state: 'restored' },
  }
  const model = presentModel(
    meteredModel(
      {
        async prepare(r) {
          return {
            measurement: { coverage: 'incomplete' },
            async generate() {
              rawCalls.push(r.step)
              r.onUsage({
                attempt: 1,
                usage: {
                  inputTokens: 90,
                  cacheReadTokens: 0,
                  outputTokens: 2,
                  inputTokenSemantics: 'includes-cache',
                },
              })
              return { type: 'end' }
            },
          }
        },
      },
      {
        beginPreparedInput(r, measurement) {
          return meter.tap(
            { comparison: Promise.resolve({ ...comparison, digest: 'private-proof' }) },
            {
              birth,
              route,
              request: r,
              measurement,
              deliver: details.deliver,
            },
          )
        },
        record: (receipt) => receipts.push(receipt),
        recordError: (error) => {
          throw error
        },
      },
    ),
    { record: (row) => rows.push(row) },
    route,
    undefined,
    details.take,
  )
  const next = {
    ...request,
    step: 4,
    historyWindow,
    historyMessageCount: 1,
    messages: [{ role: 'user', content: 'private-previous-turn' }],
  }
  await model.prepare(next)
  expect(observations).toEqual([])
  await (await model.prepare(next)).generate(() => {})
  expect(rawCalls).toEqual([4])
  expect(receipts).toHaveLength(1)
  expect(observations[0].meter).toMatchObject({ sectionVersion: 2, historyRange: { start: 0, end: 1 } })
  expect(rows[0].inputMeter).toMatchObject({
    inputComparison: comparison,
    historyComparison: { kind: 'unknown', reason: 'no-baseline', scope: 'live-only' },
    reportedTotals: { input: 90, cacheRead: 0, total: 92 },
  })
  // A restored whole-input comparison does not establish separate history and current prefix matches.
  expect(rows[0].inputMeter.inputComparison).toEqual(comparison)
  expect(rows[0].inputMeter).not.toHaveProperty('projection')
  expect(JSON.stringify(rows)).not.toContain('private-')
  meter.close()
})

it('captures live selected-history bytes at issue and fences a failed dispatch before a same-step recovery', () => {
  const meter = workspaceInputMeter()
  const results = []
  const issued = (step, messages, extra = {}) => {
    const r = { ...request, step, messages, historyMessageCount: messages.length, historyWindow, ...extra }
    const t = meter.tap(undefined, {
      birth,
      route,
      request: r,
      deliver: (phase, coord, detail) => {
        results.push({ phase, coord, detail })
      },
    })
    const receipt = {
      version: 1,
      sessionId,
      inputId,
      start: r.start,
      step,
      purpose: 'turn',
      ...(r.contextRetry === 1 && { contextRetry: 1 }),
      attempts: [{}],
    }
    return (outcome) => t.confirm({ ...receipt, outcome })
  }
  const earlier = { role: 'user', content: 'private-retained' }
  const appended = { role: 'assistant', content: 'private-appended' }
  issued(3, [earlier])('tools')
  const failed = issued(4, [earlier, appended])
  const local = results.at(-1).detail.historyComparison
  expect(local).toMatchObject({
    kind: 'compared',
    scope: 'live-only',
    relation: 'append',
    commonMessages: 1,
    commonBytes: 1 + Buffer.byteLength(JSON.stringify(earlier)),
    evidence: { previousOutput: 'tools', previousDispatch: 'confirmed' },
    localFullInputEligibility: 'unknown',
  })
  failed('failed')
  expect(results.at(-1).detail.reportedTotals.cacheRead).toBeNull()
  issued(4, [earlier], { contextRetry: 1 })('end')
  expect(results.at(-1)).toMatchObject({
    phase: 'confirmed',
    coord: [inputId, 2, 4, 1],
    detail: { historyComparison: { kind: 'unknown', reason: 'previous-unconfirmed', scope: 'live-only' } },
  })
  expect(JSON.stringify(results)).not.toContain('private-')
  meter.close()
})

it('uses the exclusive history end for all three sections and preserves the no-preamble output', () => {
  const workspace = { role: 'user', content: 'fixture preamble', images: [{ bytes: 7 }] }
  const history = { role: 'assistant', content: 'fixture history' }
  const current = { role: 'user', content: 'fixture current' }
  const bytes = (section) => Buffer.byteLength(JSON.stringify(section))
  const r = { ...request, messages: [workspace, history, current], historyMessageCount: 2 }
  const unsplit = messageSections(r)
  expect(unsplit).toEqual({
    history: { messages: 2, jsonBytes: bytes([workspace, history]), imageBytes: 7, imageReferences: 1 },
    current: { messages: 1, jsonBytes: bytes([current]), imageBytes: 0, imageReferences: 0 },
  })
  expect(messageSections({ ...r, historyMessageOffset: 0 })).toEqual(unsplit)
  expect(messageSections({ ...r, historyMessageOffset: 1 })).toEqual({
    workspace: { messages: 1, jsonBytes: bytes([workspace]), imageBytes: 7, imageReferences: 1 },
    history: { messages: 1, jsonBytes: bytes([history]), imageBytes: 0, imageReferences: 0 },
    current: unsplit.current,
  })
  expect(messageSections({ ...r, historyMessageOffset: 2 }).history).toEqual({
    messages: 0,
    jsonBytes: 2,
    imageBytes: 0,
    imageReferences: 0,
  })
  for (const historyMessageOffset of [-1, null, 0.5, 3])
    expect(messageSections({ ...r, historyMessageOffset })).toBeUndefined()
  expect(messageSections({ ...r, historyMessageOffset: 1, historyMessageCount: 4 })).toBeUndefined()
})

it('keeps a changed workspace preamble separate from the exact history slice in the confirmed meter', async () => {
  const meter = workspaceInputMeter()
  const readings = []
  const details = turnInputDetails(undefined, route)
  const provider = meteredModel(historyModel(), {
    beginPreparedInput(r, measurement) {
      return meter.tap(undefined, { birth, route, request: r, measurement, deliver: details.deliver })
    },
    record() {},
    recordError(error) {
      throw error
    },
  })
  const model = presentModel(provider, { record: (r) => readings.push(r) }, route, undefined, details.take)
  const selected = { ...request, historyWindow, historyMessageOffset: 1, historyMessageCount: 2 }
  const issued = (step, text) =>
    model.prepare({
      ...selected,
      step,
      messages: [
        { role: 'user', source: 'workspace', content: text },
        { role: 'assistant', content: 'private-stable-history' },
        { role: 'user', content: 'private-current' },
      ],
    })
  await (await issued(3, 'private-first-guidance')).generate(() => {})
  await (await issued(4, 'private-revised-guidance')).generate(() => {})
  expect(readings[1].inputMeter).toMatchObject({
    messageSections: { workspace: { messages: 1 }, history: { messages: 1 }, current: { messages: 1 } },
    historyComparison: {
      kind: 'compared',
      scope: 'live-only',
      relation: 'identical',
      commonMessages: 1,
      previous: { messages: 1 },
      current: { messages: 1 },
      evidence: { preamble: 'changed' },
      localFullInputEligibility: 'blocked',
    },
  })
  expect(readings[1].inputMeter.reportedTotals.cacheRead).toBeNull()
  expect(JSON.stringify(readings)).not.toContain('private-')
  meter.close()
})

const priorCoord = { inputId, start: 2, step: 3, contextRetry: 1 }
const currentCoord = { inputId, start: 2, step: 4 }
const priorUsage = {
  version: 1,
  sessionId,
  ...priorCoord,
  purpose: 'turn',
  outcome: 'tools',
  attempts: [{}],
}
const protectedComparison = {
  version: 1,
  previous: priorCoord,
  messages: 3,
  previousMessages: 3,
  commonMessages: 2,
  tools: 0,
  route: 'same',
  instructionsChanged: false,
  toolsChanged: false,
  checkpoint: { state: 'restored' },
}
const currentUsage = {
  ...priorUsage,
  ...currentCoord,
  contextRetry: undefined,
  inputComparison: protectedComparison,
}
const currentModelRequest = {
  ...request,
  ...currentCoord,
  historyWindow,
  historyMessageOffset: 1,
  historyMessageCount: 2,
  messages: [
    { role: 'user', source: 'workspace', content: 'private-guide' },
    { role: 'assistant', content: 'private-selected-history' },
    { role: 'user', content: 'private-active-turn' },
  ],
}
const priorReading = {
  ...priorCoord,
  status: 'completed',
  inputMeter: {
    sectionVersion: 2,
    historyRange: { start: 1, end: 2 },
    attempts: 1,
    outcome: 'tools',
  },
}

it('leaves the live-only observation when the lookup lacks a bound v2 reading or valid successful receipt', async () => {
  const found = { birth, presentation: priorReading, receipt: priorUsage }
  for (const wrong of [
    { ...found, birth: 'd'.repeat(64) },
    {
      ...found,
      presentation: {
        ...priorReading,
        inputMeter: { ...priorReading.inputMeter, sectionVersion: undefined },
      },
    },
    { ...found, receipt: { ...priorUsage, contextRetry: undefined } },
    { ...found, receipt: { ...priorUsage, outcome: 'failed' } },
    { ...found, receipt: { ...priorUsage, attempts: [{}, {}] } },
  ]) {
    const meter = workspaceInputMeter()
    const details = turnInputDetails()
    const t = meter.tap(
      { comparison: Promise.resolve(protectedComparison) },
      {
        birth,
        route,
        request: currentModelRequest,
        deliver: details.deliver,
        readPriorDispatch: async () => wrong,
      },
    )
    t.confirm(currentUsage)
    const reading = await details.take(currentModelRequest)
    expect(reading).toMatchObject({
      sectionVersion: 2,
      historyRange: { start: 1, end: 2 },
      historyComparison: { kind: 'unknown', scope: 'live-only' },
    })
    meter.close()
  }
})

it('does not look up without restored proof and discards lookup results after another scope starts', async () => {
  const meter = workspaceInputMeter(),
    details = turnInputDetails(),
    lookups = []
  const ordinary = { ...protectedComparison, checkpoint: { state: 'continued' } }
  meter
    .tap(
      { comparison: Promise.resolve(ordinary) },
      {
        birth,
        route,
        request: currentModelRequest,
        deliver: details.deliver,
        readPriorDispatch() {
          lookups.push('unexpected')
        },
      },
    )
    .confirm({ ...currentUsage, inputComparison: ordinary })
  expect(details.take(currentModelRequest)?.then).toBeUndefined()
  expect(lookups).toEqual([])
  meter.close()

  const entered = Promise.withResolvers(),
    release = Promise.withResolvers()
  meter
    .tap(
      { comparison: Promise.resolve(protectedComparison) },
      {
        birth,
        route,
        request: currentModelRequest,
        deliver: details.deliver,
        async readPriorDispatch(locator) {
          entered.resolve(locator)
          return release.promise
        },
      },
    )
    .confirm(currentUsage)
  const pending = details.take(currentModelRequest)
  expect(await entered.promise).toMatchObject({ sessionId, birth, ...priorCoord })
  const other = meter.tap(undefined, {
    birth: 'd'.repeat(64),
    route,
    request: { ...currentModelRequest, step: 5 },
  })
  release.resolve({ birth, presentation: priorReading, receipt: priorUsage })
  expect((await pending).historyComparison).toMatchObject({ kind: 'unknown', scope: 'live-only' })
  other.abandon()
  meter.close()
})

it('suppresses a lookup for overlapping dispatches and bounds the wait for a stalled selected lookup', async () => {
  const meter = workspaceInputMeter(),
    details = turnInputDetails(),
    calls = []
  const tapRestored = () =>
    meter.tap(
      { comparison: Promise.resolve(protectedComparison) },
      {
        birth,
        route,
        request: currentModelRequest,
        deliver: details.deliver,
        readPriorDispatch(locator) {
          calls.push(locator)
          return new Promise(() => {})
        },
      },
    )
  const pending = tapRestored()
  const concurrent = meter.tap(undefined, { birth, route, request: { ...currentModelRequest, step: 5 } })
  pending.confirm(currentUsage)
  await details.take(currentModelRequest)
  expect(calls).toEqual([])
  concurrent.abandon()
  meter.close()

  tapRestored().confirm(currentUsage)
  expect((await details.take(currentModelRequest)).historyComparison).toMatchObject({
    kind: 'unknown',
    scope: 'live-only',
  })
  expect(calls).toHaveLength(1)
  expect(calls[0].signal.aborted).toBe(true)
  meter.close()
})

it.each(['abort', 'abandon', 'close'])('cancels the in-flight predecessor read on %s', async (stop) => {
  const meter = workspaceInputMeter(),
    details = turnInputDetails()
  const readStarted = Promise.withResolvers(),
    controller = new AbortController()
  const reading = { ...currentModelRequest, signal: controller.signal }
  const ticket = meter.tap(
    { comparison: Promise.resolve(protectedComparison) },
    {
      birth,
      route,
      request: reading,
      deliver: details.deliver,
      readPriorDispatch(locator) {
        readStarted.resolve(locator.signal)
        return new Promise(() => {})
      },
    },
  )
  const lookupSignal = await readStarted.promise
  expect(lookupSignal.aborted).toBe(false)
  if (stop === 'close') meter.close()
  else if (stop === 'abandon') ticket.abandon()
  else controller.abort()
  expect(lookupSignal.aborted).toBe(true)
  ticket.confirm(currentUsage)
  expect((await details.take(reading)).historyComparison).toMatchObject({
    kind: 'unknown',
    scope: 'live-only',
  })
  meter.close()
})

it.each([false, true])(
  'keeps a restored count for a fast provider with late protected proof %s',
  async (lateProof) => {
    const meter = workspaceInputMeter(),
      details = turnInputDetails(),
      started = []
    const verifiedScope = Promise.withResolvers(),
      receipts = []
    if (!lateProof) verifiedScope.resolve(protectedComparison)
    const provider = meteredModel(
      {
        async generate() {
          started.push('provider')
          return { type: 'end' }
        },
      },
      {
        observationWaitMs: 10,
        beginPreparedInput(request) {
          return meter.tap(
            {
              comparison: verifiedScope.promise,
              fallback: { version: 1, messages: 3, tools: 0, checkpoint: { state: 'unavailable' } },
            },
            {
              birth,
              route,
              request,
              deliver: details.deliver,
              async readPriorDispatch() {
                started.push('lookup')
                await new Promise((resolve) => setTimeout(resolve, 140))
                return { birth, presentation: priorReading, receipt: priorUsage }
              },
            },
          )
        },
        record(receipt) {
          receipts.push(receipt)
          verifiedScope.resolve(protectedComparison)
        },
        recordError(error) {
          throw error
        },
      },
    )
    const rows = []
    const model = presentModel(
      provider,
      {
        record(row) {
          rows.push(row)
        },
      },
      route,
      undefined,
      details.take,
    )
    await model.generate(currentModelRequest, () => {})
    expect(started).toEqual(['provider', 'lookup'])
    expect(receipts[0].inputComparison.checkpoint.state).toBe(lateProof ? 'unavailable' : 'restored')
    expect(receipts[0].inputComparison).not.toHaveProperty('verifiedAfterUsage')
    expect(rows[0].inputMeter.inputComparison.checkpoint.state).toBe('restored')
    const history = rows[0].inputMeter.historyComparison
    expect(history).toMatchObject({ kind: 'restored-count', commonMessages: 1 })
    if (lateProof) expect(history.verifiedAfterUsage).toBe(true)
    else expect(history).not.toHaveProperty('verifiedAfterUsage')
    meter.close()
  },
)

it.skipIf(!runtime)(
  'restores only current history cost after verified authorized native checkpoint and exact retry lookup',
  async (t) => {
    const scratch = await mkdtemp(path.join(tmpdir(), 'neo-restored-history-'))
    const root = path.join(scratch, 'session')
    let load, ledger
    const hosts = [],
      meters = []
    t.onTestFinished(async () => {
      for (const host of hosts) await host.close()
      for (const meter of meters) meter.close()
      await ledger?.close()
      await load?.close()
      await rm(scratch, { recursive: true, force: true })
    })
    load = await openRuntime(runtime)
    const storage = await load('session-commit-log')
    await mkdir(root)
    const actualBirth = await withResource(
      await storage.createCommitLog(
        { root, sessionId },
        {
          header: { kind: 'synthetic-checkpoint-session' },
        },
      ),
      (log) => log.records()[0].digest,
    )
    ledger = modelUsageStore(storage, path.join(scratch, 'usage'), sessionId, actualBirth, () => {})
    const presentation = turnPresentations(
      storage,
      path.join(scratch, 'presentation'),
      sessionId,
      actualBirth,
    )
    const previousRequest = { ...currentModelRequest, ...priorCoord }
    const readReceipt = async (coordinate) => {
      let receipt
      await ledger.read((r) => {
        if (sameInputCoordinate(r, coordinate)) receipt = r
      })
      return receipt
    }
    const makeHost = async (verifyReceipt) => {
      const host = cacheContinuity({
        storage,
        root: path.join(scratch, 'comparisons'),
        scope: hash('synthetic-authorized-scope'),
        verifyReceipt,
        assertWorkspace: async () => {},
      })
      hosts.push(host)
      await host.prime()
      return host
    }
    const forge = (host, dispatch, readPresentation, observationWaitMs = 3000) => {
      const meter = workspaceInputMeter(),
        details = turnInputDetails()
      meters.push(meter)
      const model = meteredModel(
        {
          async generate() {
            return dispatch()
          },
        },
        {
          ...(observationWaitMs !== null && { observationWaitMs }),
          beginPreparedInput(r) {
            return observeForegroundInput({
              comparisons: host,
              inputMeter: meter,
              birth: actualBirth,
              route,
              request: r,
              deliver: details.deliver,
              readPresentation,
            })
          },
          record(receipt) {
            return ledger.record(receipt)
          },
          recordError(error) {
            throw error
          },
        },
      )
      return presentModel(model, presentation, route, undefined, details.take)
    }
    const first = await makeHost(() => false)
    await first.edit({ action: 'enable', expected: 0 }, signal)
    await forge(first, () => ({ type: 'end' })).generate(previousRequest, () => {})
    await first.close()

    const providerStarted = Promise.withResolvers(),
      proofStarted = Promise.withResolvers()
    const releaseProof = Promise.withResolvers(),
      finishProvider = Promise.withResolvers()
    const lookupStarted = Promise.withResolvers()
    const calls = []
    const restarted = await makeHost(async ({ birth, previous, proof, observeVerifiedPrior }) => {
      proofStarted.resolve()
      await releaseProof.promise
      const receipt = await readReceipt(previous)
      if (birth !== actualBirth || !receipt || comparisonReceiptHash(receipt) !== proof) return false
      observeVerifiedPrior(receipt)
      return true
    })
    const postRestart = forge(
      restarted,
      async () => {
        providerStarted.resolve()
        await finishProvider.promise
        return { type: 'end' }
      },
      async (coord) => {
        calls.push(coord)
        lookupStarted.resolve()
        return presentation.readDispatch(coord)
      },
    )
    const sent = postRestart.generate(currentModelRequest, () => {})
    try {
      await Promise.all([providerStarted.promise, proofStarted.promise])
      expect(calls).toEqual([])
      releaseProof.resolve()
      await lookupStarted.promise
      expect(calls).toHaveLength(1)
    } finally {
      releaseProof.resolve()
      finishProvider.resolve()
      await sent
    }
    expect(calls).toEqual([expect.objectContaining({ sessionId, birth: actualBirth, ...priorCoord })])
    const prior = await presentation.readDispatch(priorCoord)
    expect(prior.inputMeter).toMatchObject({ sectionVersion: 2, historyRange: { start: 1, end: 2 } })
    const current = await presentation.readDispatch(currentCoord)
    expect(current.inputMeter.historyComparison).toEqual({
      kind: 'restored-count',
      scope: 'protected-checkpoint',
      commonMessages: 1,
      currentCommonJsonBytes: Buffer.byteLength(JSON.stringify([currentModelRequest.messages[1]])),
    })
    expect(JSON.stringify(current)).not.toContain('private-')
    await restarted.close()

    const fastHost = await makeHost(async ({ birth, previous, proof, observeVerifiedPrior }) => {
      const receipt = await readReceipt(previous)
      if (birth !== actualBirth || !receipt || comparisonReceiptHash(receipt) !== proof) return false
      observeVerifiedPrior(receipt)
      return true
    })
    const fastCoord = { ...currentCoord, step: 5 }
    await forge(
      fastHost,
      () => ({ type: 'end' }),
      (coord) => presentation.readDispatch(coord),
      null,
    ).generate({ ...currentModelRequest, ...fastCoord }, () => {})
    const fast = await presentation.readDispatch(fastCoord)
    const fastReceipt = await readReceipt(fastCoord)
    expect(fast.inputMeter.inputComparison?.checkpoint?.state).toBe('restored')
    expect(fast.inputMeter.historyComparison).toMatchObject({ kind: 'restored-count', commonMessages: 1 })
    expect(fastReceipt.inputComparison).not.toHaveProperty('verifiedAfterUsage')
    expect(fast.inputMeter.historyComparison.verifiedAfterUsage).toBe(
      fastReceipt.inputComparison.checkpoint.state === 'unavailable' ? true : undefined,
    )
  },
  15000,
)

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
it.skipIf(!runtime)(
  'reopens old and retry-specific observations and copies their unchanged payload with a rebound native header',
  async (t) => {
    const scratch = await mkdtemp(path.join(tmpdir(), 'neo-history-dispatch-'))
    let load
    t.onTestFinished(async () => {
      await load?.close()
      await rm(scratch, { recursive: true, force: true })
    })
    load = await openRuntime(runtime)
    const storage = await load('session-commit-log')
    const sourceRoot = path.join(scratch, 'source'),
      targetRoot = path.join(scratch, 'target')
    const stagingRoot = path.join(scratch, 'stage')
    await mkdir(stagingRoot)
    const store = turnPresentations(storage, sourceRoot, sessionId, birth)
    const old = {
      inputId,
      start: 2,
      step: 2,
      input: 7,
      quality: 'reported',
      historyBudget: { configuredBytes: 240, selectedBytes: 172 },
    }
    await store.record(old)
    const meter = workspaceInputMeter()
    const details = turnInputDetails(undefined, route)
    t.onTestFinished(() => meter.close())
    const provider = meteredModel(historyModel(), {
      beginPreparedInput(r, measurement) {
        return meter.tap(undefined, { birth, route, request: r, measurement, deliver: details.deliver })
      },
      record() {},
      recordError(error) {
        throw error
      },
    })
    const model = presentModel(provider, store, route, undefined, details.take)
    const selected = {
      ...request,
      historyMessageOffset: 1,
      historyMessageCount: 2,
      messages: [
        { role: 'user', source: 'workspace', content: 'private-guidance' },
        { role: 'assistant', content: 'private-history' },
      ],
    }
    const selectedWindow = {
      ...historyWindow,
      summary: { ...historyWindow.summary, recordSha256, selectionVersion: 7 },
    }
    await (await model.prepare({ ...selected, historyWindow: selectedWindow })).generate(() => {})
    const retryWindow = {
      ...historyWindow,
      budgetBytes: 104,
      selectedBytes: 92,
      checkpoint: undefined,
      summary: undefined,
      retention: {
        version: 1,
        strategy: 'compact',
        leadingTurns: 0,
        recentTurns: 1,
        leadingBytes: 0,
        recentBytes: 90,
        headroomBytes: 12,
      },
    }
    await (
      await model.prepare({ ...selected, contextRetry: 1, historyWindow: retryWindow })
    ).generate(() => {})
    const cold = await turnPresentations(storage, sourceRoot, sessionId, birth).read([inputId])
    expect(cold[0]).toEqual(old)
    expect(cold[0].historyBudget).not.toHaveProperty('summaryRecordSha256')
    expect(cold[0].historyBudget).not.toHaveProperty('summarySelectionVersion')
    expect(cold[1]).not.toHaveProperty('contextRetry')
    expect(cold[1].historyBudget).toMatchObject({
      summaryRecordSha256: recordSha256,
      summarySelectionVersion: 7,
    })
    expect(cold[1].inputMeter.messageSections).toMatchObject({
      workspace: { messages: 1 },
      history: { messages: 1 },
      current: { messages: 0 },
    })
    expect(cold[2]).toMatchObject({
      contextRetry: 1,
      historyBudget: { budgetBytes: 104, source: 'bounded', retention: retryWindow.retention },
    })
    expect(JSON.stringify(cold)).not.toContain('private-')

    const newBirth = 'b'.repeat(64)
    await withResource(
      await storage.openCommitLog({ root: sourceRoot, sessionId: hash([sessionId, birth, inputId]) }, 'read'),
      (reader) =>
        copyCommitGeneration(storage, {
          stagingRoot,
          source: { root: sourceRoot, reader },
          target: {
            root: targetRoot,
            sessionId: hash([sessionId, newBirth, inputId]),
            header: { ...reader.header(), birth: newBirth },
          },
        }),
    )
    expect(await turnPresentations(storage, targetRoot, sessionId, newBirth).read([inputId])).toEqual(cold)
  },
)
