import { mkdtempDisposable, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as storage from '@ih-neo/session-commit-log'
import { goalRoundInputId } from '@ih-neo/session-goal'
import { localWorkspace, selectModel, withResource } from '@ih-neo/local-session'
import { createLegacyModelClientBuilder } from '../src/legacy-model-bridge.mjs'
import { setModelRuntimeFactoryForTest } from '../src/model-runtime-host.mjs'
import { retryJournal } from '../src/retry-progress.mjs'
import { goalV3RoundInputId, goalV3RunJournal } from '../src/goal-v3-coordinator.mjs'

const sessionId = 'stream-recovery'
const inputId = 'first'
const task = 'Read the test file'
const frame = (delta, finish_reason = null) =>
  'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
const sse = text => new Response(text, { headers: { 'content-type': 'text/event-stream' } })
const success = () => sse(frame({ content: 'Only answer' }, 'stop') + 'data: [DONE]\n\n')
const http = (status, seconds) => new Response(JSON.stringify({ error: { message: 'fixture' } }), {
  status, headers: { 'content-type': 'application/json', ...(seconds && { 'retry-after': String(seconds) }) },
})
const tool = (index, args) => ({
  index, type: 'function', id: 'call-' + index, function: { name: 'read_file', arguments: args },
})

async function fixture(reply, { limit = 2, delay = 5, subscription = false } = {}) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-model-backoff-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  const home = join(root.path, 'home')
  await mkdir(project)
  const calls = [], notices = [], records = []
  const raw = createLegacyModelClientBuilder(undefined, {
    fetch: async (_, init) => { calls.push(Date.now()); return reply(calls.length, init.signal) },
  })({
    name: 'local', displayName: 'Fixture',
    ...(subscription ? {
      protocol: 'openai-responses', codexSubscription: true,
      resolveCodexAuth: async () => ({ accountId: 'fixture', accessToken: 'fixture' }),
    } : { protocol: 'openai-compatible', baseUrl: 'https://mock.invalid', apiKey: 'not-a-real-key' }),
    modelWait: { firstResponseMs: 5000, progressMs: 5000 },
    retryPolicy: { mode: 'normal', maxRetries: limit,
      backoff: { initialDelayMs: delay, maxDelayMs: delay, jitterRatio: 0 } },
  }, subscription ? 'gpt-6.3-astra' : 'mock')
  const client = subscription ? { ...raw, protocol: 'openai-responses', billingKind: 'subscription' } : raw
  const open = async run => withResource(await localWorkspace(project, { home }), async ws =>
    run(ws.location(sessionId), ws))
  async function execute({ listen, selection, ...options } = {}, id = inputId, text = task) {
    return open(async (loc, ws) => withResource(await loc.writer(id !== inputId), async log =>
      withResource(await loc.execute(log, selection ? await selectModel(ws.load, selection) : client, {
        onModelUsage: e => notices.push(e), ...options,
      }), async actor => {
        actor.session.subscribe(event => {
          records.push(event)
          listen?.(event, actor.session)
        })
        await actor.submit(id, text, undefined, true, undefined, undefined, 'ask-all')
        return actor.session.settled(id)
      })))
  }
  const read = () => open(async loc => withResource(await loc.read(), log => loc.retryProgress(log, inputId)))
  const progress = () => notices.filter(e => e.type === 'model/retry-progress').map(e => e.retry)
  return { open, execute, read, calls, notices, records, progress, client }
}

