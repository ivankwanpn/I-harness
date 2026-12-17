import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextSession, replayTextHistory } from '@ih-neo/core'
import { boundedHistory, DEFAULT_HISTORY_BYTES } from '@ih-neo/history-context'
import { projectGuidance } from '../src/project-instructions.mjs'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { createAnthropicClient } from '@ih-neo/model-anthropic'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

function completed(count, length) {
  const records = []
  const add = (fact) => records.push({ revision: records.length + 1, fact })
  for (let i = 1; i <= count; i++) {
    const inputId = 'before-' + i
    add({ type: 'input/admitted', inputId, text: 'Inspect file ' + i })
    add({ type: 'turn/start', inputId })
    add({
      type: 'turn/end',
      inputId,
      start: records.length,
      answer: 'Notes for ' + i + ' ' + String(i % 10).repeat(length),
    })
  }
  const listeners = new Set()
  return {
    sessionId: 'source',
    supportsToolFacts: true,
    supportsModelBindings: true,
    records,
    read: async () => [...records],
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    async append(after, fact) {
      expect(after).toBe(records.length)
      add(structuredClone(fact))
      for (const fn of listeners) fn(records.at(-1))
      return records.at(-1)
    },
  }
}

async function sessionFixture({
  count = 12,
  length = 16384,
  bytes,
  cap,
  adaptive = true,
  instructions,
  change,
  issue,
  reset = 'request-scope',
} = {}) {
  const journal = completed(count, length)
  const sent = [],
    measured = [],
    notices = []
  const original = structuredClone(journal.records)
  const rejection = Object.assign(Error('verified over-capacity response'), { code: 'EXCESS_INPUT' })
  function model(ceiling) {
    return {
      generate: vi.fn(() => {
        throw Error('unexpected unprepared dispatch')
      }),
      activeContextReset: reset,
      isContextRejection: (error) => error === rejection,
      async prepare(req) {
        const size = Buffer.byteLength(JSON.stringify(req.messages))
        const m = {
          bodyBytes: size + 500,
          coverage: 'complete',
          estimatedInputTokens: Math.ceil(size / 4) + 120,
          inputCeilingTokens: ceiling,
        }
        measured.push(req)
        change?.(m, req)
        return {
          measurement: m,
          async generate(emit) {
            sent.push(req)
            const result = issue?.(req, emit, rejection)
            if (result) return result
            emit('done')
            return { type: 'end' }
          },
        }
      },
    }
  }
  const selectedModel = (limit) =>
    instructions ? instructions.wrap(model(limit), 'Inspect project') : model(limit)
  const session = await openTextSession(journal, selectedModel(872000), {
    selectHistory: boundedHistory(bytes, { stablePrefix: true }),
    fitHistoryToModel: adaptive,
    maxRequestBytes: cap,
    tools: [
      {
        definition: { name: 'inspect', description: 'fixture', inputSchema: { type: 'object' } },
        effect: 'read',
        execute: async () => ({ content: 'the answer' }),
      },
    ],
  })
  onTestFinished(async () => {
    await session.close()
    expect(journal.records.slice(0, original.length)).toEqual(original)
    expect(replayTextHistory(journal.records)).toEqual(session.snapshot())
  })
  session.subscribe((n) => notices.push(n))
  async function run(id = 'new', limit = 872000) {
    const name = 'fixture-' + limit
    await session.submit(id, 'KEEP active ' + id, {
      selected: {
        binding: { version: 1, profile: null, model: name, fingerprint: null },
        model: selectedModel(limit),
      },
    })
    return session.settled(id)
  }
  return { run, session, sent, measured, notices }
}

it('uses the actual model on each turn and leaves earlier messages intact on a round trip', async () => {
  const f = await sessionFixture()
  expect((await f.run('wide')).status).toBe('completed')
  await f.run('small', 16000)
  await f.run('again')
  const [wide, small, again] = f.sent
  expect(f.sent).toHaveLength(3)
  expect(wide.historyMessageCount).toBe(24)
  expect(wide.historyWindow).toMatchObject({
    fullyRetained: true,
    completedTurns: 12,
    includedTurns: 12,
    configuredBytes: DEFAULT_HISTORY_BYTES,
  })
  expect(wide.historyWindow.displaced).toBeUndefined()
  expect(wide.historyWindow.selectedBytes).toBe(wide.historyWindow.fullBytes)
  expect(small.historyMessageCount).toBeLessThan(24)
  expect(small.historyWindow.selectedBytes).toBeLessThan(DEFAULT_HISTORY_BYTES)
  expect(again.historyMessageCount).toBe(28)
  expect(again.messages.slice(0, wide.messages.length)).toEqual(wide.messages)
  expect(f.notices.filter((n) => n.type === 'context/window')).toHaveLength(3)
  expect(f.notices.filter((n) => n.type === 'model/size').map((n) => n.preparations)[0]).toBe(2)
})

