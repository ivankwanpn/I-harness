import { expect, it, vi } from 'vitest'
import { prepareHistorySummary } from '@ih-neo/history-summary'
import { historyWithSummary } from '../src/summary-window.mjs'
const id = 'ledger',
  birth = 'f'.repeat(64)
const data = [
  {
    inputId: 'old',
    admitted: 1,
    start: 2,
    end: 3,
    revisions: [1, 3],
    messages: [
      { role: 'user', content: 'original task' },
      { role: 'assistant', content: 'record '.repeat(1400) },
    ],
  },
  {
    inputId: 'handoff',
    admitted: 4,
    start: 5,
    end: 10,
    revisions: [4, 6, 7, 8, 10],
    messages: [
      { role: 'user', content: 'check updated ledger' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'read1', name: 'read_file', argumentsJson: '{"path":"ledger"}' }],
      },
      { role: 'tool', callId: 'read1', content: 'actual data '.repeat(800) },
      { role: 'user', content: 'keep the corrected total' },
      { role: 'assistant', content: 'approved ledger ' + 'Z'.repeat(3010) },
    ],
  },
]
it('defers only the issued summary view when it would hide a newer handoff that fits, then reuses the same selected record', async () => {
  const through = { sourceSessionId: id, inputId: data[0].inputId, end: data[0].end }
  const p = prepareHistorySummary({
    sessionId: id,
    sessionBirth: birth,
    completed: data,
    through,
    recipeId: 'summary',
  })
  const service = { summarize: vi.fn(() => ({ complete: true, text: 'summary '.repeat(170) })) }
  const selected = (await p.generate(service)).summary
  const read = vi.fn(async () => ({ version: 7, summary: selected })),
    select = historyWithSummary(13000, { selected: read }, id, birth)
  const o = {
    sessionId: id,
    inputId: 'next',
    start: 12,
    text: 'What was the result?',
    signal: new AbortController().signal,
  }
  const limited = await select(data, { ...o, maxHistoryBytes: 4200, fitReason: 'request-bytes' })
  expect(limited.window).toMatchObject({
    deferredSummary: { key: selected.key, reason: 'latest-handoff', selectionVersion: 7 },
    previousTurn: { end: 10, retained: 'dialogue' },
  })
  expect(limited.window.summary).toBeUndefined()
  expect(limited.messages.slice(-3)).toEqual([data[1].messages[0], ...data[1].messages.slice(-2)])
  expect(limited.window.selectedBytes).toBeLessThanOrEqual(4200)
  const restored = await select(data, o)
  expect(restored.window.summary).toMatchObject({
    key: selected.key,
    recordSha256: selected.recordSha256,
    selectionVersion: 7,
  })
  expect(restored.window.deferredSummary).toBeUndefined()
  expect(restored.window.summary.messageBytes).toBe(Buffer.byteLength(JSON.stringify(restored.messages[0])))
  expect(restored.window.summary.suffixBudgetBytes).toBe(
    restored.window.budgetBytes - restored.window.summary.messageBytes - 1,
  )
  expect(read).toHaveBeenCalledTimes(1)
  expect(service.summarize).toHaveBeenCalledTimes(1)
})
it('does not fabricate a recent original when a deliberately selected summary covers the last completed turn', async () => {
  const through = { sourceSessionId: id, inputId: data[1].inputId, end: data[1].end }
  const p = prepareHistorySummary({
    sessionId: id,
    sessionBirth: birth,
    completed: data,
    through,
    recipeId: 'summary',
  })
  const rec = (await p.generate({ summarize: () => ({ complete: true, text: 'Final note.' }) })).summary
  const select = historyWithSummary(4200, { selected: async () => ({ version: 2, summary: rec }) }, id, birth)
  const out = await select(data, {
    sessionId: id,
    inputId: 'later',
    start: 13,
    text: 'Continue',
    signal: new AbortController().signal,
  })
  expect(out.messages).toHaveLength(1)
  expect(out.window.summary).toMatchObject({ key: rec.key, selectionVersion: 2 })
  expect(out.window.previousTurn.retained).toBe('archived')
  expect(out.tools.map((t) => t.definition.name)).toContain('read_history')
})
