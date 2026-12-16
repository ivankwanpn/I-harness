import { expect, it } from 'vitest'
import { compactionSummaryMessage } from '@ih-neo/compaction-dsh'
import { prepareHistorySummary } from '@ih-neo/compaction-dsh'
import { historyWithSummary } from '../src/summary-window.mjs'

const id = 'compaction-view'
const birth = 'b'.repeat(64)
const size = (messages) => Buffer.byteLength(JSON.stringify(messages))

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

async function selectedSummary(turns, throughIndex) {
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
    summarize: () => ({ complete: true, text: 'The earlier decisions are recorded.' }),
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
