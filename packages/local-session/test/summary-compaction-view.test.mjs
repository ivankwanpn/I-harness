import { expect, it } from 'vitest'
import { compactionSummaryMessage } from '@ih-neo/compaction'
import { prepareHistorySummary } from '@ih-neo/compaction'
import { historyWithSummary } from '../src/summary-window.mjs'

const id = 'compaction-view'
const birth = 'b'.repeat(64)
const size = (messages) =>
  Buffer.byteLength(JSON.stringify(messages)) +
  messages.reduce(
    (n, m) =>
      n +
      (m.imageDelivery === 'reference'
        ? 0
        : (m.images ?? []).reduce((a, i) => a + 4 * Math.ceil(i.bytes / 3), 0)),
    0,
  )

function turn(index, answerChars = 2000) {
  const admitted = index * 10 + 1
  const start = admitted + 1
  const end = start + 1
  return {
    inputId: 'turn-' + index,
    admitted,
    start,
    end,
    revisions: [admitted, end],
    messages: [
      { role: 'user', content: 'request ' + index },
      { role: 'assistant', content: 'answer ' + index + ' ' + 'k'.repeat(answerChars) },
    ],
  }
}

async function selectedSummary(turns, throughIndex, text = 'The earlier decisions are recorded.') {
  const through = {
    sourceSessionId: id,
    inputId: turns[throughIndex].inputId,
    end: turns[throughIndex].end,
  }
  const prepared = prepareHistorySummary({
    sessionId: id,
    sessionBirth: birth,
    completed: turns,
    through,
    recipeId: 'fixture/v1',
  })
  const result = await prepared.generate({
    summarize: () => ({ complete: true, text }),
  })
  return result.summary
}

const current = {
  sessionId: id,
  inputId: 'follow-up',
  start: 9999,
  text: 'Continue',
  signal: new AbortController().signal,
}

it('projects a selected checkpoint as one summary message plus every kept turn verbatim', async () => {
  const turns = [turn(0), turn(1), turn(2), turn(3)]
  const record = await selectedSummary(turns, 0)
  const select = historyWithSummary(undefined, { selected: async () => ({ version: 4, summary: record }) }, id, birth)
  const plan = await select(turns, current)
  const message = compactionSummaryMessage(record.text)
  expect(plan.messages).toEqual([message, ...turns.slice(1).flatMap((item) => item.messages)])
  expect(plan.messages[0].role).toBe('user')
  expect(plan.messages[0].content).toContain('<compacted-summary>')
  expect(plan.window).toMatchObject({
    completedTurns: 4,
    includedTurns: 3,
    dialogueOnlyTurns: 0,
    configuredBytes: 96 * 1024,
    budgetBytes: 96 * 1024,
    budgetSource: 'default',
    selectedBytes: size(plan.messages),
    summary: {
      key: record.key,
      turns: 1,
      through: record.source.through,
      selectionVersion: 4,
    },
    previousTurn: { end: turns[3].end, retained: 'full' },
  })
  expect(plan.window.displaced).toBeUndefined()
  expect(plan.window.retention).toBeUndefined()
  expect(plan.window.deferredSummary).toBeUndefined()
  expect(plan.tools.map((tool) => tool.definition.name)).toContain('read_history')
})

it('keeps the summary alone when its cut covers every completed turn', async () => {
  const turns = [turn(0), turn(1)]
  const record = await selectedSummary(turns, 1)
  const select = historyWithSummary(undefined, { selected: async () => ({ version: 2, summary: record }) }, id, birth)
  const plan = await select(turns, current)
  expect(plan.messages).toEqual([compactionSummaryMessage(record.text)])
  expect(plan.window).toMatchObject({
    includedTurns: 0,
    previousTurn: { end: turns[1].end, retained: 'archived' },
    summary: { turns: 2 },
  })
  expect(plan.tools.map((tool) => tool.definition.name)).toContain('read_history')
})

it('still applies a fit or explicit budget when the unbounded checkpoint view is too large', async () => {
  const turns = [turn(0), turn(1), turn(2)]
  const record = await selectedSummary(turns, 0)
  const select = historyWithSummary(undefined, { selected: async () => ({ version: 3, summary: record }) }, id, birth)
  const full = await select(turns, current)
  const target = size([compactionSummaryMessage(record.text), ...turns[2].messages])
  const fit = await select(turns, {
    ...current,
    maxHistoryBytes: target,
    fitReason: 'request-bytes',
  })
  expect(fit.window.budgetBytes).toBe(target)
  expect(fit.window.selectedBytes).toBeLessThanOrEqual(target)
  expect(fit.window.selectedBytes).toBeLessThan(full.window.selectedBytes)
  expect(fit.window.summary?.key).toBe(record.key)
})

it('drops a non-saving selected checkpoint from a full history that fits the default budget', async () => {
  const turns = Array.from({ length: 8 }, (_, index) => turn(index, 10))
  const record = await selectedSummary(turns, 0, 's'.repeat(3000))
  const fullBytes = size(turns.flatMap((item) => item.messages))
  const selectedBytes = size([compactionSummaryMessage(record.text), ...turns.slice(1).flatMap((item) => item.messages)])
  expect(selectedBytes).toBeGreaterThan(fullBytes)
  const select = historyWithSummary(undefined, { selected: async () => ({ version: 5, summary: record }) }, id, birth)
  expect(await select(turns, current)).toBeUndefined()
})

