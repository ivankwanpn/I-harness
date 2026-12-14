import { createHash } from 'node:crypto'
import { expect, it, onTestFinished, vi } from 'vitest'
import { commitLogJournal, readTextJournal, toolContextJournalHeader } from '@ih-neo/commit-log-journal'
import { completedTextTurns, openTextSession } from '@ih-neo/core'
import { DEFAULT_HISTORY_BYTES } from '@ih-neo/history-context'
import { prepareHistorySummary } from '@ih-neo/history-summary'
import { withRecordedOutputViews } from '../src/saved-outputs.mjs'
import { historyWithSummary } from '../src/summary-window.mjs'

const size = (messages) => Buffer.byteLength(JSON.stringify(messages))
const sessionId = 'synthetic-history'
const current = {
  sessionId,
  inputId: 'follow-up',
  start: 10,
  text: 'Continue',
  signal: new AbortController().signal,
}

function fixture(content, answer, following = 0) {
  const header = toolContextJournalHeader(sessionId)
  const call = { id: 'sample', name: 'fixture_output', argumentsJson: '{}' }
  const latest = { inputId: 'latest', start: 5 }
  const facts = [
    { type: 'input/admitted', inputId: 'old', text: 'Original task' },
    { type: 'turn/start', inputId: 'old' },
    { type: 'turn/end', inputId: 'old', start: 2, answer: 'a'.repeat(40 * 1024) },
    { type: 'input/admitted', inputId: latest.inputId, text: 'Check the result' },
    { type: 'turn/start', inputId: latest.inputId },
    { type: 'tool/request', ...latest, text: '', calls: [call] },
    { type: 'tool/result', ...latest, request: 6, callId: call.id, content },
    { type: 'turn/end', ...latest, answer },
  ]
  for (let i = 0; i < following; i++) {
    const inputId = 'follow-' + i
    facts.push(
      { type: 'input/admitted', inputId, text: 'Continue ' + i },
      { type: 'turn/start', inputId },
      { type: 'turn/end', inputId, start: facts.length + 2, answer: 'b'.repeat(10 * 1024) },
    )
  }
  const operations = [
    { kind: 'header', value: header },
    ...facts.map((neoTextFact) => ({ kind: 'meta', patch: { neoTextFact } })),
  ]
  const record = (op, i) => ({
    seq: i + 1,
    digest: createHash('sha256').update(JSON.stringify(op)).digest('hex'),
    ops: [op],
    entries: [],
  })
  const records = operations.map(record)
  const log = {
    open: true,
    mode: 'write',
    sessionId,
    header: () => header,
    records: () => records,
    async append(commit) {
      const { ops } = commit({ lastRecord: records.at(-1) })
      const next = record(ops[0], records.length)
      records.push(next)
      return next
    },
  }
  const turns = completedTextTurns(readTextJournal(log))
  const sessionBirth = records[0].digest
  const select = (bytes, selected = async () => ({})) =>
    withRecordedOutputViews(log, bytes, historyWithSummary(bytes, { selected }, sessionId, sessionBirth))
  async function summary() {
    const prepared = prepareHistorySummary({
      sessionId,
      sessionBirth,
      completed: turns,
      through: { sourceSessionId: sessionId, inputId: 'old', end: 3 },
      recipeId: 'fixture',
    })
    const result = await prepared.generate({
      summarize: () => ({ complete: true, text: '摘要'.repeat(200) }),
    })
    return vi.fn(async () => ({ version: 3, summary: result.summary }))
  }
  return { turns, select, summary, log }
}

it('keeps a fully covered summary and suffix without extra capacity probes', async () => {
  const { log, select, summary } = fixture('ok', 'n'.repeat(68 * 1024))
  const pick = vi.fn(select(undefined, await summary()))
  const prepare = vi.fn(async (r) => ({
    measurement: {
      bodyBytes: size(r.messages),
      coverage: 'complete',
      estimatedInputTokens: 19000,
      inputCeilingTokens: 872000,
    },
    generate: async () => ({ type: 'end' }),
  }))
  const session = await openTextSession(
    commitLogJournal(log),
    { generate: vi.fn(), prepare },
    { selectHistory: pick, fitHistoryToModel: true },
  )
  onTestFinished(() => session.close())
  await session.submit('follow-up', 'Continue')
  expect((await session.settled('follow-up')).status).toBe('completed')
  const observed = prepare.mock.calls[0][0].historyWindow
  expect(observed.fullBytes).toBeGreaterThan(DEFAULT_HISTORY_BYTES)
  expect(observed).toMatchObject({ summary: { turns: 1 }, includedTurns: 1, completedTurns: 2 })
  expect(observed.displaced).toBeUndefined()
  expect(pick).toHaveBeenCalledTimes(1)
  expect(prepare).toHaveBeenCalledTimes(1)
})