it('keeps attached aside retry receipts separate from a live main turn with the same ID', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await fixture(async n => {
    if (n === 1 || n === 3) return http(503)
    if (n === 2) { entered.resolve(); await release.promise }
    return success()
  })
  let recovered
  await f.open(async loc => withResource(await loc.writer(false), async log =>
    withResource(await loc.execute(log, f.client, { onModelUsage: event => f.notices.push(event) }), async actor => {
      await actor.submit(inputId, task)
      try {
        await entered.promise
        const main = await loc.retryProgress(log)
        expect(main).toMatchObject({ inputId, phase: 'attempting', retriesUsed: 1 })
        const question = await actor.session.aside(inputId, 'Private question')
        await vi.waitFor(() => expect(actor.session.asideState(inputId)?.status).toBe('completed'))
        expect(f.calls).toHaveLength(4)
        const side = f.notices.filter(e => e.type === 'model/aside-retry-progress').map(e => e.retry)
        expect(side.map(r => [r.phase, r.retriesUsed])).toEqual([['waiting', 0], ['attempting', 1], ['recovered', 1]])
        for (const retry of side) expect(retry).toMatchObject({
          inputId, start: question.admitted, step: question.admitted, code: 'SERVER', httpStatus: 503, maxRetries: 2,
        })
        expect(side[0].nextAttemptAt).toEqual(expect.any(Number))
        expect(JSON.stringify(side)).not.toContain('Private question')
        recovered = side[2]
        expect(await loc.retryProgress(log)).toEqual(main)
        expect(await loc.retryProgress(log, inputId, question.admitted)).toBeNull()
        expect(await loc.asideRetries(log)).toEqual([recovered])
        expect(f.progress()).toHaveLength(2)
      } finally { release.resolve() }
      expect((await actor.session.settled(inputId)).status).toBe('completed')
    })))
  for (let i = 0; i < 2; i++) await f.open(async loc => withResource(await loc.read(), async log => {
    expect(await loc.asideRetries(log)).toEqual([recovered])
    expect(await loc.retryProgress(log)).toEqual(f.progress().at(-1))
  }))
  expect(f.calls).toHaveLength(4)
}, 20000)

it('stops only the selected attached aside at retry wait and leaves unrelated replies untouched', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), waiting = Promise.withResolvers()
  const f = await fixture(async n => {
    if (n === 1) { entered.resolve(); await release.promise }
    if (n === 2) return http(503)
    if (n === 3) return http(401)
    return success()
  }, { delay: 1000 })
  await f.open(async loc => withResource(await loc.writer(false), async log =>
    withResource(await loc.execute(log, f.client, { onModelUsage: event => f.notices.push(event) }), async actor => {
      actor.session.subscribe(event => {
        if (event.type === 'aside/preview' && event.phase === 'retry-wait') waiting.resolve()
      })
      await actor.submit(inputId, task)
      try {
        await entered.promise
        const aside = await actor.aside('selected', 'Status?', f.client)
        await waiting.promise
        expect((await actor.session.cancelAside('selected')).status).toBe('stopped')
        await actor.session.aside('unauthorized', 'Other question')
        await vi.waitFor(() => expect(actor.session.asideState('unauthorized')?.status).toBe('failed'))
        await actor.session.aside('normal', 'Another question')
        await vi.waitFor(() => expect(actor.session.asideState('normal')?.status).toBe('completed'))
        expect(f.calls).toHaveLength(4)
        expect(f.notices.filter(e => e.type === 'model/aside-retry-progress').map(e => e.retry.phase))
          .toEqual(['waiting', 'stopped'])
        expect(await loc.asideRetries(log)).toMatchObject([{
          inputId: 'selected', start: aside.admitted, step: aside.admitted, phase: 'stopped', stopped: true, retriesUsed: 0,
        }])
        expect(await loc.retryProgress(log)).toBeNull()
        expect(actor.session.input(inputId).status).toBe('started')
      } finally { release.resolve() }
      expect((await actor.session.settled(inputId)).status).toBe('completed')
    })))
}, 20000)

