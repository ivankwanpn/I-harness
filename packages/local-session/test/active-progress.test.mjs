import { expect, it, onTestFinished } from 'vitest'
import { EventEmitter } from 'node:events'
import { openTextSession } from '@ih-neo/core'
import { boundedHistory, openActiveTurnWindow } from '@ih-neo/history-context'
import { activeProgress } from '../src/active-progress.mjs'
import { programMemory } from '../src/ptc-registry.mjs'
import { loadPtcQuickJsRuntime } from '../src/ptc-host.mjs'

it('observes live leases, not assumed bindings, and invalidates on policy revision', async () => {
  let revision = 1
  const memory = await programMemory(() => revision)
  const ctx = { inputId: 'one', start: 2, signal: new AbortController().signal }
  const create = await loadPtcQuickJsRuntime()
  const runtime = create({ tools: [], handlers: {}, authorize: () => false })
  onTestFinished(async () => { await runtime.dispose(); await memory.close() })
  const run = async code => runtime.run({ language: 'typescript', scope: await memory.acquire(ctx), code })
  expect(memory.status(ctx)).toBe('unknown')
  expect((await run('const number = 4; return number')).status).toBe('completed')
  expect(memory.status(ctx)).toBe('retained')
  expect(memory.status({ ...ctx, start: 3 })).toBe('unknown')
  revision++
  expect(memory.status(ctx)).toBe('invalidated:policy-change')
  expect((await run('return typeof number')).value).toBe('undefined')
  expect((await run('throw Error()')).status).toBe('failed')
  expect(memory.status(ctx)).toBe('cleared')
})

it('keeps bounded committed checkpoints separate from the minimum fallback projection', () => {
  const owner = { start: 2, inputId: 'work', sessionId: 's', isActive: () => true, signal: new AbortController().signal }
  const entries = [{ revision: 1, message: { role: 'user', content: 'investigate' } }]
  function add(name, args, output, extra = {}) {
    const request = entries.length + 2, id = String(request)
    const content = JSON.stringify(output)
    entries.push({ revision: request, message: { role: 'assistant', content: '', toolCalls: [{ id, name, argumentsJson: JSON.stringify(args) }] } },
      { revision: request + 1, message: { role: 'tool', callId: id, content }, originalResult: { request, callId: id, content, ...extra } })
  }
  add('todo_write', { todos: [{ content: 'verify', status: 'in_progress' }] }, 'updated')
  add('run_command', {}, {}, { outcomeUnknown: true })
  add('run_command', {}, { exitCode: 1 })
  add('run_code', { code: 'invalid' }, { value: { forged: true } })
  add('lookup', {}, 'large'.repeat(4000))
  entries.push({ revision: 14, message: { role: 'user', content: 'latest correction' } })
  const win = openActiveTurnWindow(owner, i => activeProgress(i, 'retained'))
  const plan = win.prepare({ step: 15, entries })
  const rich = plan.withProgress(), slim = plan.project(5, 'detached')
  expect(rich.messages.at(-1).content).toBe('latest correction')
  expect(rich.projectedBytes).toBe(Buffer.byteLength(JSON.stringify(rich.messages)))
  expect(rich.projectedBytes).toBeGreaterThan(slim.projectedBytes)
  expect(rich.projectedBytes).toBeLessThan(6000)
  const progress = JSON.parse(rich.messages[1].content).progress
  expect(JSON.parse(progress)).toMatchObject({ scopeAtCheckpoint: 'retained', unknown: 1,
    lastExit: { exitCode: 1, successfulExit: false }, planReceipts: [{ inProgressLabel: 'verify' }] })
  expect(progress).not.toContain('forged')
})

it.each([false, true])('reclaims expanded history and re-prices the handoff (oversize=%s)', async oversize => {
  const records = [], bus = new EventEmitter(), issued = []
  const journal = {
    sessionId: 'synthetic', supportsToolFacts: true, supportsTurnOrigin: true, supportsSteering: true,
    read: async () => records.slice(),
    subscribe(cb) { bus.on('commit', cb); return () => bus.off('commit', cb) },
    async append(after, fact) {
      if (after !== records.length) throw Error('unexpected journal head')
      const r = { revision: after + 1, fact: structuredClone(fact) }
      records.push(r); bus.emit('commit', r); return r
    },
  }
  for (let i = 0; i < 48; i++) {
    const inputId = 'prior' + i
    for (const fact of [{ type: 'input/admitted', inputId, text: 'previous task ' + i },
      { type: 'turn/start', inputId }, { type: 'turn/end', inputId, start: i * 3 + 2, answer: 'a'.repeat(11000) }])
      await journal.append(records.length, fact)
  }
  const max = 216000
  let rejectedProgress = 0
  const model = {
    activeContextReset: 'request-scope', generate() { throw Error('unpriced request') },
    async prepare(req) {
      // A transport may attach additional wire data to an enriched projection.
      const tooLarge = oversize && req.messages.some(m => m.content.includes('planReceipts'))
      if (tooLarge) rejectedProgress++
      const bytes = tooLarge ? max + 1 : Buffer.byteLength(JSON.stringify(req.messages))
      return { measurement: { coverage: 'complete', bodyBytes: bytes, estimatedInputTokens: Math.ceil(bytes / 4), inputCeilingTokens: 54000 }, async generate(emit) {
        issued.push({ bytes, prior: req.historyWindow?.selectedBytes, cut: req.activeContext?.step === req.step, messages: req.messages })
        if (issued.length <= 24) return { type: 'tools', calls: [{ id: 'step' + issued.length, name: 'lookup', argumentsJson: '{}' }] }
        emit('finished'); return { type: 'end' }
      } }
    },
  }
  let count = 0
  const session = await openTextSession(journal, model, {
    maxRequestBytes: max, fitHistoryToModel: true, selectHistory: boundedHistory(),
    openActiveTurnWindow: owner => openActiveTurnWindow(owner, activeProgress),
    tools: [{ effect: 'read', definition: { name: 'lookup', description: 'snapshot', inputSchema: { type: 'object' } },
      async execute() {
        if (++count === 1) await session.steer('change', 'latest direction', { origin: { kind: 'human' } })
        return { content: 'data'.repeat(5100) }
      } }],
  })
  onTestFinished(() => session.close())
  await session.submit('work', 'original request')
  expect(await session.settled('work')).toMatchObject({ status: 'completed' })
  const cuts = issued.filter(s => s.cut)
  expect(count).toBe(24)
  expect(cuts.length).toBeGreaterThan(1)
  expect(issued.every(s => s.bytes <= max)).toBe(true)
  expect(cuts[0].prior).toBeLessThan(issued[0].prior)
  for (const s of cuts) {
    expect(s.messages.map(m => m.content)).toEqual(expect.arrayContaining(['original request', 'latest direction']))
    expect(s.messages.some(m => m.content.includes('planReceipts'))).toBe(!oversize)
  }
  if (oversize) expect(rejectedProgress).toBeGreaterThanOrEqual(cuts.length)
  if (process.env.IH_OFFLINE_COMPARISON) console.log('active', { first: issued[0].prior, cuts: cuts.length,
    after: cuts[0].prior, calls: count, maxBytes: Math.max(...issued.map(s => s.bytes)) })
})