it.each([
  ['explicit', { bytes: DEFAULT_HISTORY_BYTES }],
  ['opt-out', { adaptive: false }],
  ['unknown', { change: (m) => delete m.inputCeilingTokens }],
  [
    'incomplete',
    {
      change: (m) => {
        m.coverage = 'incomplete'
      },
    },
  ],
  ['unknown estimate', { change: (m) => delete m.estimatedInputTokens }],
])('keeps the original default or explicit history for %s', async (_, options) => {
  const f = await sessionFixture(options)
  await f.run()
  expect(f.measured).toHaveLength(1)
  expect(f.sent[0].historyWindow.budgetBytes).toBe(DEFAULT_HISTORY_BYTES)
})

it('uses just one packet for short history and preserves the current turn unmodified', async () => {
  const f = await sessionFixture({ count: 2, length: 50 })
  await f.run()
  expect(f.measured).toHaveLength(1)
  expect(f.sent[0].messages.at(-1)).toMatchObject({ role: 'user', content: 'KEEP active new' })
})
it('keeps applicable project instructions ahead of expanding a historical prefix', async () => {
  const content = 'REQUIRED PROJECT POLICY '.repeat(455)
  const cap = 120000
  const notices = []
  const guide = projectGuidance({
    workspace: 'fixture',
    kind: 'proposal',
    limit: 32768,
    maxRequestBytes: cap,
    onNotice: (n) => notices.push(n),
    openSource: async () => ({
      kind: 'proposal',
      revision: 'fixture',
      read: async (path) =>
        path === 'AGENTS.md'
          ? { path, version: 's', offset: 0, totalBytes: Buffer.byteLength(content), content }
          : undefined,
    }),
  })
  const f = await sessionFixture({ instructions: guide, count: 4, length: 27700, cap })
  expect((await f.run()).status).toBe('completed')
  expect(f.measured.some((r) => Buffer.byteLength(JSON.stringify(r.messages)) + 500 > cap)).toBe(true)
  expect(notices).toMatchObject([{ mode: 'automatic', files: [{ status: 'loaded', path: 'AGENTS.md' }] }])
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].messages[0].content).toContain('REQUIRED PROJECT POLICY')
  expect(f.sent[0].historyMessageCount).toBeLessThan(9)
  expect(Buffer.byteLength(JSON.stringify(f.sent[0].messages)) + 500).toBeLessThanOrEqual(cap)
})

it('does not introduce retries for a short conversation without expansion', async () => {
  const f = await sessionFixture({
    count: 2,
    length: 140,
    issue(req, emit, rejection) {
      throw rejection
    },
  })
  expect((await f.run()).status).toBe('failed')
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].historyWindow).toBeUndefined()
})
it('retains the fitting minimum if the scaled candidate has no measured HTTP size', async () => {
  const f = await sessionFixture({
    count: 12,
    length: 900,
    cap: 10000,
    change(m, r) {
      if (r.historyMessageCount === 24) m.bodyBytes = 12000
      else if (r.historyMessageCount === 0) m.bodyBytes = 4000
      else delete m.bodyBytes
    },
  })
  const result = await f.run()
  expect(f.measured).toHaveLength(3)
  expect(result.status).toBe('completed')
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].historyMessageCount).toBe(0)
})

it('keeps the wider measured prefix when only the final expansion lacks a wire size', async () => {
  const f = await sessionFixture({
    count: 12,
    length: 70000,
    cap: 1500000,
    change(m, r) {
      if (r.historyMessageCount === 24) delete m.bodyBytes
    },
  })
  expect((await f.run()).status).toBe('completed')
  expect(f.measured).toHaveLength(3)
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].historyWindow.selectedBytes).toBeGreaterThan(DEFAULT_HISTORY_BYTES)
  expect(f.sent[0]).toBe(f.measured[1])
})

it('does not dispatch a prepared retry after a late reasoning update from the original request', async () => {
  let prior
  const f = await sessionFixture({
    issue(req, emit, rejection) {
      prior = req
      throw rejection
    },
    change(m, req) {
      if (req.contextRetry) prior.onReasoningText?.('partial output')
    },
  })
  const result = await f.run()
  expect(f.measured.some((r) => r.contextRetry === 1)).toBe(true)
  expect(result.status).toBe('failed')
  expect(f.sent).toHaveLength(1)
})

