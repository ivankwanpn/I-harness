import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import { openTextSession } from '@ih-neo/core'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createLegacyModelClientBuilder } from '../src/legacy-model-bridge.mjs'
import { presentModel } from '../src/model-presentation.mjs'

const model = 'gpt-6.3-astra'
const inputId = 'ordinary'
const human = { origin: { kind: 'human' } }
const direction = 'Include the earlier review findings.'
const batches = [7, 6].map((n, i) => Array.from({ length: n }, (_, j) => 'batch-' + i + '-' + j))
const sse = event => 'data: ' + JSON.stringify(event) + '\n\n'
const headers = { 'content-type': 'text/event-stream' }
const call = (id, ids) => ({
  type: 'function_call', id: 'fc_' + id, call_id: id, name: 'run_code', status: 'completed',
  arguments: JSON.stringify({
    code: 'return await Promise.all(' + JSON.stringify(ids) + '.map(id => tools.fixture_read({ id })))',
  }),
})
const answer = text => ({
  type: 'message', role: 'assistant', id: 'msg_answer', status: 'completed',
  content: [{ type: 'output_text', text }],
})
function completed(item, n) {
  return sse({ type: 'response.output_item.done', output_index: 0, item }) +
    sse({ type: 'response.completed', response: {
      id: 'resp_' + n, status: 'completed', output: [item],
      usage: { input_tokens: 100, output_tokens: 3, total_tokens: 103 },
    } })
}

