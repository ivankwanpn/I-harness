// Run this identical script in both checkouts (see docs/agent-reliability.md).
// Real session, PTC worker and history readers. No provider, OS command, user
// history or credentials. The scheduled steps are fixed, not a behavior model.
import assert from 'node:assert/strict'
import { openTextSession } from '@ih-neo/core'
import { boundedHistory, openActiveTurnWindow } from '@ih-neo/history-context'
import { createPtcRunCodeTool, loadPtcQuickJsRuntime, normalizePtcConfig } from '../src/ptc-host.mjs'
import { programMemory, programResultText } from '../src/ptc-registry.mjs'
import { committedRepeatNotice, localToolBatchPolicy } from '../src/tool-repetition.mjs'

const baseline = process.argv.includes('--rc9')
const mixed = process.argv.includes('--mixed')
const rc10 = process.argv.includes('--rc10')
assert(!rc10 || (mixed && !baseline), 'Use --rc10 only for the mixed control on RC.10')
const progress = baseline ? undefined : (await import('../src/active-progress.mjs')).activeProgress
const records = [], sent = []
const journal = {
  sessionId: 'synthetic', supportsToolFacts: true, supportsSteering: true,
  supportsTurnOrigin: true, supportsResultContext: true, read: async () => records.slice(),
  subscribe: () => () => {},
  async append(after, fact) {
    assert.equal(after, records.length)
    const row = { revision: after + 1, fact: structuredClone(fact) }
    records.push(row)
    return row
  },
}
for (let i = 0; i < 48; i++) {
  const inputId = 'previous-' + i
  for (const fact of [{ type: 'input/admitted', inputId, text: 'Prior request ' + i },
    { type: 'turn/start', inputId }, { type: 'turn/end', inputId, start: i * 3 + 2, answer: 'r'.repeat(11000) }])
    await journal.append(records.length, fact)
}
let launches = 0, lookups = 0
const fixture = (name, effect, execute) => ({ effect, execute,
  definition: { name, description: 'synthetic fixture', inputSchema: { type: 'object',
    properties: { n: { type: 'integer' } }, additionalProperties: false } } })