it('projects all interrupted aside waits from one passive journal read without granting a main retry', async () => {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-aside-retry-'))
  onTestFinished(() => root.remove())
  const open = source => retryJournal(source, join(root.path, 'usage'), root.path, sessionId, 'b'.repeat(64))
  const owner = open(storage).owner(() => null, undefined, {
    aside: asideId => ({ asideId, admitted: asideId === 'x' ? 3 : 5, status: 'asking' }),
  })
  const write = (id, start, used) => owner.observe({
    sessionId, purpose: 'aside', inputId: id, start, step: start,
  }, {
    phase: 'waiting', retriesUsed: used, retry: { maxRetries: 2, nextAttemptAt: Date.now() + 1000, code: 'SERVER' },
  })
  await write('x', 3, 0)
  await write('y', 5, 0)
  await write('x', 3, 1)
  await expect(write('y', 3, 1)).rejects.toMatchObject({ code: 'MODEL_RETRY_UNCONFIRMED' })
  const reads = []
  const cold = open({ ...storage, openCommitLog(options, mode) {
    reads.push(mode)
    return storage.openCommitLog(options, mode)
  } })
  expect((await cold.asideRetries()).map(r => [r.inputId, r.start, r.retriesUsed]))
    .toEqual([['x', 3, 1], ['y', 5, 0]])
  expect(reads).toEqual(['read'])
  expect(await cold.read()).toBeNull()
  const main = cold.owner(id => ({ inputId: id, start: 3 }))
  await expect(main.reserve({ sessionId, inputId: 'x', start: 3, step: 3, purpose: 'turn', attempt: 1 }))
    .resolves.toBeUndefined()
  expect(reads.every(mode => mode === 'read')).toBe(true)
})

it.each([
  ['text', { content: 'Partial answer' }],
  ['reasoning', { reasoning_content: 'Partial reasoning' }],
  ['partial tool arguments', { tool_calls: [tool(0, '{"path":')] }],
  ['valid A plus partial B', { tool_calls: [tool(0, '{"path":"a"}'), tool(1, '{"path":')] }],
])('does not retry a disconnected stream after %s', async (_label, delta) => {
  const f = await fixture(n => n === 1 ? sse(frame(delta)) : success())
  const result = await f.execute()
  expect(f.calls).toHaveLength(1)
  expect(result.status).toBe('failed')
  expect(await f.read()).toMatchObject({ phase: 'failed', code: 'TRANSPORT', retriesUsed: 0, maxRetries: 2 })
  expect(f.records.filter(e => e.record?.fact.type === 'tool/request')).toHaveLength(0)
  expect(f.records.filter(e => e.type === 'assistant/chunk').map(e => e.text)).toEqual(delta.content ? [delta.content] : [])
}, 15000)

it.each([false, true])('leaves uncommitted subscription tool calls unissued (complete A: %s)', async completeA => {
  const entry = i => ({
    type: 'function_call', id: 'fc_' + i, call_id: 'call_' + i, name: 'read_file',
    arguments: '', status: 'in_progress',
  })
  const index = completeA ? 1 : 0
  const events = [
    ...(completeA ? [{
      type: 'response.output_item.done', output_index: 0,
      item: { ...entry(0), arguments: '{"path":"file"}', status: 'completed' },
    }] : []),
    { type: 'response.output_item.added', output_index: index, item: entry(index) },
    { type: 'response.function_call_arguments.delta', output_index: index, item_id: entry(index).id, delta: '{"path":' },
  ]
  const f = await fixture(() => sse(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('')), {
    subscription: true,
  })
  const approvals = []
  expect((await f.execute({ requestApproval: async call => { approvals.push(call); return 'deny' } })).status).toBe('failed')
  expect(f.calls).toHaveLength(1)
  expect(f.records.some(e => e.type === 'model/activity' && e.phase === 'tool-arguments')).toBe(true)
  expect(f.records.filter(e => e.record?.fact.type === 'tool/request')).toHaveLength(0)
  expect(approvals).toHaveLength(0)
}, 15000)

it.each(['pending', 'effect-unknown'])('does not reissue A or its sibling after a committed batch (%s)', async stage => {
  const calls = [0, 1].map(index => ({
    ...tool(index, '{}'), function: { name: 'fixture_write', arguments: '{}' },
  }))
  const f = await fixture(() => sse(frame({ tool_calls: calls }, 'tool_calls') + 'data: [DONE]\n\n'))
  const approvals = [], effects = []
  let session
  const options = {
    operatorTools: () => [{
      definition: { name: 'fixture_write', description: 'Mock operation', inputSchema: { type: 'object' } },
      effect: 'write',
      async execute(_, ctx) { effects.push(ctx.callId); throw Error('reply lost') },
    }],
    async requestApproval(call) {
      approvals.push(call.id)
      if (stage === 'pending') void session.cancel(inputId)
      return 'allow'
    },
  }
  const result = f.execute({ ...options, listen: (_, active) => { session = active } })
  if (stage === 'pending') expect((await result).status).toBe('stopped')
  else await expect(result).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
  const cold = () => f.open(async loc => withResource(await loc.writer(true), async log =>
    withResource(await loc.execute(log, f.client, options), async actor => actor.session.unconfirmedTurn)))
  expect(await cold()).toBe(stage === 'pending' ? undefined : inputId)
  expect(await cold()).toBe(stage === 'pending' ? undefined : inputId)
  expect(f.records.filter(e => e.record?.fact.type === 'tool/request')).toHaveLength(1)
  expect(approvals).toEqual(['call-0'])
  expect(effects).toEqual(stage === 'pending' ? [] : ['call-0'])
  expect(f.calls).toHaveLength(1)
}, 15000)

