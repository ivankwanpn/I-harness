import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { historyWithSummary } from '../packages/local-session/src/summary-window.mjs'
const from = createRequire(new URL('../packages/local-session/package.json', import.meta.url))
const { prepareHistorySummary, prepareIncrementalHistorySummary } = await import(
  pathToFileURL(from.resolve('@ih-neo/history-summary'))
)
const id = 'benchmark',
  birth = '4'.repeat(64),
  stop = new AbortController().signal
const turn = (i, length) => ({
  inputId: 'i' + i,
  admitted: i * 5 + 1,
  start: i * 5 + 2,
  end: i * 5 + 5,
  revisions: [i * 5 + 1, i * 5 + 3, i * 5 + 4, i * 5 + 5],
  messages: [
    { role: 'user', content: 'Check invoice ' + i },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'read' + i, name: 'read_file', argumentsJson: '{"path":"bill.ts"}' }],
    },
    { role: 'tool', callId: 'read' + i, content: ('價格 invoice ' + i + ' · ').repeat(length) },
    { role: 'assistant', content: 'Scope ' + i + ' confirmed.' },
  ],
})
const old = Array.from({ length: 256 }, (_, i) => turn(i, 1200)),
  next = [...old, turn(256, 18), turn(257, 19)],
  boundary = (t) => ({ sourceSessionId: id, inputId: t.inputId, end: t.end })
const prior = {
  sessionId: id,
  sessionBirth: birth,
  completed: old,
  through: boundary(old.at(-1)),
  recipeId: 'fixture',
}
const parent = (
  await prepareHistorySummary(prior).generate({
    summarize: () => ({ complete: true, text: 'Previously verified invoice decisions.' }),
  })
).summary
const config = {
  sessionId: id,
  sessionBirth: birth,
  completed: next,
  through: boundary(next.at(-1)),
  recipeId: 'fixture-next',
}
const full = prepareHistorySummary(config),
  inc = prepareIncrementalHistorySummary({ ...config, previous: { ...prior, record: parent } })
assert.equal(JSON.parse(inc.inspectInput()).turns.length, 2)
assert.equal(JSON.parse(full.inspectInput()).turns.length, 258)
let cached, verified
const vault = { selected: async () => ({ version: 1, summary: parent }) }
const uncached = historyWithSummary(98304, vault, id, birth),
  warm = historyWithSummary(98304, vault, id, birth, {
    anchor: (c) => (c.end === prior.through.end ? '5'.repeat(64) : undefined),
    previous: () => cached,
    remember: (r) => {
      cached = r
    },
  })
async function run(choose, i) {
  return choose(next, {
    sessionId: id,
    inputId: 'later-' + i,
    start: i + 2000,
    text: 'Continue the invoice work.',
    signal: stop,
  })
}
verified = await run(warm, -1)
assert.deepEqual(verified.messages, (await run(uncached, -1)).messages)
const times = { unanchored: [], verifiedAnchor: [] }
for (let i = 0; i < 9; i++) {
  for (const [key, f] of [
    ['unanchored', uncached],
    ['verifiedAnchor', warm],
  ]) {
    const begin = performance.now()
    const p = await run(f, i)
    times[key].push(performance.now() - begin)
    assert.deepEqual(verified.messages, p.messages)
    assert.equal(verified.window.fullBytes, p.window.fullBytes)
  }
}
const report = {
  synthetic: true,
  oldTurns: old.length,
  appendedTurns: 2,
  fullTranscriptBytes: Buffer.byteLength(full.inspectInput()),
  incrementalTranscriptBytes: inc.transcriptBytes,
  directProviderCalls: 0,
  selectedMessagesUnchanged: true,
  sourceWindowBytes: verified.window.fullBytes,
  medianMs: Object.fromEntries(
    Object.entries(times).map(([k, v]) => [k, Number(v.sort((a, b) => a - b)[4].toFixed(2))]),
  ),
  runsPerVariant: 9,
  scope: 'Local summary input and history projection only. No HTTP, model latency or billed tokens.',
}
if (process.argv[2]) await fs.writeFile(process.argv[2], JSON.stringify(report, null, 2))
console.log(JSON.stringify(report))