// Keep the third response open under the real subscription decoder and retry
// wrapper. No transport timer, server disconnect or test cleanup can cause
// the next request while the assertions below are running.
async function withStream(visibleText, verify) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-steering-'))
  onTestFinished(() => root.remove())
  const project = join(root.path, 'project')
  await mkdir(project)
  const requests = [], reads = [], notices = []
  const parked = Promise.withResolvers()
  const stale = call('obsolete', ['must-not-run'])
  const partial = visibleText
    ? sse({ type: 'response.output_text.delta', item_id: 'msg_answer', output_index: 0, content_index: 0, delta: visibleText })
    : sse({ type: 'response.output_item.added', output_index: 0, item: {
        ...stale, arguments: '', status: 'in_progress',
      } }) +
      sse({ type: 'response.function_call_arguments.delta', item_id: stale.id, output_index: 0,
        delta: stale.arguments.slice(0, Math.floor(stale.arguments.length / 2)) })
  let stream, transport
  const raw = createLegacyModelClientBuilder(undefined, {
    fetch: async (_, init) => {
      const n = requests.push(JSON.parse(init.body))
      if (n === 3) {
        transport = init.signal
        return new Response(new ReadableStream({
          start(controller) {
            stream = controller
            controller.enqueue(Buffer.from(partial))
          },
        }), { headers })
      }
      const item = n < 3 ? call('batch' + n, batches[n - 1]) : answer('Delivered.')
      return new Response(completed(item, n), { headers })
    },
  })({
    name: 'fixture', displayName: 'Fixture', protocol: 'openai-responses', codexSubscription: true,
    resolveCodexAuth: async () => ({ accountId: 'synthetic', accessToken: 'synthetic' }),
    modelWait: { firstResponseMs: 0, progressMs: 0 },
    retryPolicy: { mode: 'normal', maxRetries: 2 },
  }, model)
  const client = {
    ...raw, protocol: 'openai-responses', billingKind: 'subscription',
    binding: { version: 1, model, profile: 'codex-sub-' + 'c'.repeat(16), fingerprint: 'd'.repeat(64) },
  }
  const pkg = {
    id: 'fixture',
    tools: [{ effect: 'read', concurrencySafe: true, definition: {
      name: 'fixture_read', description: 'Read one fixture item.',
      inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } },
    } }],
    mount: () => ({ execute(_, { id }) {
      reads.push(id)
      return { content: 'receipt:' + id }
    } }),
  }
  await withResource(await localWorkspace(project, {
    home: join(root.path, 'home'), toolPackages: [pkg],
    ptc: { mode: 'registry', maxConcurrentCalls: 10, limits: { maxCalls: 10 }, execution: { timeoutMs: 10000 } },
  }), async ws => {
    const location = ws.location('steering')
    await withResource(await location.writer(false), async log => {
      const options = {
        onModelUsage: e => notices.push(e), onPresentation: e => notices.push(e),
        requestApproval: async () => 'allow',
      }
      await withResource(await location.execute(log, client, options), async actor => {
        const { session } = actor
        session.subscribe(event => {
          if (event.type === 'fault') notices.push(event)
          if (requests.length === 3 && (visibleText ? event.type === 'assistant/chunk'
            : event.type === 'model/activity' && event.phase === 'tool-arguments')) parked.resolve(event)
        })
        await actor.submit(inputId, 'Prepare the report.', client, true, undefined, undefined,
          'ask-changes', undefined, undefined, true, human.origin)
        const done = session.settled(inputId)
        try {
          const event = await Promise.race([parked.promise, done])
          expect(event).toMatchObject({ type: visibleText ? 'assistant/chunk' : 'model/activity', inputId })
          expect(transport.aborted).toBe(false)
          expect(reads.toSorted()).toEqual(batches.flat())
          const initial = requests[2].input.filter(item => item.type === 'function_call_output')
          expect(initial.map(item => item.call_id)).toEqual(['batch1', 'batch2'])
          for (const [index, item] of initial.entries()) expect(JSON.parse(item.output)).toMatchObject({
            status: 'completed', partial: false, value: batches[index].map(id => 'receipt:' + id),
          })
          await verify({ session, requests, transport, done, finish() {
            stream.enqueue(Buffer.from(completed(visibleText ? answer(visibleText) : stale, 3)))
            stream.close()
          } })
          const events = openTextEventHistory(log).page().events
          const facts = events.map(e => e.fact)
          expect(notices.filter(e => e.type === 'fault' || e.type.endsWith('-unconfirmed'))).toEqual([])
          expect(facts.filter(f => f.type === 'turn/start')).toHaveLength(1)
          expect(facts.filter(f => f.type === 'tool/request').flatMap(f => f.calls.map(c => c.id)))
            .toEqual(['batch1', 'batch2'])
          const results = facts.filter(f => f.type === 'tool/result')
          expect(results.map(f => f.callId)).toEqual(['batch1', 'batch2'])
          for (const [i, result] of results.entries()) {
            const batch = JSON.parse(result.content)
            expect(batch).toMatchObject({ status: 'completed', partial: false })
            expect(batch.calls.map(c => c.outcome.kind)).toEqual(batches[i].map(() => 'success'))
          }
          expect(reads.toSorted()).toEqual(batches.flat())
          const steps = events.filter(e => ['turn/start', 'tool/result', 'steer/applied'].includes(e.fact.type))
          expect(notices.filter(e => e.type === 'model/usage').map(e => e.step)).toEqual(steps.map(e => e.revision))
        } finally {
          if (session.input(inputId)?.status === 'started') await session.cancel(inputId)
        }
      })
    })
    // The interrupted sample has its own metering coordinate. Reopening a
    // successful turn must not revive a Stop or a retry prompt for that step.
    await withResource(await location.read(), async log => {
      const stopped = requests.length === 3
      const history = openTextEventHistory(log)
      expect(history.inputs).toMatchObject([{ inputId, status: stopped ? 'stopped' : 'completed' }])
      const readings = await location.display(log, [inputId])
      expect(readings.map(r => r.status)).toEqual(requests.map((_, i) =>
        i === 2 && !visibleText ? 'stopped' : 'completed'))
      expect(readings.filter(r => r.status === 'completed').every(r => !Object.hasOwn(r, 'stream'))).toBe(true)
      if (!visibleText) {
        // This is the last progress callback observed by the local model
        // adapter, not a server timestamp or a count of argument fragments.
        const { phase, at, lastProgress, ...cause } = readings[2].stream
        expect(['tool-arguments', 'receiving']).toContain(phase)
        expect(lastProgress).toEqual({ phase: 'tool-arguments', at: expect.any(Number) })
        expect(at).toBeGreaterThanOrEqual(lastProgress.at)
        expect(cause).toEqual(stopped ? { stopSource: 'operator' } : { redirected: true })
      }
      const stops = history.page().events.filter(e => e.fact.type === 'turn/stopped')
      expect(stops.map(e => e.fact.stopSource)).toEqual(stopped ? ['operator'] : [])
      const retries = notices.filter(e => e.type === 'model/retry-progress').map(e => e.retry)
      expect(retries).toMatchObject(stopped ? [{ phase: 'stopped', retriesUsed: 0, step: readings[2].step }] : [])
      expect(await location.retryProgress(log, inputId)).toEqual(retries.at(-1) ?? null)
      const reported = requests.length - (visibleText ? 0 : 1)
      expect(await location.turnUsage(log, inputId, history.inputs[0].start)).toMatchObject({
        steps: requests.length, attempts: requests.length, reportedAttempts: reported,
        totalReports: reported, totalTokens: 103 * reported,
      })
    })
  })
}

it.each([1, 2])('redirects partial subscription arguments for %i human steer(s) without EOF, replay or retry', async count => {
  await withStream(undefined, async ({ session, requests, transport, done }) => {
    const messages = [direction, 'Use a table.'].slice(0, count)
    await Promise.all(messages.map((text, i) => session.steer('detail-' + i, text, human)))
    await vi.waitFor(() => expect(transport.aborted).toBe(true), { timeout: 3000 })
    expect(await done).toMatchObject({ status: 'completed', answer: 'Delivered.' })
    expect(requests).toHaveLength(4)
    expect(requests[3].input).toEqual([...requests[2].input, ...messages.map(content => ({ role: 'user', content }))])
    for (const [i, text] of messages.entries())
      expect(session.steerState('detail-' + i)).toMatchObject({ status: 'applied', text, inputId })
  })
}, 30000)