it.each([[401, 0, 1], [429, 61, 1], [503, 0, 3]])(
  'bounds HTTP %s with a server wait of %s seconds at %s calls',
  async (status, seconds, count) => {
    const f = await fixture(() => http(status, seconds))
    expect((await f.execute()).status).toBe('failed')
    expect(f.calls).toHaveLength(count)
    const retry = await f.read()
    expect(retry).toMatchObject({
      inputId, phase: 'failed', httpStatus: status, stopped: false, maxRetries: 2, retriesUsed: count - 1,
    })
    if (seconds) expect(retry.nextAttemptAt).toBeGreaterThanOrEqual(f.calls[0] + 61000)
    expect(await f.read()).toEqual(retry)
    expect(f.calls).toHaveLength(count)
  }, 15000,
)

it('waits for a short Retry-After, issues exactly once more and reports one answer', async () => {
  const f = await fixture(n => n === 1 ? http(429, 1) : success())
  expect((await f.execute()).status).toBe('completed')
  const [waiting, attempting, recovered] = f.progress()
  expect(waiting).toMatchObject({ phase: 'waiting', code: 'RATE_LIMIT', retriesUsed: 0, maxRetries: 2 })
  expect(attempting).toMatchObject({ phase: 'attempting', retriesUsed: 1, maxRetries: 2 })
  expect(recovered).toMatchObject({ phase: 'recovered', retriesUsed: 1, nextAttemptAt: null })
  expect(await f.read()).toEqual(recovered)
  expect(f.calls).toHaveLength(2)
  expect(f.calls[1]).toBeGreaterThanOrEqual(waiting.nextAttemptAt)
  expect(f.records.filter(e => e.type === 'assistant/chunk').map(e => e.text)).toEqual(['Only answer'])
}, 15000)

it('cancels an in-flight request before any response and never starts a timer', async () => {
  let session
  const f = await fixture(async (_, signal) => {
    void session.cancel(inputId)
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    signal.throwIfAborted()
  })
  expect((await f.execute({ listen: (_, active) => { session = active } })).status).toBe('stopped')
  expect(f.progress().map(row => row.phase)).toEqual(['stopped'])
  expect(await f.read()).toMatchObject({ phase: 'stopped', retriesUsed: 0, stopped: true, nextAttemptAt: null })
  expect(f.calls).toHaveLength(1)
}, 15000)

it('recovers a disconnect before first output with one request per physical attempt', async () => {
  const f = await fixture(n => n === 1 ? sse(frame({ role: 'assistant' })) : success())
  expect((await f.execute()).status).toBe('completed')
  expect(f.calls).toHaveLength(2)
  expect(f.progress().map(row => row.phase)).toEqual(['waiting', 'attempting', 'recovered'])
}, 15000)

function namedRoute(client, change, waiting) {
  const selection = { profile: 'local', model: 'mock' }
  const directory = vi.fn(async () => [{
    id: 'local', configured: true, models: [{ id: waiting() && change === 'removed' ? 'other' : 'mock' }],
  }])
  const restore = setModelRuntimeFactoryForTest(async () => ({
    directory,
    resolveModel: async () => ({ status: 'ready', binding: {
      providerId: 'local', modelId: 'mock', protocol: 'openai-compatible', client,
      contextMetadata: {
        identityCoverage: 'complete',
        bindingConfigFingerprint: (waiting() && change === 'changed' ? 'b' : 'a').repeat(64),
      },
    } }),
  }))
  onTestFinished(restore)
  return { selection, directory }
}

