import { expect, it } from 'vitest'
import { prepareHistorySummary } from '@ih-neo/history-summary'
import { historyWithSummary } from '../src/summary-window.mjs'
const id = 'a',
  birth = 'a'.repeat(64)
const turn = (n, text) => ({
  inputId: 'item-' + n,
  admitted: 3 * n + 1,
  start: 3 * n + 2,
  end: 3 * n + 3,
  revisions: [3 * n + 1, 3 * n + 3],
  messages: [
    { role: 'user', content: text },
    { role: 'assistant', content: text },
  ],
})
it('requires the original native anchor and verified record before reusing a summary and its byte accounting', async () => {
  const turns = [turn(0, 'Café 🙂'.repeat(300)), turn(1, 'context '.repeat(80)), turn(2, 'latest')]
  const through = { sourceSessionId: id, inputId: turns[1].inputId, end: turns[1].end }
  const p = prepareHistorySummary({
    sessionId: id,
    sessionBirth: birth,
    completed: turns,
    through,
    recipeId: 'test',
  })
  const original = (await p.generate({ summarize: () => ({ complete: true, text: 'the handoff' }) })).summary
  let selected = original,
    witness = '1'.repeat(64),
    cached,
    replacements = 0
  const vault = { selected: async () => ({ summary: selected }) }
  const choose = historyWithSummary(2000, vault, id, birth, {
    anchor: () => witness,
    previous: () => cached,
    remember: (r) => {
      cached = r
      replacements++
    },
  })
  const current = (inputId) => ({
    inputId,
    sessionId: id,
    start: 20,
    text: 'q',
    signal: new AbortController().signal,
  })
  const first = await choose(turns, current('one')),
    second = await choose(turns, current('two'))
  expect(replacements).toBe(1)
  expect(second).toMatchObject({ messages: first.messages, window: first.window })
  expect(first.window.fullBytes).toBe(Buffer.byteLength(JSON.stringify(turns.flatMap((t) => t.messages))))
  selected = { ...original, text: 'unverified' }
  expect((await choose(turns, current('three')))?.window.summary).toBeUndefined()
  selected = original
  witness = '2'.repeat(64)
  expect(
    (await choose([turn(0, 'rewritten'), ...turns.slice(1)], current('four')))?.window.summary,
  ).toBeUndefined()
})