it('keeps a real Stop terminal during partial tool arguments and records the attempt without invented usage', async () => {
  await withStream(undefined, async ({ session, requests, transport, done }) => {
    await session.cancel(inputId, 'operator')
    expect(await done).toMatchObject({ status: 'stopped' })
    expect(transport.aborted).toBe(true)
    expect(requests).toHaveLength(3)
  })
}, 30000)

it('lets a visible answer finish and applies two human steers in order on the same turn', async () => {
  const text = 'Already shown.'
  await withStream(text, async ({ session, requests, transport, done, finish }) => {
    await Promise.all([session.steer('detail', direction, human), session.steer('format', 'Use a table.', human)])
    expect(transport.aborted).toBe(false)
    expect(requests).toHaveLength(3)
    finish()
    expect(await done).toMatchObject({ status: 'completed', answer: 'Delivered.' })
    expect(requests).toHaveLength(4)
    expect(requests[3].input.slice(-3)).toEqual([
      { role: 'assistant', content: text }, { role: 'user', content: direction }, { role: 'user', content: 'Use a table.' },
    ])
  })
}, 30000)

it.each([0, 1, 2])('steers after the subscription reply while saving its presentation (%i stale tools, one call left)', async count => {
  const records = [], requests = [], readings = [], executed = []
  const saving = Promise.withResolvers(), release = Promise.withResolvers()
  const read = n => ({ id: 'c' + n, name: 'read_file', args: { path: 'x' + n, offset: null } })
  const client = ihTextModel({
    protocol: 'openai-responses', billingKind: 'subscription',
    async *stream(wire) {
      const n = requests.push(wire)
      if (n === 1) yield { type: 'tool_call', call: read(1) }
      else if (n === 2) {
        for (let i = 0; i < count; i++) yield { type: 'tool_call', call: read(2 + i) }
      } else yield { type: 'text/chunk', text: 'Delivered.' }
      yield { type: 'usage', usage: { inputTokens: 100, inputTokenSemantics: 'includes-cache' } }
      yield { type: 'end' }
    },
  })
  const presented = presentModel(client, {
    async record(row) {
      if (readings.push(row) !== 2) return
      saving.resolve(row)
      await release.promise
    },
  })
  const session = await openTextSession({
    sessionId: 'presentation', supportsToolFacts: true, supportsTurnOrigin: true, supportsSteering: true,
    read: async () => [], subscribe: () => () => {},
    async append(after, fact) {
      if (after !== records.length) throw Error('Unexpected revision')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      records.push(record)
      return record
    },
  }, presented, {
    maxToolCalls: 2, yieldToSteering: { sampling: true, waits: [] },
    tools: [{
      effect: 'read',
      definition: {
        name: 'read_file', description: 'Read a fixture.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['path'],
          properties: { path: { type: 'string' }, offset: { type: 'integer' } } },
      },
      async execute(args) { executed.push(args); return { content: 'First result' } },
    }],
  })
  try {
    await session.submit(inputId, 'Read the fixture.', human)
    const done = session.settled(inputId)
    expect(await Promise.race([saving.promise, done])).toMatchObject({ status: 'completed', step: expect.any(Number) })
    // Null is private to the subscription wire. The tool itself receives no offset.
    expect(requests[1].messages.flatMap(m => m.toolCalls ?? [])).toEqual([read(1)])
    expect(await session.steer('pivot', direction, human)).toMatchObject({ status: 'pending' })
    expect(requests[1].signal.aborted).toBe(false)
    release.resolve()
    expect(await done).toMatchObject({ status: 'completed', answer: 'Delivered.' })
    expect(executed).toEqual([{ path: 'x1' }])
    expect(requests).toHaveLength(3)
    const last = requests[2]
    expect(last.messages.at(-1)).toEqual({ role: 'user', content: direction })
    expect(last.messages.filter(m => m.toolCallId === 'c1')).toMatchObject([{ content: 'First result' }])
    const replayed = last.messages.flatMap(m => m.toolCalls ?? [])
    if (count) {
      expect(replayed).toEqual(Array.from({ length: count + 1 }, (_, i) => read(i + 1)))
    } else {
      // A clean end starts a new exchange. Its previous tool and result
      // must remain paired, without reusing the retired private handle.
      expect(replayed).toMatchObject([{ id: 'c1', name: 'read_file', args: { path: 'x1' } }])
      expect(records.find(r => r.fact.type === 'steer/applied')?.fact).toMatchObject({ priorAnswer: '' })
    }
    expect(last.tools.map(t => t.name)).toEqual(['read_file'])
    expect(records.filter(r => r.fact.type === 'tool/result').map(({ fact }) => [fact.callId, fact.errorCode]))
      .toEqual([['c1', undefined], ...Array.from({ length: count }, (_, i) => ['c' + (i + 2), 'TOOL_CANCELLED_BEFORE_DISPATCH'])])
    expect(session.steerState('pivot')).toMatchObject({ status: 'applied', inputId })
    expect(readings.map(r => r.status)).toEqual(['completed', 'completed', 'completed'])
  } finally {
    release.resolve()
    await session.close()
  }
})