it.each(['removed', 'changed', 'unchanged'])('rechecks the named model after waiting (%s)', async change => {
  const f = await fixture(n => n === 1 ? http(503) : success())
  let waiting = false
  const { selection } = namedRoute(f.client, change, () => waiting)
  const result = await f.execute({
    selection,
    listen(event) {
      if (event.type === 'model/activity' && event.phase === 'retry-wait') waiting = true
    },
  })
  expect(waiting).toBe(true)
  const same = change === 'unchanged'
  expect(result.status).toBe(same ? 'completed' : 'failed')
  expect(f.calls).toHaveLength(same ? 2 : 1)
  expect(await f.read()).toMatchObject({ phase: same ? 'recovered' : 'stopped', retriesUsed: same ? 1 : 0 })
}, 15000)

it.each(['removed', 'changed', 'unchanged', 'no retry'])(
  'rechecks only the named aside after waiting, even with a matching main input ID (%s)',
  async change => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const retried = change === 'unchanged'
    const f = await fixture(async n => {
      if (n === 1) { entered.resolve(); await release.promise }
      if (n === 2 && change !== 'no retry') return http(503)
      return success()
    })
    let waiting = false
    const { selection, directory } = namedRoute(f.client, change, () => waiting)
    const authorizeEffect = vi.fn(() => true)
    await f.open(async (loc, ws) => withResource(await loc.writer(false), async log =>
      withResource(await loc.execute(log, f.client, { authorizeEffect }), async actor => {
        actor.session.subscribe(event => {
          if (event.type === 'aside/preview' && event.phase === 'retry-wait') waiting = true
        })
        await actor.submit(inputId, task)
        try {
          await entered.promise
          // The main input's grant and progress are unrelated to this question.
          authorizeEffect.mockClear().mockReturnValue(false)
          const selected = await selectModel(ws.load, selection)
          directory.mockClear()
          const aside = await actor.aside(inputId, 'Side question', selected)
          await vi.waitFor(() => expect(actor.session.asideState(inputId).status).not.toBe('asking'), { timeout: 3000 })
          expect(waiting).toBe(change !== 'no retry')
          expect(f.calls).toHaveLength(retried ? 3 : 2)
          expect(directory).toHaveBeenCalledTimes(waiting ? 1 : 0)
          expect(authorizeEffect).not.toHaveBeenCalled()
          expect(actor.session.input(inputId).status).toBe('started')
          expect(await loc.retryProgress(log, inputId)).toBeNull()
          expect(actor.session.asideState(inputId).status).toBe(retried || !waiting ? 'completed' : 'failed')
          expect(await loc.asideRetries(log)).toMatchObject(waiting ? [{
            inputId, start: aside.admitted, step: aside.admitted, phase: retried ? 'recovered' : 'stopped',
            retriesUsed: retried ? 1 : 0,
          }] : [])
        } finally { release.resolve() }
        expect((await actor.session.settled(inputId)).status).toBe('completed')
      })))
  }, 20000,
)

it.each(['cancel', 'revoke', 'revoke-at-reserve'])(
  'persists %s at the retry boundary without dispatching again',
  async mode => {
    const f = await fixture(n => n === 1 ? http(503) : success(), { delay: 500 })
    let waiting = false, checked = 0
    const result = await f.execute({
      authorizeEffect(id, kind) {
        if (id !== inputId || kind !== 'model') throw Error('unexpected effect')
        if (!waiting || mode === 'cancel') return true
        checked++
        return mode === 'revoke-at-reserve' && checked === 1
      },
      listen(event, session) {
        if (event.type !== 'model/activity' || event.phase !== 'retry-wait') return
        waiting = true
        if (mode === 'cancel') void session.cancel(inputId)
      },
    })
    expect(waiting).toBe(true)
    expect(result.status).toBe(mode === 'cancel' ? 'stopped' : 'failed')
    const stopped = await f.read()
    expect(stopped).toMatchObject({ phase: 'stopped', stopped: true, maxRetries: 2, retriesUsed: 0 })
    expect(stopped.nextAttemptAt).toEqual(f.progress()[0].nextAttemptAt)
    expect(await f.read()).toEqual(stopped)
    expect(f.calls).toHaveLength(1)
    if (mode === 'revoke-at-reserve') expect(checked).toBe(2)
  }, 15000,
)