it('falls back to the bounded base history with no-saving when a checkpoint exceeds the default budget', async () => {
  const turns = [turn(0, 10), ...Array.from({ length: 5 }, (_, index) => turn(index + 1, 20_000))]
  const record = await selectedSummary(turns, 0, 's'.repeat(3000))
  const fullBytes = size(turns.flatMap((item) => item.messages))
  expect(fullBytes).toBeGreaterThan(96 * 1024)
  const select = historyWithSummary(undefined, { selected: async () => ({ version: 6, summary: record }) }, id, birth)
  const plan = await select(turns, current)
  expect(plan).toBeDefined()
  expect(plan.window).toMatchObject({
    fullBytes,
    configuredBytes: 96 * 1024,
    budgetBytes: 96 * 1024,
    deferredSummary: { key: record.key, reason: 'no-saving', selectionVersion: 6 },
  })
  expect(plan.window.summary).toBeUndefined()
  expect(plan.window.selectedBytes).toBeLessThanOrEqual(plan.window.budgetBytes)
  expect(plan.messages[0]).not.toEqual(compactionSummaryMessage(record.text))
})

it('never applies an expanding checkpoint in explicit-budget or fit projections', async () => {
  const turns = Array.from({ length: 8 }, (_, index) => turn(index, 10))
  const record = await selectedSummary(turns, 0, 's'.repeat(3000))
  const vault = { selected: async () => ({ version: 9, summary: record }) }
  expect(await historyWithSummary(96 * 1024, vault, id, birth)(turns, current)).toBeUndefined()
  expect(
    await historyWithSummary(undefined, vault, id, birth)(turns, {
      ...current,
      maxHistoryBytes: 96 * 1024,
      fitReason: 'request-bytes',
    }),
  ).toBeUndefined()
})

it('still applies a saving checkpoint whose projection exceeds the implicit default budget', async () => {
  const turns = [0, 1, 2, 3].map((index) => turn(index, 35_000))
  const record = await selectedSummary(turns, 1, 's'.repeat(30_000))
  const select = historyWithSummary(undefined, { selected: async () => ({ version: 10, summary: record }) }, id, birth)
  const plan = await select(turns, current)
  expect(plan.messages[0]).toEqual(compactionSummaryMessage(record.text))
  expect(plan.window).toMatchObject({
    configuredBytes: 96 * 1024,
    budgetBytes: 96 * 1024,
    selectedBytes: size(plan.messages),
    summary: { key: record.key, selectionVersion: 10 },
  })
  expect(plan.window.selectedBytes).toBeGreaterThan(plan.window.budgetBytes)
  expect(plan.window.selectedBytes).toBeLessThan(plan.window.fullBytes)
  expect(plan.window.deferredSummary).toBeUndefined()
})

it('requires the framed checkpoint to be strictly smaller than the original history', async () => {
  const turns = [turn(0, 3000), turn(1, 10)]
  const full = turns.flatMap((item) => item.messages)
  const suffix = turns.slice(1).flatMap((item) => item.messages)
  const length = size(full) - size([compactionSummaryMessage('s'), ...suffix]) + 1
  expect(length).toBeGreaterThan(0)
  const equal = await selectedSummary(turns, 0, 's'.repeat(length))
  expect(size([compactionSummaryMessage(equal.text), ...suffix])).toBe(size(full))
  const equalVault = { selected: async () => ({ version: 11, summary: equal }) }
  expect(await historyWithSummary(undefined, equalVault, id, birth)(turns, current)).toBeUndefined()
  const saving = await selectedSummary(turns, 0, 's'.repeat(length - 1))
  const savingVault = { selected: async () => ({ version: 12, summary: saving }) }
  const plan = await historyWithSummary(undefined, savingVault, id, birth)(turns, current)
  expect(plan.messages[0]).toEqual(compactionSummaryMessage(saving.text))
  expect(plan.window.selectedBytes).toBe(plan.window.fullBytes - 1)
})

it('prices images like size() when deciding whether a checkpoint saves bytes', async () => {
  const imageTurn = {
    inputId: 'turn-image',
    admitted: 101,
    start: 102,
    end: 103,
    revisions: [101, 103],
    messages: [
      { role: 'user', content: 'inspect this image', images: [{ bytes: 90_000 }] },
      { role: 'assistant', content: 'looked' },
    ],
  }
  const turns = [imageTurn, turn(1, 20)]
  const record = await selectedSummary(turns, 0, 's'.repeat(800))
  const full = turns.flatMap((item) => item.messages)
  const select = historyWithSummary(undefined, { selected: async () => ({ version: 13, summary: record }) }, id, birth)
  const plan = await select(turns, current)
  expect(plan.messages[0]).toEqual(compactionSummaryMessage(record.text))
  expect(plan.window).toMatchObject({
    fullBytes: size(full),
    selectedBytes: size(plan.messages),
    summary: { key: record.key },
  })
  expect(plan.window.fullBytes).toBeGreaterThan(90_000)
  expect(plan.window.selectedBytes).toBeGreaterThan(Buffer.byteLength(JSON.stringify(full)))
  expect(plan.window.selectedBytes).toBeLessThan(plan.window.fullBytes)

  const referenceTurns = [
    {
      ...imageTurn,
      messages: [
        { ...imageTurn.messages[0], imageDelivery: 'reference' },
        imageTurn.messages[1],
      ],
    },
    turn(1, 20),
  ]
  const referenceRecord = await selectedSummary(referenceTurns, 0, 's'.repeat(800))
  const referenceSelect = historyWithSummary(
    undefined,
    { selected: async () => ({ version: 14, summary: referenceRecord }) },
    id,
    birth,
  )
  expect(await referenceSelect(referenceTurns, current)).toBeUndefined()
})