const tools = [
  fixture('run_local_command', 'execute', async ({ n }) => {
    launches++
    return n === 1 ? { content: JSON.stringify({ exitCode: 0 }) }
      : { errorCode: 'COMMAND_START_FAILED', content: JSON.stringify({ status: 'not-started', phase: 'spawn', spawnErrorCode: 'EACCES' }) }
  }),
  fixture('new_direction', 'read', async () => {
    await session.steer('correction', 'Review receipts only.', { origin: { kind: 'human' } })
    return { content: 'ok' }
  }),
  fixture('read_saved_output', 'read', async ({ n }) => {
    lookups++
    return { content: JSON.stringify({ kind: 'read', headAnchor: 'head-' + n,
      offset: n % 3, text: 'sample'.repeat(840), fieldSha256: 'field', sessionId: 'synthetic', birth: 'sample',
      record: { ref: 'fixture', sourceSessionId: 'synthetic', sourceBirth: 'sample', revision: 6, request: 4 } }) }
  }),
]
// Synthetic, stable multi-file replies interspersed with lookup navigation.
// Neither the underlying files nor these mock commands touch the host.
if (mixed) {
  const page = { path: 'a.txt', version: 'a'.repeat(64), offset: 0, totalBytes: 4, content: 'same' }
  tools.push({
    effect: 'read',
    definition: { name: 'read_files', description: 'fixed batch', inputSchema: { type: 'object',
      properties: { paths: { type: 'array', items: { type: 'string' } } }, required: ['paths'], additionalProperties: false } },
    async execute() { return { content: JSON.stringify({ files: [page, { ...page, path: 'b.txt' },
      { path: 'a.txt', duplicateOf: 0 }] }) } },
  })
}
const steps = [
  `await Promise.allSettled([1,2,3,4].map(n=>tools.run_local_command({n}))); return await tools.new_direction({})`,
  `const h = await Promise.allSettled([tools.search_history({role:'user',limit:1}),tools.read_history({previous:true,limit:24})]); return h.map(x=>x.status)`,
  ...Array.from({ length: 46 }, (_, i) => [
    mixed ? "await tools.read_files({paths:['a.txt','b.txt','a.txt']})" : '',
    `return (await tools.read_saved_output({n:${i}})).text`,
  ].filter(Boolean).join('; ')),
  `return await tools.read_turn_evidence({kind:'list',fromBatch:1,throughBatch:1})`,
]
const max = 216000, correction = 'Review receipts only.'
const model = {
  activeContextReset: 'request-scope', generate() { throw Error('unpriced request') },
  async prepare(req) {
    const bytes = Buffer.byteLength(JSON.stringify(req.messages))
    return { measurement: { coverage: 'complete', bodyBytes: bytes,
      estimatedInputTokens: Math.ceil(bytes / 4), inputCeilingTokens: 54000 }, async generate(emit) {
      const code = steps[sent.length]
      const cut = req.activeContext?.step === req.step
      const active = req.messages.slice(req.historyMessageCount)
      sent.push({ bytes, cut, prior: req.historyWindow.selectedBytes,
        steer: active.some(m => m.content === correction), handoff: active.some(m => m.content.includes('scopeAtCheckpoint')) })
      if (code) return { type: 'tools', calls: [{ id: 'p' + sent.length, name: 'run_code', argumentsJson: JSON.stringify({ code }) }] }
      emit('Stage report'); return { type: 'end' }
    } }
  },
}
const memory = await programMemory(() => 1), createRuntime = await loadPtcQuickJsRuntime()
const config = normalizePtcConfig({ mode: 'registry', limits: { maxStructuredStringLength: 6200 }, execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 })
const session = await openTextSession(journal, model, {
  tools, maxRequestBytes: max, fitHistoryToModel: true, selectHistory: boundedHistory(), nestedToolCalls: true,
  yieldToSteering: { waits: [] }, requestApproval: async () => 'allow',
  completedContext: { inputText: () => undefined, toolResultText: programResultText },
  openToolBatchPolicy: () => localToolBatchPolicy(false),
  openActiveTurnWindow: owner => openActiveTurnWindow(owner, progress && (i => progress(i, memory.status(owner)))),
  toolEntry: bindings => createPtcRunCodeTool({ config, createRuntime, bindings, tools: [], memory }).tool,
})
try {
  await session.submit('research', 'Verify the sample.', { origin: { kind: 'human' }, approval: 'ask-changes' })
  const done = await session.settled('research')
  assert.equal(done.status, 'completed', done.code)
  const results = records.map(r => r.fact).filter(f => f.type === 'tool/result')
  const calls = results.flatMap(f => JSON.parse(f.content).calls)
  const cuts = sent.filter(r => r.cut)
  const stats = { steps: sent.length, lookups, launches, suppressed: calls.filter(c => c.errorCode === 'COMMAND_START_SUPPRESSED' && c.notStarted).length,
    historySuccess: calls.filter(c => ['read_history', 'search_history', 'read_turn_evidence'].includes(c.tool) && c.outcome.kind === 'success').length,
    notices: results.filter(row => committedRepeatNotice(row)?.evidence === true).length, cuts: cuts.length,
    retainedSteers: cuts.filter(c => c.steer).length, handoffs: cuts.filter(c => c.handoff).length,
    historyBytes: [sent[0].prior, cuts[0]?.prior], peakMessageBytes: Math.max(...sent.map(x => x.bytes)),
    totalMessageBytes: sent.reduce((sum, row) => sum + row.bytes, 0) }
  if (mixed) {
    stats.batchReads = calls.filter(c => c.tool === 'read_files' && c.outcome.kind === 'success').length
    assert.equal(stats.batchReads, 46)
  }
  console.log(JSON.stringify(stats))
  assert.equal(results.length, steps.length)
  assert.equal(lookups, 46)
  assert.ok(cuts.length >= 2 && stats.peakMessageBytes <= max)
  assert.equal(stats.retainedSteers, cuts.length)
  if (baseline) {
    assert.equal(launches, 4)
    assert.equal(stats.notices, 0)
    assert.equal(stats.historySuccess, 0)
  } else {
    assert.equal(launches, 2)
    assert.equal(stats.suppressed, 2)
    assert.equal(stats.historySuccess, 3)
    if (rc10) assert.equal(stats.notices, 0)
    else assert.ok(stats.notices > 0 && stats.notices <= 3)
    assert.equal(stats.handoffs, cuts.length)
    assert.ok(cuts[0].prior < sent[0].prior)
  }
} finally { await session.close(); await memory.close() }