it('binds waits to the original work across admissions without conflating identical human messages', async () => {
  const home = await mkdtempDisposable(join(tmpdir(), 'neo-retry-owner-'))
  onTestFinished(() => home.remove())
  const open = () => retryJournal(storage, join(home.path, 'usage'), home.path, sessionId, 'c'.repeat(64))
  const input = id => ({
    inputId: id, text: task, start: id === 'a' ? 2 : 7,
    origin: id.startsWith('human') ? { kind: 'human' } : { kind: 'goal', goalId: id === 'b' ? 'B' : 'A' },
  })
  const step = id => ({
    sessionId, inputId: id, purpose: 'turn', start: input(id).start, step: input(id).start, attempt: 1,
  })
  const waiting = {
    phase: 'waiting', retriesUsed: 1,
    retry: { maxRetries: 2, nextAttemptAt: Date.now() + 60000, code: 'SERVER', details: 'sensitive' },
  }
  const active = open().owner(input)
  await active.observe(step('a'), waiting)
  await active.observe(step('human1'), waiting)
  const cold = open().owner(input)
  await expect(cold.reserve(step('a'))).rejects.toMatchObject({ code: 'MODEL_RETRY_UNCONFIRMED' })
  await expect(cold.reserve(step('a-new'))).rejects.toMatchObject({ code: 'MODEL_RETRY_UNCONFIRMED' })
  await expect(cold.reserve(step('b'))).resolves.toBeUndefined()
  const refusal = { phase: 'failed', retriesUsed: 0, maxRetries: 2,
    failure: { code: 'RATE_LIMIT', httpStatus: 429, retryAfterAt: Date.now() + 61000 } }
  await active.observe(step('b'), refusal)
  expect(await open().pendingGoal('B')).toMatchObject({ phase: 'failed', nextAttemptAt: refusal.failure.retryAfterAt })
  await active.observe(step('b'), { ...refusal, failure: { ...refusal.failure, retryAfterAt: Date.now() - 1 } })
  expect(await open().pendingGoal('B')).toBeNull()
  await expect(cold.reserve(step('human2'))).resolves.toBeUndefined()
  const original = await open().read('a', 2)
  expect(original).toMatchObject({ phase: 'waiting', retriesUsed: 1, maxRetries: 2 })
  expect(JSON.stringify(original)).not.toContain('sensitive')
  expect(await open().read('a', 7)).toBeNull()
  await active.observe(step('a'), { ...waiting, phase: 'attempting', retriesUsed: 2,
    retry: { ...waiting.retry, nextAttemptAt: Date.now() - 1 } })
  await expect(open().owner(input).reserve(step('a-new'))).rejects.toMatchObject({ code: 'MODEL_RETRY_UNCONFIRMED' })
  expect(await open().read('a')).toMatchObject({ phase: 'attempting', retriesUsed: 2 })
})