it('does not expand into an incompletely measured packet', async () => {
  const f = await sessionFixture({
    change(m, r) {
      if (r.historyMessageCount === 24) m.coverage = 'neutral-only'
    },
  })
  await f.run()
  expect(f.measured.length).toBeGreaterThan(1)
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].historyWindow.budgetBytes).toBe(DEFAULT_HISTORY_BYTES)
})
it('reserves room at a real wire limit and never sends a candidate which lacks a required size', async () => {
  const f = await sessionFixture({ cap: 161000 })
  await f.run()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].historyWindow.selectedBytes).toBeGreaterThan(DEFAULT_HISTORY_BYTES)
  expect(Buffer.byteLength(JSON.stringify(f.sent[0].messages)) + 500).toBeLessThanOrEqual(161000)
  const g = await sessionFixture({ cap: 128 })
  expect((await g.run()).code).toBe('REQUEST_BYTES_EXCEEDED')
  expect(g.sent).toHaveLength(0)
})
it('goes beyond the local starting point without treating a large model as unlimited', async () => {
  const f = await sessionFixture({ count: 48, length: 20000 })
  await f.run('medium', 128000)
  expect(f.measured.length).toBeLessThanOrEqual(6)
  expect(f.sent).toHaveLength(1)
  const history = f.sent[0].historyWindow
  expect(history.selectedBytes).toBeGreaterThan(300000)
  expect(history.previousTurn.retained).toBe('full')
  expect(history.configuredBytes).toBe(DEFAULT_HISTORY_BYTES)
  expect(history.selectedBytes).toBeLessThanOrEqual(history.budgetBytes)
  expect(Math.ceil(Buffer.byteLength(JSON.stringify(f.sent[0].messages)) / 4) + 120).toBeLessThan(128000)
})
it('checks an independent text-only floor when a partial history lacks reset evidence', async () => {
  const f = await sessionFixture({
    change(_, req) {
      if (req.contextRetry && req.historyMessageCount > 0)
        throw Object.assign(Error('Unwitnessed earlier exchange'), {
          code: 'MODEL_ACTIVE_CONTEXT_RESET_UNVERIFIED',
        })
    },
    issue(req, emit, rejection) {
      if (!req.contextRetry) throw rejection
    },
  })
  const result = await f.run()
  const probes = f.measured.filter((r) => r.contextRetry)
  expect(probes[0].historyMessageCount).toBeGreaterThan(0)
  expect(probes.at(-1).historyMessageCount).toBe(0)
  expect(f.sent).toHaveLength(2)
  expect(f.sent[1]).toBe(probes.at(-1))
  expect(f.sent[1].messages).toEqual([f.sent[0].messages.at(-1)])
  expect(f.sent[1].tools.filter((t) => t.name === 'read_history')).toHaveLength(1)
  expect(result.status).toBe('completed')
})

