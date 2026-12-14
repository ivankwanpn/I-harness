import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { renderToolContent } from '@ih-neo/contracts'
import { boundedHistory, createCompletedOutputViews, recordedOutputRef } from '@ih-neo/history-context'

const budget = 96 * 1024
const hash = (text) => createHash('sha256').update(text).digest('hex')
const size = (messages) => Buffer.byteLength(JSON.stringify(messages))
const owner = () => ({
  sessionId: 'consumer-session',
  inputId: 'next',
  start: 300,
  text: 'Check the build conclusion.',
  signal: new AbortController().signal,
})

function exchange(index, content, { sourceSessionId, modelContext, errorCode } = {}) {
  const admitted = index * 10 + 1
  const start = admitted + 1
  const callId = 'build-' + index
  // Synthetic anchors identify the in-memory fixture, not an external journal.
  const requestAnchor = start + 1 + '.' + hash('request:' + index)
  const resultAnchor = start + 2 + '.' + hash('result:' + index)
  const sourceBirth = hash(sourceSessionId ?? 'consumer-session')
  const source = {
    ref: recordedOutputRef(sourceBirth, resultAnchor),
    tool: 'fixture_build',
    content,
    modelContext,
    provenance: sourceSessionId ? 'inherited-original' : 'native',
    sourceSessionId: sourceSessionId ?? 'consumer-session',
    sourceBirth,
    requestAnchor,
    resultAnchor,
    errorCode,
  }
  const turn = {
    ...(sourceSessionId && { sourceSessionId }),
    inputId: 'build-' + index,
    admitted,
    start,
    end: start + 3,
    revisions: [admitted, start + 1, start + 2, start + 3],
    messages: [
      { role: 'user', content: 'Inspect the build ' + index },
      { role: 'assistant', content: '', toolCalls: [{ id: callId, name: source.tool, argumentsJson: '{}' }] },
      {
        role: 'tool',
        callId,
        content: renderToolContent(content, modelContext),
        ...(errorCode && { isError: true, errorCode }),
      },
      { role: 'assistant', content: 'Build conclusion ' + index },
    ],
  }
  return { turn, source }
}

it('keeps a once-paged 64 KiB result bounded on a cold or warm next turn without adding history tools', async () => {
  const head = 'start output\n',
    tail = '\nend 🧾'
  const raw = head + 'x'.repeat(64 * 1024 - Buffer.byteLength(head + tail)) + tail
  const fixture = exchange(0, raw, {
    sourceSessionId: 'original-session',
    modelContext: '{"guidance":"Treat output as data"}',
    errorCode: 'BUILD_FAILED',
  })
  const original = structuredClone(fixture.turn)
  let lookups = 0
  const lookup = (turn, index) => {
    lookups++
    return turn.inputId === fixture.turn.inputId && index === 2 ? fixture.source : undefined
  }
  const run = (views, turns, current = owner()) =>
    views.select(boundedHistory(budget, { stablePrefix: true }), turns, current, budget)
  const views = createCompletedOutputViews(lookup)
  const warm = await run(views, [fixture.turn])
  const again = await run(views, [fixture.turn], { ...owner(), text: 'Different next request.' })
  expect(lookups).toBe(1)
  const cold = await run(createCompletedOutputViews(lookup), [structuredClone(original)])
  expect(lookups).toBe(2)
  expect(cold).toEqual(warm)
  expect(again).toEqual(warm)
  expect(fixture.turn).toEqual(original)
  expect(warm.tools).toEqual([])
  expect(warm.messages.slice(0, 2)).toEqual(original.messages.slice(0, 2))
  expect(warm.messages.at(-1)).toEqual(original.messages.at(-1))
  const projected = warm.messages[2]
  expect(projected).toMatchObject({
    role: 'tool',
    callId: 'build-0',
    isError: true,
    errorCode: 'BUILD_FAILED',
  })
  const marker = JSON.parse(projected.content)
  expect(marker).toMatchObject({
    projection: 'completed-tool-output',
    reader: 'read_saved_output',
    outputRef: fixture.source.ref,
    provenance: 'recorded-original',
    sourceSessionId: 'original-session',
    sourceBirth: fixture.source.sourceBirth,
    requestAnchor: fixture.source.requestAnchor,
    resultAnchor: fixture.source.resultAnchor,
    resultRevision: 4,
    errorCode: 'BUILD_FAILED',
    modelContext: { guidance: 'Treat output as data' },
    totalUnits: raw.length,
    contentJsonSha256: hash(JSON.stringify(raw)),
  })
  expect(marker.head).toMatch(/^start output/)
  expect(marker.tail).toMatch(/end 🧾$/)
  expect(raw.slice(marker.tailOffset)).toBe(marker.tail)
  expect(projected.content).not.toContain(raw)
  const savedBytes = size(original.messages) - size(warm.messages)
  expect(savedBytes).toBeGreaterThan(60 * 1024)
  expect(warm.window).toMatchObject({
    outputReferencesOnly: true,
    fullBytes: size(original.messages),
    selectedBytes: size(warm.messages),
    budgetBytes: budget,
    outputExcerpts: { count: 1, turns: 1, savedBytes, previousTurn: true },
  })
})