it.each([
  ['successful', 1], ['unavailable', 1], ['not due', 0], ['ambiguous', 0], ['changed route', 0],
  ['exhausted', 0], ['authorization revoked', 0], ['revoke after claim', 0], ['one further retry', 2],
])('honours a saved retry after a cold explicit Goal resume (%s)', async (scenario, expected) => {
  const f = await fixture(n => scenario === 'unavailable' || (scenario === 'one further retry' && n === 1)
    ? http(503) : success(), { limit: 5 })
  const binding = { version: 1, profile: null, model: 'mock', fingerprint: 'a'.repeat(64) }
  const origin = { kind: 'goal', goalId: 'a', revision: 1, round: 1 }
  const deadline = Date.now() + (scenario === 'not due' ? 60000 : -1000)
  let birth, previous, next
  await f.open(async (loc, ws) => withResource(await loc.writer(false), async log => {
    birth = log.records()[0].digest
    previous = goalV3RoundInputId({ sessionId, birth, ...origin })
    const store = await ws.goalV3(sessionId, birth)
    const { goal } = await store.apply({
      type: 'create', commandId: 'a', objective: task, expected: null, actor: 'user',
    })
    await store.apply({ type: 'admit-round', commandId: 'admit', expected: goal.ref, actor: 'host' })
    for (const neoTextFact of [
      { type: 'input/admitted', inputId: previous, origin, text: task, binding },
      { type: 'turn/start', inputId: previous },
      { type: 'turn/interrupted', inputId: previous, start: 2 },
    ]) await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
    await store.apply({ type: 'close-round', commandId: 'close', expected: goal.ref, actor: 'host' })
    const workspace = basename(ws.root)
    const ledger = goalV3RunJournal(ws.storage, join(ws.stateRoot, 'goal-v3-runs', workspace, ws.directoryId),
      sessionId, birth, undefined, { stateRoot: ws.stateRoot })
    await ledger.update(() => ({
      sessionId, birth, goalId: 'a', revision: 1, runId: 'original', activationCommandId: 'a', current: null,
      rounds: [{ inputId: previous, revision: 1, round: 1, status: 'interrupted', closedAt: Date.now() }],
    }))
    const retry = retryJournal(ws.storage, join(ws.stateRoot, 'usage', workspace, ws.directoryId), ws.stateRoot, sessionId, birth)
    await retry.owner(() => ({ inputId: previous, start: 2, origin, binding })).observe({
      sessionId, inputId: previous, start: 2, step: 2,
    }, {
      phase: scenario === 'ambiguous' ? 'attempting' : 'waiting',
      retriesUsed: scenario === 'exhausted' ? 2 : scenario === 'one further retry' ? 0 : 1,
      retry: { code: 'SERVER', maxRetries: 2, nextAttemptAt: deadline, httpStatus: 503 },
    })
  }))
  for (let count = 0; count < 2; count++)
    await f.open(async loc => withResource(await loc.read(), async log => {
      const saved = await loc.retryProgress(log, previous)
      expect(saved).toMatchObject({ maxRetries: 2, nextAttemptAt: deadline })
      expect(await loc.pendingGoalRetry(log, 'a')).toEqual(saved)
      expect(await loc.pendingGoalRetry(log, 'other')).toBeNull()
    }))
  expect(f.calls).toHaveLength(0)
  await f.open(async (loc, ws) => withResource(await loc.writer(true), async log => {
    let actor, active, checks = 0
    const store = await ws.goalV3(sessionId, birth)
    const { goal } = await store.apply({ type: 'resume', commandId: 'resume', actor: 'user', expected: (await store.read()).ref })
    const host = {
      captureAnchor: () => null, captureControlAnchor: () => ({ anchor: {} }),
      async submit(dispatch) {
        active = dispatch
        next = dispatch.inputId
        await actor.submit(next, dispatch.text)
      },
      turn: id => actor.session.input(id) ?? { status: 'absent' },
      idle: () => !active, pendingHuman: () => false, cancel: () => {},
    }
    const coordinator = await ws.goalV3Coordinator(sessionId, birth, { host })
    actor = await loc.execute(log, {
      ...f.client, protocol: 'openai-compatible',
      binding: scenario === 'changed route' ? { ...binding, fingerprint: 'b'.repeat(64) } : binding,
    }, {
      goalV3Coordinator: coordinator,
      authorizeEffect: (id, kind) => id === next &&
        !(scenario === 'revoke after claim' && f.progress().length) &&
        !(scenario === 'authorization revoked' && kind === 'model' && ++checks > 1) && active.authorize(kind),
      onModelUsage: event => f.notices.push(event),
    })
    try {
      const instruction = { sessionId, action: 'resume', commandId: 'resume', goalId: 'a', revision: goal.ref.revision }
      expect(await coordinator.armFromControl(instruction)).toBe(true)
      await coordinator.wake()
      expect(next).toBeTruthy()
      const result = await actor.session.settled(next)
      expect(f.calls).toHaveLength(expected)
      expect(result.status).toBe(expected && scenario !== 'unavailable' ? 'completed' : 'failed')
      if (scenario === 'revoke after claim') {
        expect(f.progress().map(row => row.phase)).toEqual(['attempting', 'stopped'])
        expect(await loc.retryProgress(log, next)).toMatchObject({ stopped: true, retriesUsed: 1, maxRetries: 2 })
        expect(await loc.pendingGoalRetry(log, 'a')).toMatchObject({ inputId: next, stopped: true, unsent: true })
      }
      if (expected) {
        expect(await loc.pendingGoalRetry(log, 'a')).toBeNull()
        expect(f.calls[0]).toBeGreaterThanOrEqual(deadline)
        expect(await loc.retryProgress(log, next)).toMatchObject({
          phase: scenario === 'unavailable' ? 'failed' : 'recovered', retriesUsed: 2, maxRetries: 2,
        })
        const usage = await loc.turnUsage(log, next, result.start)
        expect(usage.attempts).toBe(expected)
        if (expected === 2) {
          const [first, wait, second, recovered] = f.progress()
          expect([first, wait, second, recovered].map(r => [r.phase, r.retriesUsed, r.maxRetries])).toEqual([
            ['attempting', 1, 2], ['waiting', 1, 2], ['attempting', 2, 2], ['recovered', 2, 2],
          ])
          expect(f.calls[1]).toBeGreaterThanOrEqual(wait.nextAttemptAt)
        }
      }
      await coordinator.armFromControl(instruction)
      await coordinator.wake()
      expect(f.calls).toHaveLength(expected)
    } finally {
      await coordinator.close()
      await actor.close()
    }
  }))
}, 20000)

