import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createLegacyModelClientBuilder } from '../src/legacy-model-bridge.mjs'

const reasoning = 'Reasoning only'
const chunks = ['第一行 🧪\r\n', '  unfinished answer  ']
const partialAnswer = chunks.join('')
const frame = (delta, finish_reason = null) =>
  'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'

function provider(mode, requests) {
  if (mode === 'stop') {
    return {
      async generate(request, emit) {
        requests.push(request.messages)
        if (requests.length > 1) {
          emit('Done')
          return { type: 'end' }
        }
        request.onReasoningText(reasoning)
        for (const text of chunks) emit(text)
        if (!request.signal.aborted)
          await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }))
        request.signal.throwIfAborted()
      },
    }
  }
  return createLegacyModelClientBuilder(undefined, {
    async fetch(_url, { body }) {
      requests.push(JSON.parse(body).messages)
      const stream = requests.length === 1
        ? frame({ reasoning_content: reasoning }) + chunks.map(content => frame({ content })).join('') +
          (mode === 'length' ? frame({}, 'length') + 'data: [DONE]\n\n' : '')
        : frame({ content: 'Done' }, 'stop') + 'data: [DONE]\n\n'
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    },
  })({
    name: 'local', displayName: 'Fixture', protocol: 'openai-compatible',
    baseUrl: 'https://mock.invalid', apiKey: 'synthetic',
    retryPolicy: { mode: 'normal', maxRetries: 2 },
  }, 'mock')
}

it.each(['disconnect', 'length', 'stop'])(
  'preserves only a display copy on %s and never dispatches again on reopen',
  async mode => {
    const root = await mkdtempDisposable(join(tmpdir(), 'neo-partial-answer-'))
    onTestFinished(() => root.remove())
    const project = join(root.path, 'project')
    const home = join(root.path, 'home')
    await mkdir(project)
    const requests = [], events = []
    const open = async run => withResource(await localWorkspace(project, { home }), ws =>
      run(ws.location('chat'), ws))
    const send = inputId => open(async location =>
      withResource(await location.writer(inputId !== 'first'), async log => {
        const model = provider(mode, requests)
        const actor = await location.execute(log, model, { onPresentation: event => events.push(event) })
        return withResource(actor, async ({ session }) => {
          session.subscribe(event => {
            events.push(event)
            if (mode === 'stop' && event.type === 'assistant/chunk' && event.text === chunks[1])
              void session.cancel(inputId)
          })
          await session.submit(inputId, 'Question ' + inputId)
          return session.settled(inputId)
        })
      }))

    const status = mode === 'stop' ? 'stopped' : 'failed'
    const result = await send('first')
    expect(result.status).toBe(status)
    expect(result).not.toHaveProperty('answer')
    expect(requests).toHaveLength(1)
    expect(events.filter(e => e.type === 'assistant/chunk').map(e => e.text)).toEqual(chunks)
    const live = events.filter(e => e.type === 'model/presentation').map(e => e.reading)
    expect(live).toMatchObject([{ inputId: 'first', status, partialAnswer, text: reasoning }])
    const facts = events.filter(e => e.type === 'committed').map(e => e.record.fact)
    expect(facts.at(-1).type).toBe('turn/' + status)
    if (mode === 'length') expect(facts.at(-1).code).toBe('MODEL_TRUNCATED')
    if (mode === 'disconnect') expect(facts.at(-1).code).toBe('TRANSPORT')
    expect(JSON.stringify(facts)).not.toContain('unfinished answer')

    await open(async (location, ws) => {
      const saved = await withResource(await location.read(), log => location.display(log, ['first']))
      expect(saved).toEqual(live)
      const meter = await ws.inputMeterReading('chat', { inputId: 'first' })
      expect(meter).not.toHaveProperty('partialAnswer')
      expect(meter).not.toHaveProperty('text')
    })
    expect(requests).toHaveLength(1)
    expect(await send('next')).toMatchObject({ status: 'completed', answer: 'Done' })
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1])).not.toMatch(/unfinished answer|第一行|Reasoning only/u)
  },
  15000,
)