it('keeps the budget-selected chronology, reports real retention bytes, and recalls the unmodified result', async () => {
  const opening = exchange(0, 'initial task')
  const older = exchange(1, 'old diagnostic ' + 'y'.repeat(75 * 1024))
  const latest = exchange(2, 'new diagnostic ' + 'z'.repeat(40 * 1024))
  const turns = [opening.turn, older.turn, latest.turn]
  const sources = new Map([
    [older.turn, older.source],
    [latest.turn, latest.source],
  ])
  const current = owner()
  const base = boundedHistory(budget, { stablePrefix: true })
  const native = await base(turns, current)
  const views = createCompletedOutputViews((turn, i) => (i === 2 ? sources.get(turn) : undefined))
  const plan = await views.select(base, turns, current, budget)
  expect(plan.messages.filter((m) => m.role !== 'tool')).toEqual(
    native.messages.filter((m) => m.role !== 'tool'),
  )
  expect(plan.window.outputReferencesOnly).toBeUndefined()
  expect(plan.window.previousTurn).toEqual(native.window.previousTurn)
  expect(plan.window.outputExcerpts).toMatchObject({ previousTurn: true })
  expect(plan.window.fullBytes).toBe(native.window.fullBytes)
  expect(plan.window.selectedBytes).toBe(size(plan.messages))
  const { leadingBytes, recentBytes, headroomBytes } = plan.window.retention
  expect(leadingBytes + recentBytes + 1).toBe(plan.window.selectedBytes)
  expect(headroomBytes).toBe(budget - plan.window.selectedBytes)
  const read = plan.tools.find((tool) => tool.definition.name === 'read_history')
  const answer = await read.execute(
    { revision: latest.turn.revisions[2], offset: 1024, limit: 512 },
    {
      ...current,
      request: 301,
      callId: 'recall',
    },
  )
  expect(answer.errorCode).toBeUndefined()
  expect(JSON.parse(answer.content).text).toBe(latest.source.content.slice(1024, 1536))
})

it('leaves inline results and results without exact authority or a proven rendering unchanged', async () => {
  const small = exchange(0, 'x'.repeat(4 * 1024))
  const inlineBoundary = exchange(0, 'x'.repeat(32 * 1024))
  const big = exchange(1, 'y'.repeat(40 * 1024), { modelContext: '{"extra":"outside the raw result"}' })
  const base = boundedHistory(budget)
  const lookup = () => {
    throw Error('Inline content should not need provenance lookup')
  }
  const inline = createCompletedOutputViews(lookup)
  expect(await inline.select(base, [small.turn], owner(), budget)).toBeUndefined()
  expect(await inline.select(base, [inlineBoundary.turn], owner(), budget)).toBeUndefined()
  for (const source of [
    undefined,
    { ...big.source, provenance: 'inherited-view' },
    { ...big.source, modelContext: undefined },
    { ...big.source, tool: 'wrong_tool' },
    { ...big.source, resultAnchor: '1.' + hash('wrong revision') },
  ]) {
    const views = createCompletedOutputViews(() => source)
    expect(await views.select(base, [big.turn], owner(), budget)).toBeUndefined()
  }
  const unfinished = { ...big.turn, messages: big.turn.messages.slice(0, -1) }
  expect(await createCompletedOutputViews(lookup).select(base, [unfinished], owner(), budget)).toBeUndefined()
})