it('a later legacy resume consumes one wait exclusively, never on automatic rounds or a live predecessor', async () => {
  const home = await mkdtempDisposable(join(tmpdir(), 'neo-retry-legacy-'))
  onTestFinished(() => home.remove())
  const birth = 'e'.repeat(64), goalId = 'legacy', runId = 'run'
  const open = () => retryJournal(storage, join(home.path, 'usage'), home.path, sessionId, birth)
  const binding = { version: 1, profile: 'local', model: 'mock', fingerprint: 'a'.repeat(64) }
  const input = round => ({
    inputId: goalRoundInputId({ birth, goalId, runId, round }),
    start: round * 2, origin: { kind: 'goal', goalId, revision: 1, round }, status: 'started', binding,
  })
  const first = input(1), next = input(2)
  const current = { sessionId, inputId: next.inputId, purpose: 'turn', start: next.start, step: next.start, attempt: 1 }
  const operations = new Map([[runId, { runId, request: { resume: null } }]])
  const legacy = active => ({
    permit: { inputId: active.inputId, signal: new AbortController().signal },
    data: {
      operations, state: { runId, goalId, current: active.inputId },
      rounds: new Map([[first.inputId, { runId }], [next.inputId, { runId }]]),
    },
  })
  const inputs = id => id === first.inputId ? first : next
  const cold = () => open().owner(inputs, undefined, { legacy: () => legacy(next) })
  await open().owner(inputs, undefined, { legacy: () => legacy(first) }).observe(
    { sessionId, inputId: first.inputId, start: first.start },
    { phase: 'waiting', retriesUsed: 1, retry: { code: 'SERVER', nextAttemptAt: Date.now() - 1, maxRetries: 2 } },
  )
  first.status = 'interrupted'
  await expect(cold().reserve(current, binding)).rejects.toMatchObject({ code: 'MODEL_RETRY_UNCONFIRMED' })
  operations.set('continue', { runId, request: { resume: { runId, version: 4 } } })
  first.status = 'started'
  await expect(cold().reserve(current, binding)).rejects.toMatchObject({ code: 'MODEL_RETRY_UNCONFIRMED' })
  first.status = 'interrupted'
  const [a, b] = await Promise.all([cold().reserve(current, binding), cold().reserve(current, binding)])
  const outcomes = await Promise.allSettled([a(), b()])
  expect(outcomes.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected'])
  expect(await open().read()).toMatchObject({ phase: 'attempting', inputId: next.inputId, retriesUsed: 2, maxRetries: 2 })
  await expect(cold().reserve(current, binding)).rejects.toMatchObject({ code: 'MODEL_RETRY_UNCONFIRMED' })
})