it.skipIf(!process.env.IH_TEXT_MODEL_FIXTURE_GATEWAY).each([
  [
    'gemini',
    async () => {
      const from = createRequire(join(process.env.IH_TEXT_MODEL_FIXTURE_GATEWAY, 'cli/package.json'))
      return (await import(pathToFileURL(from.resolve('@i-harness/llm-gemini')).href)).createGeminiClient
    },
    'gemini-2.5-flash',
    'http://127.0.0.1:1/v1',
  ],
  ['anthropic-messages', async () => createAnthropicClient, 'qa-local', 'http://127.0.0.1:1'],
])(
  'verifies a text-only fallback and a live steer with the %s encoder',
  async (protocol, loadFactory, id, baseUrl) => {
    const blocked = vi.fn(() => {
      throw Error('No network in this test')
    })
    vi.stubGlobal('fetch', blocked)
    onTestFinished(() => vi.unstubAllGlobals())
    const adapter = await loadFactory()
    const config = {
      model: id,
      apiKey: 'fixture',
      baseUrl,
      ...(protocol === 'anthropic-messages' && { fetch: blocked }),
    }
    const client = adapter(config),
      reference = adapter(config)
    const sent = [],
      prepared = []
    const input = completed(12, 16384)
    const previous = 'tool-read'
    const append = (fact) => input.append(input.records.length, fact)
    await append({ type: 'input/admitted', inputId: previous, text: 'inspect your earlier output' })
    const { revision: start } = await append({ type: 'turn/start', inputId: previous })
    const prior = { inputId: previous, start }
    const { revision: request } = await append({
      type: 'tool/request',
      ...prior,
      text: '',
      calls: [{ id: 'old-read', name: 'read_file', argumentsJson: '{"path":"invoice.txt"}' }],
    })
    await append({ type: 'tool/result', ...prior, request, callId: 'old-read', content: 'earlier file' })
    await append({ type: 'turn/end', ...prior, answer: 'Inspected.' })
    const lookup = vi.fn(async (wire) => {
      const { measurement, validation } = await reference.prepare({ ...wire, maxOutputTokens: 512 })
      return { measurement, validation }
    })
    const trigger = Object.assign(Error('Fixture input limit'), {
      code: 'CONTEXT_WINDOW_EXCEEDED',
      httpStatus: 400,
      modelFailure: {
        code: 'CONTEXT_WINDOW_EXCEEDED',
        reason: 'context-limit',
        httpStatus: 400,
        inputTokens: 50001,
        contextLimit: 50000,
        ...(protocol === 'gemini'
          ? { providerCode: 'INVALID_ARGUMENT' }
          : { providerType: 'invalid_request_error' }),
      },
    })
    const model = ihTextModel(
      {
        protocol,
        contextLimits: { contextTokens: 872000 },
        activeContextReset: 'stateless',
        prepareActiveContextReference: lookup,
        stream: blocked,
        async prepare(wire) {
          const candidate = await client.prepare({ ...wire, maxOutputTokens: 512 })
          prepared.push(wire)
          return {
            ...candidate,
            async *stream() {
              sent.push(wire)
              if (sent.length === 1) {
                yield { type: 'error', error: trigger }
                return
              }
              if (sent.length === 2) {
                yield { type: 'text/chunk', text: 'Interim answer.' }
                await session.steer('adjust', 'Use May too.')
              } else yield { type: 'text/chunk', text: 'Updated.' }
              yield { type: 'end' }
            },
          }
        },
      },
      'Use the ledger.',
    )
    const session = await openTextSession(input, model, {
      selectHistory: boundedHistory(undefined, { stablePrefix: true }),
      fitHistoryToModel: true,
    })
    onTestFinished(() => session.close())
    await session.submit('current', 'Find the monthly total.')
    const result = await session.settled('current')
    expect(result).toMatchObject({ status: 'completed', answer: 'Updated.' })
    expect(sent).toHaveLength(3)
    expect(prepared.length).toBeGreaterThan(sent.length)
    expect(sent[0].messages.some((m) => m.role === 'tool')).toBe(true)
    expect(sent[1].messages).toEqual([{ role: 'user', content: 'Find the monthly total.' }])
    expect(sent[2].messages).toEqual([
      ...sent[1].messages,
      { role: 'assistant', content: 'Interim answer.' },
      { role: 'user', content: 'Use May too.' },
    ])
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(blocked).not.toHaveBeenCalled()
    expect(replayTextHistory(input.records)).toEqual(session.snapshot())
  },
  20000,
)

it('recovers at most once before output, measures a smaller first packet and holds the new wire epoch', async () => {
  const f = await sessionFixture({
    issue(req, emit, rejection) {
      if (req.step !== req.start) return
      if (!req.contextRetry) throw rejection
      return { type: 'tools', calls: [{ name: 'inspect', id: 'file', argumentsJson: '{}' }] }
    },
  })
  expect((await f.run()).status).toBe('completed')
  expect(f.sent).toHaveLength(3)
  const [original, retry, after] = f.sent
  expect(retry.contextRetry).toBe(1)
  expect(retry.step).toBe(original.step)
  expect(retry.activeContextEpoch).toBe(1)
  expect(retry.historyMessageCount).toBeLessThan(original.historyMessageCount)
  expect(retry.messages.at(-1)).toEqual(original.messages.at(-1))
  expect(after.activeContextEpoch).toBe(1)
  expect(after.contextRetry).toBeUndefined()
  expect(after.messages.slice(0, retry.messages.length)).toEqual(retry.messages)
  expect(after.messages.at(-1).content).toBe('the answer')
})
it.each([
  'unknown',
  'after-output',
  'reasoning-text',
  'no-reset',
  'unverified',
  'same-size',
  'second-rejection',
])('does not repeat an unsafe or failed context retry for %s', async (reason) => {
  const f = await sessionFixture({
    reset: reason === 'no-reset' ? null : 'request-scope',
    change(m, req) {
      if (reason === 'unverified' && req.contextRetry)
        throw Object.assign(Error('no proof'), { code: 'MODEL_ACTIVE_CONTEXT_RESET_UNVERIFIED' })
      if (reason === 'same-size') {
        m.bodyBytes = 707
        m.estimatedInputTokens = 300
      }
    },
    issue(req, emit, rejection) {
      if (reason === 'unknown') throw Error('raw error')
      if (reason === 'after-output') emit('seen')
      if (reason === 'reasoning-text') req.onReasoningText?.('Partial explanation.')
      throw rejection
    },
  })
  const result = await f.run()
  expect(result.status).toBe('failed')
  expect(f.sent).toHaveLength(reason === 'second-rejection' ? 2 : 1)
  if (reason === 'unverified') expect(result.code).toBe('EXCESS_INPUT')
})