it('remeasures a smaller expanded history from core and issues only the fitting prepared request', async () => {
  const { log, select } = fixture('OK', 'Handoff', 24)
  const selectHistory = vi.fn(select())
  const prepared = []
  const issued = []
  const model = {
    generate: vi.fn(),
    async prepare({ messages, historyWindow, historyMessageCount }) {
      const bodyBytes = size(messages)
      const measurement = {
        coverage: 'complete',
        bodyBytes,
        estimatedInputTokens: Math.ceil(bodyBytes / 4),
        inputCeilingTokens: 48 * 1024,
      }
      const candidate = { historyWindow, bytes: size(messages.slice(0, historyMessageCount)), measurement }
      prepared.push(candidate)
      return {
        measurement,
        async generate(emit) {
          issued.push(candidate)
          emit('Done')
          return { type: 'end' }
        },
      }
    },
  }
  const session = await openTextSession(commitLogJournal(log), model, {
    selectHistory,
    fitHistoryToModel: true,
  })
  onTestFinished(() => session.close())
  await session.submit('next', 'Continue')
  expect(await session.settled('next')).toMatchObject({ status: 'completed', answer: 'Done' })
  const probes = selectHistory.mock.calls
    .map(([, request]) => request)
    .filter((r) => r.expandHistory === true)
  expect(probes[0].maxHistoryBytes).toBeGreaterThan(DEFAULT_HISTORY_BYTES)
  const oversized = prepared.findIndex(({ measurement: m }) => m.estimatedInputTokens > m.inputCeilingTokens)
  expect(oversized).toBeGreaterThan(0)
  expect(issued).toHaveLength(1)
  const [chosen] = issued
  expect(prepared.indexOf(chosen)).toBeGreaterThan(oversized)
  expect(chosen.bytes).toBeGreaterThan(DEFAULT_HISTORY_BYTES)
  expect(chosen.bytes).toBeLessThan(prepared[oversized].bytes)
  expect(chosen.historyWindow).toMatchObject({
    budgetSource: 'default',
    configuredBytes: DEFAULT_HISTORY_BYTES,
    selectedBytes: chosen.bytes,
    previousTurn: { retained: 'full' },
  })
  expect(probes.map((r) => r.maxHistoryBytes)).toContain(chosen.historyWindow.budgetBytes)
  expect(chosen.historyWindow.budgetBytes).toBeLessThan(probes[0].maxHistoryBytes)
  expect(model.generate).not.toHaveBeenCalled()
})

it('returns undefined when intact history fits and no summary or tool excerpt is needed', async () => {
  const { turns, select } = fixture('OK', 'y'.repeat(80 * 1024))
  const maxHistoryBytes = size(turns.flatMap((turn) => turn.messages))
  const choose = select()
  expect(await choose(turns, { ...current, maxHistoryBytes, expandHistory: true })).toBeUndefined()
  expect((await choose(turns, { ...current, maxHistoryBytes })).window.budgetBytes).toBe(
    DEFAULT_HISTORY_BYTES,
  )
})

