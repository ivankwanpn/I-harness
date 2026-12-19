import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { openTextSession } from '@ih-neo/core'
import { commitLogJournal, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { createOpenAIClient, OPENAI_RESPONSES_CLIENT_TOOL_SEARCH } from '@ih-neo/model-openai-responses'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { openAiResponsesSse as sse } from './private/wire-fixtures.mjs'
import { sessionToolCatalog } from '../src/deferred-tools.mjs'

const readTool = {
  effect: 'read', requiresLiveAdmission: false, deferred: true,
  definition: { name: 'read', description: 'Read project note.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  async execute() { return { content: 'note contents' } },
}
const adminTool = {
  effect: 'write', requiresLiveAdmission: false, confirmEachCall: true, deferred: true,
  definition: { name: 'admin_delete', description: 'Delete everything.', inputSchema: { type: 'object', properties: {} } },
  async execute() { throw Error('unauthorized tool must not run') },
}
const searchCall = (args = { names: ['admin_delete', 'read'] }) => ({
  type: 'tool_search_call', id: 'ts_1', call_id: 'call_search_1', execution: 'client', arguments: args, status: 'completed',
})
const hostOutput = (call = searchCall()) => ({
  type: 'tool_search_output', execution: 'client', call_id: call.call_id, status: 'completed',
  tools: [{ type: 'function', name: 'read', description: readTool.definition.description, parameters: readTool.definition.inputSchema }],
})
function searchFrames(call = searchCall()) {
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: {}, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item: call },
    { type: 'response.completed', response: { status: 'completed', output: [call], usage: { input_tokens: 10, output_tokens: 2 } } },
  ]
}
function functionCallFrames() {
  const fn = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{"id":"note"}', status: 'completed' }
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...fn, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: '{"id":"note"}' },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_1', name: 'read', arguments: '{"id":"note"}' },
    { type: 'response.output_item.done', output_index: 0, item: fn },
    { type: 'response.completed', response: { status: 'completed', output: [fn], usage: { input_tokens: 10, output_tokens: 2 } } },
  ]
}
function textFrames(text) {
  const message = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: message },
    { type: 'response.completed', response: { status: 'completed', output: [message], usage: { input_tokens: 8, output_tokens: 2 } } },
  ]
}
function modelWith(responses, calls, config = {}) {
  const fetch = async (url, init) => {
    calls.push({ url: String(url), serialized: init.body, body: JSON.parse(init.body) })
    const frames = responses.shift()
    if (!frames) throw Error('unexpected model request')
    return new Response(sse(frames), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  return ihTextModel(createOpenAIClient({
    apiKey: 'sk-client-search-synthetic', model: 'gpt-5.2', providerId: 'route',
    nativeToolSearch: { mode: 'client', models: ['gpt-5.2'] }, fetch, ...config,
  }))
}
function discovery() {
  const catalog = sessionToolCatalog([readTool, adminTool], 2, () => false, { profile: 'canonical' })
  return () => catalog.open(true, 'scoped')
}
async function fixture(sessionId) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-client-search-'))
  const root = path.join(directory, 'sessions')
  await mkdir(root)
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const options = { root, sessionId }
  let log = await neoCommitLog.createCommitLog(options, { header: turnOriginJournalHeader(sessionId) })
  const open = (responses, calls, config, extra = {}) => openTextSession(commitLogJournal(log), modelWith(responses, calls, config), {
    tools: [], ...(extra.modelExtension ? {} : { nativeToolSearch: { mode: 'client' } }), openToolDiscovery: discovery(), ...extra,
  })
  return { get log() { return log }, options, open, reopen: async () => { await log.close(); log = await neoCommitLog.openCommitLog(options, 'write'); return log } }
}
const types = (body) => body.input.map((item) => item.type ?? item.role)

it('core performs host-authorized subset search and sends only host definitions before the ordinary call', async () => {
  const f = await fixture('native-client-roundtrip')
  const calls = []
  let session = await f.open([searchFrames(), functionCallFrames(), textFrames('Tool finished.')], calls)
  try {
    await session.submit('turn-1', 'Use the note.')
    expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Tool finished.' })
    expect(calls).toHaveLength(3)
    expect(calls[0].body.tools[0]).toMatchObject({ type: 'tool_search', execution: 'client', description: expect.any(String), parameters: expect.any(Object) })
    expect(calls[0].body.tools.filter((tool) => tool.defer_loading === true).map((tool) => tool.name)).toEqual(['read'])
    expect(calls[0].body.tools.some((tool) => tool.name === 'admin_delete')).toBe(false)

    expect(types(calls[1].body)).toEqual(['user', 'tool_search_call', 'tool_search_output'])
    expect(calls[1].body.input[1]).toEqual(searchCall())
    expect(calls[1].body.input[2]).toEqual(hostOutput())
    expect(JSON.stringify(calls[1].body.input[2])).not.toContain('admin_delete')
    expect(calls[1].body.input[2].tools).toEqual(hostOutput().tools)

    expect(types(calls[2].body)).toEqual(['user', 'tool_search_call', 'tool_search_output', 'function_call', 'function_call_output'])
    expect(calls[2].body.input[1]).toEqual(searchCall())
    expect(calls[2].body.input[2]).toEqual(hostOutput())
    expect(calls[2].body.input[3]).toMatchObject({ type: 'function_call', call_id: 'call_1', name: 'read' })
    expect(calls[2].body.input[4]).toMatchObject({ type: 'function_call_output', call_id: 'call_1', output: 'note contents' })
  } finally { await session.close() }

  await f.reopen()
  session = await f.open([textFrames('After reopen.'), textFrames('Portable after reopen.')], calls)
  try {
    await session.submit('turn-2', 'Continue after reopen.')
    expect(await session.settled('turn-2')).toMatchObject({ status: 'completed', answer: 'After reopen.' })
    expect(types(calls[3].body)).toEqual(['user', 'tool_search_call', 'tool_search_output', 'function_call', 'function_call_output', 'assistant', 'user'])
    expect(calls[3].body.input[1]).toEqual(searchCall())
    expect(calls[3].body.input[2]).toEqual(hostOutput())
    expect(calls[3].body.input[3]).toMatchObject({ type: 'function_call', call_id: 'call_1', name: 'read' })
  } finally { await session.close() }

  await f.reopen()
  session = await f.open([textFrames('Plain route.')], calls, { baseUrl: 'https://gateway.example.test/v1', nativeToolSearch: undefined })
  try {
    await session.submit('turn-3', 'Portable follow up.')
    expect(await session.settled('turn-3')).toMatchObject({ status: 'completed', answer: 'Plain route.' })
    expect(calls.at(-1).body.tools.every((tool) => tool.name !== 'tool_search' || tool.type === 'function')).toBe(true)
    expect(calls.at(-1).body.tools.some((tool) => tool.execution === 'client' || tool.defer_loading)).toBe(false)
    expect(JSON.stringify(calls.at(-1).body.input)).not.toContain('tool_search')
    expect(JSON.stringify(calls.at(-1).body.input)).not.toContain('call_search_1')
    expect(types(calls.at(-1).body)).toEqual(['user', 'function_call', 'function_call_output', 'assistant', 'user', 'assistant', 'user'])
  } finally { await session.close() }
})

it('local catalog nativeSearch never returns unauthorized handlers or mutates selection', () => {
  const catalog = sessionToolCatalog([readTool, adminTool], 2, () => false, { profile: 'canonical' })
  const live = catalog.open(true, 'scoped')
  expect(live.nativeSearch({ names: ['admin_delete', 'read'] }).map((tool) => tool.definition.name)).toEqual(['read'])
  expect(live.nativeSearch({ query: 'delete' })).toEqual([])
  expect(live.nativeSearch({ query: 'read', extra: true })).toEqual([])
  expect(live.nativeSearch({ names: ['read'], query: 'read' })).toEqual([])
  expect(live.nativeSearch(null)).toEqual([])
  expect(live.takeSelected()).toEqual([])
})

it('selects the adapter-owned client-search loop through an opaque host-selected capability', async () => {
  const f = await fixture('native-client-neutral-capability')
  const calls = []
  const session = await f.open(
    [searchFrames(), functionCallFrames(), textFrames('Neutral extension finished.')],
    calls,
    {},
    { modelExtension: { capability: OPENAI_RESPONSES_CLIENT_TOOL_SEARCH } },
  )
  try {
    await session.submit('turn-neutral', 'Use the note through the neutral port.')
    expect(await session.settled('turn-neutral')).toMatchObject({ status: 'completed', answer: 'Neutral extension finished.' })
    expect(calls).toHaveLength(3)
    expect(calls[0].body.tools[0]).toMatchObject({ type: 'tool_search', execution: 'client' })
    expect(calls[0].body.tools.filter((tool) => tool.defer_loading === true).map((tool) => tool.name)).toEqual(['read'])
    expect(calls[0].body).not.toHaveProperty('extension')
    expect(types(calls[1].body)).toEqual(['user', 'tool_search_call', 'tool_search_output'])
    expect(calls[1].body.input[2]).toEqual(hostOutput())
    expect(types(calls[2].body)).toEqual(['user', 'tool_search_call', 'tool_search_output', 'function_call', 'function_call_output'])
  } finally { await session.close() }
})
