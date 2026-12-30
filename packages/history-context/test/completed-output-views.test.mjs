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

function fileExchange(i, { batch = false, missing = false, ...options } = {}) {
  const page = { path: 'sample.txt', version: 'a'.repeat(64), totalBytes: 1024, offset: 0, content: 'x'.repeat(1024) }
  const files = missing ? [page, { path: 'missing', errorCode: 'FILE_NOT_FOUND' }] : [page]
  const { turn, source } = exchange(i, JSON.stringify(batch ? { files } : page), options)
  source.tool = turn.messages[1].toolCalls[0].name = batch ? 'read_files' : 'read_file'
  return { turn, source }
}

it.each(['lead', 'teammate'])('folds only older verified successful workspace reads for %s', async mode => {
  const context = { modelContext: '{"guidance":"trusted instruction"}' }
  const rows = [fileExchange(0, context), fileExchange(1, { batch: true }), fileExchange(2, context), fileExchange(3, context)]
  const turns = rows.map(row => row.turn)
  const original = structuredClone(turns)
  const views = createCompletedOutputViews(t => rows[turns.indexOf(t)].source, mode)
  const select = () => views.select(boundedHistory(budget), turns, owner(), budget)
  const chosen = await select()
  expect(chosen.messages.length).toBe(16)
  const first = JSON.parse(chosen.messages[2].content)
  expect(first).toMatchObject({ projection: 'historical-file-read',
    files: [{ path: 'sample.txt', version: 'a'.repeat(64), bytesRead: 1024 }],
    modelContext: { guidance: 'trusted instruction' } })
  if (mode === 'lead') expect(first.outputRef).toBe(rows[0].source.ref)
  else { expect(first.duplicateOf).toBe('last-completed-turn'); expect(first.outputRef).toBeUndefined() }
  // The mixed history contains no newer full copy of the batch.
  expect(chosen.messages[6].content.includes('x'.repeat(100))).toBe(mode === 'teammate')
  expect(chosen.messages[10].content.includes('x'.repeat(100))).toBe(mode === 'lead')
  expect(chosen.messages[14]).toBe(turns[3].messages[2])
  expect(chosen.window.selectedBytes).toBe(size(chosen.messages))
  expect(chosen.window.outputExcerpts.count).toBe(2)
  expect((await select()).messages).toEqual(chosen.messages)
  expect(turns).toEqual(original)
})

it('does not fold the only remaining child evidence when a file changed or disappeared', async () => {
  const rows = [fileExchange(0), fileExchange(1)]
  const turns = rows.map(({turn}) => turn)
  const views = createCompletedOutputViews(t => rows[turns.indexOf(t)].source, 'teammate')
  const current = owner()
  const before = await views.select(boundedHistory(budget), turns, current, budget)
  expect(before.messages[6].content).toContain('x'.repeat(1024))
  const changed = fileExchange(2)
  changed.source.content = changed.turn.messages[2].content = changed.source.content.replace('x'.repeat(1024), 'y'.repeat(1024))
  for (const latest of [changed.turn, exchange(2, 'File deleted', {errorCode:'FILE_NOT_FOUND'}).turn]) {
    const after = await views.select(boundedHistory(budget), [...turns, latest], current, budget)
    expect(after).toBeUndefined()
    expect(turns[0].messages[2].content).toContain('x'.repeat(1024))
  }
})

it('retains mixed batches, errors, unverified results and inherited views intact', async () => {
  const rows = [fileExchange(0, { batch: true, missing: true }), fileExchange(1, { errorCode: 'FILE_CHANGED' }),
    fileExchange(2), fileExchange(3, { sourceSessionId: 'other' }), fileExchange(4)]
  rows[2].source.content += 'not the original'
  const turns = rows.map(row => row.turn)
  const views = createCompletedOutputViews(t => rows[turns.indexOf(t)].source, 'teammate')
  expect(await views.select(boundedHistory(budget), turns, owner(), budget)).toBeUndefined()
})

it('folds alternating large reads only against a newer complete copy in the selected window', async () => {
  const make = (i, path, letter) => {
    const page = { path, version: hash(letter), offset: 0, totalBytes: 4096, content: letter.repeat(4096) }
    const row = exchange(i, JSON.stringify(page))
    row.source.tool = row.turn.messages[1].toolCalls[0].name = 'read_file'
    return row
  }
  const rows = [make(0, 'a', 'a'), make(1, 'b', 'b'), make(2, 'a', 'a'), make(3, 'b', 'b')]
  const turns = rows.map(r => r.turn)
  const views = createCompletedOutputViews(t => rows[turns.indexOf(t)].source, 'teammate')
  const full = boundedHistory(budget)
  const plan = await views.select(full, turns, owner(), budget)
  expect(plan.window.outputExcerpts).toMatchObject({ count: 2, previousTurn: false })
  expect(plan.window.selectedBytes).toBe(size(plan.messages))
  for (const [i, path] of ['a', 'b'].entries()) {
    const short = JSON.parse(plan.messages[i * 4 + 2].content)
    expect(short.duplicateOf).toBe('later-selected-turn')
    expect(short.files[0]).toMatchObject({ path, version: hash(path), bytesRead: 4096 })
    expect(plan.messages[i * 4 + 10].content).toBe(rows[i].source.content)
  }
  // Changing the selection must not reuse a stale cached decision for a.
  const retained = [turns[0], turns[3]].flatMap(t => t.messages)
  const subset = { messages: retained, tools: [], window: { ...plan.window, selectedBytes: size(retained) } }
  expect(await views.select(() => subset, turns, owner(), budget)).toBe(subset)
  expect((await views.select(full, turns, owner(), budget)).messages).toEqual(plan.messages)
  expect(turns[0].messages[2].content).toContain('a'.repeat(4096))
})

it('retains valid batch references but never hides malformed or chained references', async () => {
  const page = { path: 'a', version: hash('a'), totalBytes: 1024, content: 'a'.repeat(1024) }
  for (const [duplicateOf, valid] of [[0, true], [1, false], [-1, false], ['0', false]]) {
    const row = exchange(0, JSON.stringify({ files: [page, { path: 'a', duplicateOf }] }))
    row.source.tool = row.turn.messages[1].toolCalls[0].name = 'read_files'
    const turns = [row.turn, fileExchange(1).turn, fileExchange(2).turn]
    const views = createCompletedOutputViews(() => row.source, 'lead')
    const plan = await views.select(boundedHistory(budget), turns, owner(), budget)
    if (valid) expect(JSON.parse(plan.messages[2].content).files[1]).toEqual({path: 'a', duplicateOf: 0})
    else expect(plan).toBeUndefined()
  }
})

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