it('charges the summary once, protects the latest handoff at a one-byte boundary and reuses the cut', async () => {
  const { turns, select, summary } = fixture('OK', '答'.repeat(36 * 1024))
  const selected = await summary()
  const choose = select(undefined, selected)
  const wide = { ...current, expandHistory: true, maxHistoryBytes: 128 * 1024 }
  const fullSuffix = await choose(turns, wide)
  const latest = turns[1].messages
  expect(fullSuffix.messages.slice(1)).toEqual(latest)
  expect(fullSuffix.window).toMatchObject({
    configuredBytes: DEFAULT_HISTORY_BYTES,
    budgetBytes: wide.maxHistoryBytes,
    budgetSource: 'default',
    selectedBytes: size(fullSuffix.messages),
    summary: { selectionVersion: 3 },
    previousTurn: { retained: 'full' },
  })

  const dialogue = [latest[0], latest.at(-1)]
  const exact = size([fullSuffix.messages[0], ...dialogue])
  const retry = { ...wide, maxHistoryBytes: exact, fitReason: 'estimated-input' }
  const fit = await choose(turns, retry)
  expect(fit.window).toMatchObject({
    budgetBytes: exact,
    selectedBytes: exact,
    summary: { suffixBudgetBytes: size(dialogue) },
    previousTurn: { retained: 'dialogue' },
  })
  const below = await choose(turns, { ...retry, maxHistoryBytes: exact - 1 })
  expect(below.window).toMatchObject({
    budgetBytes: exact - 1,
    deferredSummary: { reason: 'latest-handoff', selectionVersion: 3 },
    previousTurn: { retained: 'full' },
  })
  expect(below.messages).toEqual(latest)
  const tiny = await choose(turns, { ...retry, maxHistoryBytes: 2 })
  expect(tiny.window).toMatchObject({ budgetBytes: 2, deferredSummary: { reason: 'over-budget' } })
  expect((await choose(turns, wide)).window).toEqual(fullSuffix.window)
  expect(selected).toHaveBeenCalledTimes(1)
  const fallback = await choose(turns, { ...current, maxHistoryBytes: wide.maxHistoryBytes })
  expect(fallback.window.budgetBytes).toBe(DEFAULT_HISTORY_BYTES)
  const explicit = await select(DEFAULT_HISTORY_BYTES, selected)(turns, wide)
  expect(explicit.window).toMatchObject({ budgetBytes: DEFAULT_HISTORY_BYTES, budgetSource: 'explicit' })
  expect(explicit.messages).toEqual(fallback.messages)
})

it('projects only verified outputs of the selected turns and keeps the original bytes available', async () => {
  const raw = 'start' + 'x'.repeat(108 * 1024) + 'end'
  const { turns, select, summary, log } = fixture(raw, 'Handoff')
  const fullBytes = size(turns.flatMap((turn) => turn.messages))
  const wide = { ...current, expandHistory: true, maxHistoryBytes: fullBytes }
  const choose = select()
  const projected = await choose(turns, wide)
  expect(projected.window).toMatchObject({
    budgetBytes: fullBytes,
    configuredBytes: DEFAULT_HISTORY_BYTES,
    budgetSource: 'default',
    fullBytes,
    selectedBytes: size(projected.messages),
    outputReferencesOnly: true,
    outputExcerpts: { count: 1, previousTurn: true },
  })
  expect(projected.tools).toEqual([])
  const tool = projected.messages.find((message) => message.role === 'tool')
  expect(JSON.parse(tool.content)).toMatchObject({ reader: 'read_saved_output', resultRevision: 7 })

  const retry = { ...wide, maxHistoryBytes: fullBytes - 1, fitReason: 'request-bytes' }
  const narrow = await choose(turns, retry)
  expect(narrow.window.previousTurn.retained).toBe('dialogue')
  expect(narrow.window.outputExcerpts).toBeUndefined()
  expect(narrow.messages.some((message) => message.role === 'tool')).toBe(false)
  expect((await choose(turns, current)).window.budgetBytes).toBe(DEFAULT_HISTORY_BYTES)
  expect(await select(fullBytes)(turns, wide)).toBeUndefined()
  const explicit = await select(fullBytes)(turns, { ...wide, fitReason: 'request-bytes' })
  expect(explicit.window).toMatchObject({ budgetBytes: fullBytes, budgetSource: 'explicit' })

  const budget = 120 * 1024
  const combined = await select(undefined, await summary())(turns, { ...wide, maxHistoryBytes: budget })
  expect(combined.window).toMatchObject({
    budgetBytes: budget,
    budgetSource: 'default',
    selectedBytes: size(combined.messages),
    summary: { through: { end: 3 } },
    outputExcerpts: { count: 1 },
    previousTurn: { retained: 'full' },
  })
  const read = combined.tools.find((item) => item.definition.name === 'read_history')
  const recall = async (revision) => {
    const result = await read.execute({ revision, limit: 16 }, { ...current, request: 11, callId: 'read' })
    return JSON.parse(result.content).text
  }
  expect(await recall(1)).toBe('Original task')
  expect(await recall(7)).toBe(raw.slice(0, 16))
  expect(turns[1].messages[2].content).toBe(raw)
  expect(log.records()[7].ops[0].patch.neoTextFact.content).toBe(raw)
})