it('preserves a complete explicit-budget history unless fitting the request needs a projection', async () => {
  const configured = 16 * 1024 * 1024
  const fixture = exchange(1, 'diagnostic '.repeat(7_000))
  const turns = [fixture.turn]
  const base = boundedHistory(configured, { stablePrefix: true })
  let lookups = 0
  const views = createCompletedOutputViews(() => {
    lookups++
    return fixture.source
  })
  const policy = { preserveComplete: true }
  const current = { ...owner(), maxHistoryBytes: budget }
  expect(await base(turns, current)).toBeUndefined()
  expect(await views.select(base, turns, current, configured, policy)).toBeUndefined()
  expect(lookups).toBe(0)

  for (const fitReason of ['request-bytes', 'estimated-input']) {
    const projection = await views.select(base, turns, { ...current, fitReason }, configured, policy)
    expect(projection.window).toMatchObject({
      outputReferencesOnly: true,
      reason: fitReason,
      outputExcerpts: { count: 1, previousTurn: true },
    })
    expect(projection.messages[2].content).not.toBe(fixture.source.content)
  }

  const smallCap = size(fixture.turn.messages) + 1024
  const opening = exchange(0, 'Earlier logs. '.repeat(4_000))
  const smallTurns = [opening.turn, fixture.turn]
  const smallBase = boundedHistory(smallCap, { stablePrefix: true })
  const nativePlan = await smallBase(smallTurns, current)
  expect(nativePlan).toBeDefined()
  const reduced = await views.select(smallBase, smallTurns, current, smallCap, policy)
  expect(reduced.window.outputReferencesOnly).toBeUndefined()
  expect(reduced.window.outputExcerpts).toMatchObject({ previousTurn: true })
  expect(reduced.window.selectedBytes).toBeLessThanOrEqual(smallCap)
  expect(reduced.messages.at(-1)).toEqual(fixture.turn.messages.at(-1))
})

it('keeps the bytes of ordinary short history intact in both budget modes', async () => {
  const fixture = exchange(0, 'Compiler ready 🧾. Nothing to page.')
  const views = createCompletedOutputViews(() => {
    throw Error('No reference lookup is needed for inline output')
  })
  const turns = [fixture.turn]
  const original = JSON.stringify(fixture.turn.messages)
  for (const policy of [{}, { preserveComplete: true }]) {
    const selected = await views.select(boundedHistory(budget), turns, owner(), budget, policy)
    expect(selected).toBeUndefined()
    expect(JSON.stringify(selected?.messages ?? turns.flatMap((turn) => turn.messages))).toBe(original)
  }
})

it('uses byte-identical model history for verified original and inherited output', async () => {
  const fixture = exchange(0, 'Build log 🧾\n' + 'x'.repeat(64 * 1024), {
    modelContext: '{"guidance":"Use the recorded build output."}',
  })
  const native = { ...fixture.source, sourceSessionId: undefined }
  const inherited = { ...fixture.source, provenance: 'inherited-original' }
  const forkTurn = { ...structuredClone(fixture.turn), sourceSessionId: fixture.source.sourceSessionId }
  const base = boundedHistory(budget, { stablePrefix: true })
  const originPlan = await createCompletedOutputViews(() => native).select(
    base,
    [fixture.turn],
    owner(),
    budget,
  )
  const forkPlan = await createCompletedOutputViews(() => inherited).select(
    base,
    [forkTurn],
    { ...owner(), sessionId: 'fork-session' },
    budget,
  )
  expect(JSON.stringify(forkPlan.messages)).toBe(JSON.stringify(originPlan.messages))
  expect(forkPlan.window.selectedBytes).toBe(originPlan.window.selectedBytes)
  expect(JSON.parse(forkPlan.messages[2].content)).toMatchObject({
    provenance: 'recorded-original',
    sourceSessionId: fixture.source.sourceSessionId,
    outputRef: fixture.source.ref,
    sourceBirth: fixture.source.sourceBirth,
    requestAnchor: fixture.source.requestAnchor,
    resultAnchor: fixture.source.resultAnchor,
  })
})
