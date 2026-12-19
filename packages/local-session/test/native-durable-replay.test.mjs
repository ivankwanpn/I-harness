import { mkdir, mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { openTextSession } from '@ih-neo/core'
import { commitLogJournal, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { createOpenAIClient, OPENAI_RESPONSES_HOSTED_TOOL_SEARCH } from '@ih-neo/model-openai-responses'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { openAiResponsesSse as sse } from './private/wire-fixtures.mjs'

const readTool = {
  effect: 'read',
  requiresLiveAdmission: false,
  definition: {
    name: 'read',
    description: 'Read project note.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  async execute() { return { content: 'note contents' } },
}
const searchTool = {
  effect: 'read',
  requiresLiveAdmission: false,
  definition: {
    name: 'tool_search',
    description: 'Host fallback metadata search.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  async execute() { return { content: '{}' } },
}
const hostedCall = {
  type: 'tool_search_call', id: 'ts_1', call_id: null, execution: 'server',
  arguments: { query: 'read note' }, status: 'completed',
}
const hostedOutput = {
  type: 'tool_search_output', id: 'tso_1', call_id: null, execution: 'server', status: 'completed',
  tools: [{ type: 'function', name: 'read', description: readTool.definition.description, parameters: readTool.definition.inputSchema }],
}
const message = (text) => ({ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] })

function hostedTextFrames(text) {
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...hostedCall, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item: hostedCall },
    { type: 'response.output_item.added', output_index: 1, item: { ...hostedOutput, status: 'in_progress', tools: [] } },
    { type: 'response.output_item.done', output_index: 1, item: hostedOutput },
    { type: 'response.output_item.added', output_index: 2, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 2, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 2, item: message(text) },
    { type: 'response.completed', response: { status: 'completed', output: [hostedCall, hostedOutput, message(text)], usage: { input_tokens: 10, output_tokens: 2 } } },
  ]
}
function hostedCallFrames() {
  const fn = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{"id":"note"}', status: 'completed' }
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...hostedCall, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item: hostedCall },
    { type: 'response.output_item.added', output_index: 1, item: { ...hostedOutput, status: 'in_progress', tools: [] } },
    { type: 'response.output_item.done', output_index: 1, item: hostedOutput },
    { type: 'response.output_item.added', output_index: 2, item: { ...fn, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_1', delta: '{"id":"note"}' },
    { type: 'response.function_call_arguments.done', output_index: 2, item_id: 'fc_1', name: 'read', arguments: '{"id":"note"}' },
    { type: 'response.output_item.done', output_index: 2, item: fn },
    { type: 'response.completed', response: { status: 'completed', output: [hostedCall, hostedOutput, fn], usage: { input_tokens: 10, output_tokens: 2 } } },
  ]
}
function textFrames(text) {
  return [
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: message(text) },
    { type: 'response.completed', response: { status: 'completed', output: [message(text)], usage: { input_tokens: 8, output_tokens: 2 } } },
  ]
}
function modelWith(responses, calls, config = {}) {
  const fetch = async (url, init) => {
    calls.push({ url: String(url), serialized: init.body, body: JSON.parse(init.body) })
    const frames = responses.shift()
    if (!frames) throw Error('unexpected model request')
    return new Response(sse(frames), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const client = createOpenAIClient({
    apiKey: 'sk-native-durable-synthetic', model: 'gpt-5.2', providerId: 'route',
    nativeToolSearch: { mode: 'hosted', models: ['gpt-5.2'] }, fetch,
    ...config,
  })
  return ihTextModel(client)
}
function sessionOptions() {
  return {
    tools: [],
    modelExtension: { capability: OPENAI_RESPONSES_HOSTED_TOOL_SEARCH },
    openToolDiscovery: () => ({
      tool: searchTool,
      additionalTools: [],
      nativeCandidates: () => [readTool],
      takeSelected: () => [],
    }),
  }
}
async function fixture(sessionId) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-native-durable-'))
  const root = path.join(directory, 'sessions')
  await mkdir(root)
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const options = { root, sessionId }
  const log = await neoCommitLog.createCommitLog(options, { header: turnOriginJournalHeader(sessionId) })
  return { directory, root, sessionId, options, log }
}
async function open(fixture, responses, calls, config) {
  const session = await openTextSession(commitLogJournal(fixture.log), modelWith(responses, calls, config), sessionOptions())
  return session
}
async function closeAndReopen(fixture) {
  await fixture.log.close()
  fixture.log = await neoCommitLog.openCommitLog(fixture.options, 'write')
}
const inputTypes = (body) => body.input.map((item) => item.type ?? item.role)

it('persists hosted-only text continuation through real commit-log reopen into the next user turn', async () => {
  const f = await fixture('native-hosted-text')
  const calls = []
  const responses = [hostedTextFrames('Found in hosted search.'), textFrames('Second answer.'), textFrames('After reopen.')]
  let session = await open(f, responses, calls)
  try {
    await session.submit('turn-1', 'Find the note.')
    expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Found in hosted search.' })
    expect(inputTypes(calls[0].body)).toEqual(['user'])
    await session.submit('turn-2', 'Continue.')
    expect(await session.settled('turn-2')).toMatchObject({ status: 'completed', answer: 'Second answer.' })
    expect(calls[1].body.input.map((item) => item.type ?? item.role)).toEqual(['user', 'tool_search_call', 'tool_search_output', 'assistant', 'user'])
    expect(calls[1].body.input[1]).toEqual(hostedCall)
    expect(calls[1].body.input[2]).toEqual(hostedOutput)
    expect(calls[1].body.input[3].content).toBe('Found in hosted search.')
  } finally { await session.close() }
  const facts = f.log.records().slice(1).map((record) => record.ops[0].patch.neoTextFact)
  expect(facts.find((fact) => fact.type === 'turn/end' && fact.inputId === 'turn-1').providerContinuation).toMatchObject({
    kind: 'openai-responses', model: 'gpt-5.2', providerId: 'route', nativeToolSearch: { mode: 'hosted' },
  })
  expect(JSON.stringify(facts.find((fact) => fact.type === 'turn/end' && fact.inputId === 'turn-1'))).not.toContain('Found in hosted search."}}')
  await closeAndReopen(f)
  session = await open(f, responses, calls)
  try {
    await session.submit('turn-3', 'After restart.')
    expect(await session.settled('turn-3')).toMatchObject({ status: 'completed', answer: 'After reopen.' })
    expect(inputTypes(calls[2].body)).toEqual([
      'user', 'tool_search_call', 'tool_search_output', 'assistant', 'user', 'assistant', 'user',
    ])
    expect(calls[2].body.input[1]).toEqual(hostedCall)
    expect(calls[2].body.input[2]).toEqual(hostedOutput)
  } finally { await session.close() }
})

it('persists hosted search before ordinary function calls and replays hosted items plus portable call/result after reopen', async () => {
  const f = await fixture('native-hosted-call')
  const calls = []
  const responses = [hostedCallFrames(), textFrames('Tool finished.'), textFrames('Next turn.'), textFrames('After reopen.')]
  let session = await open(f, responses, calls)
  try {
    await session.submit('turn-1', 'Use the note.')
    expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Tool finished.' })
    expect(calls).toHaveLength(2)
    expect(inputTypes(calls[1].body)).toEqual(['user', 'tool_search_call', 'tool_search_output', 'function_call', 'function_call_output'])
    expect(calls[1].body.input[1]).toEqual(hostedCall)
    expect(calls[1].body.input[2]).toEqual(hostedOutput)
    expect(calls[1].body.input[4]).toMatchObject({ type: 'function_call_output', call_id: 'call_1', output: 'note contents' })
    await session.submit('turn-2', 'What next?')
    expect(await session.settled('turn-2')).toMatchObject({ status: 'completed', answer: 'Next turn.' })
    expect(inputTypes(calls[2].body)).toEqual([
      'user', 'tool_search_call', 'tool_search_output', 'function_call', 'function_call_output', 'assistant', 'user',
    ])
    expect(calls[2].body.input[1]).toEqual(hostedCall)
    expect(calls[2].body.input[2]).toEqual(hostedOutput)
  } finally { await session.close() }
  await closeAndReopen(f)
  session = await open(f, responses, calls)
  try {
    await session.submit('turn-3', 'After restart.')
    expect(await session.settled('turn-3')).toMatchObject({ status: 'completed', answer: 'After reopen.' })
    expect(inputTypes(calls[3].body)).toEqual([
      'user', 'tool_search_call', 'tool_search_output', 'function_call', 'function_call_output', 'assistant',
      'user', 'assistant', 'user',
    ])
    expect(calls[3].body.input[1]).toEqual(hostedCall)
    expect(calls[3].body.input[2]).toEqual(hostedOutput)
    expect(calls[3].body.input[3]).toMatchObject({ type: 'function_call', call_id: 'call_1', name: 'read' })
    expect(calls[3].body.input[4]).toMatchObject({ type: 'function_call_output', call_id: 'call_1' })
  } finally { await session.close() }
})

it('drops opaque hosted history on portable cross-route or native-disabled replay but keeps ordinary call/result', async () => {
  for (const [sessionId, config] of [
    ['native-portable-custom', { baseUrl: 'https://gateway.example.test/v1' }],
    ['native-portable-disabled', { nativeToolSearch: undefined }],
  ]) {
    const f = await fixture(sessionId)
    const calls = []
    const nativeResponses = [hostedCallFrames(), textFrames('Tool finished.')]
    let session = await open(f, nativeResponses, calls)
    try {
      await session.submit('turn-1', 'Use the note.')
      expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Tool finished.' })
    } finally { await session.close() }
    await closeAndReopen(f)
    const portableResponses = [textFrames('Portable answer.')]
    session = await open(f, portableResponses, calls, config)
    try {
      await session.submit('turn-2', 'Portable follow up.')
      expect(await session.settled('turn-2')).toMatchObject({ status: 'completed', answer: 'Portable answer.' })
      const body = calls.at(-1).body
      expect(JSON.stringify(body)).not.toContain('tool_search_call')
      expect(JSON.stringify(body)).not.toContain('tool_search_output')
      expect(inputTypes(body)).toEqual(['user', 'function_call', 'function_call_output', 'assistant', 'user'])
    } finally { await session.close() }
  }
})

it('validates durable continuation plain-data bounds and journal digest tampering fails closed', async () => {
  const f = await fixture('native-tamper')
  const calls = []
  let session = await open(f, [hostedTextFrames('Answer.')], calls)
  await session.submit('turn-1', 'Hello')
  expect((await session.settled('turn-1')).status).toBe('completed')
  await session.close()
  await f.log.close()
  const files = await readdir(f.root, { recursive: true })
  const file = files.find((name) => typeof name === 'string' && /commit|log|jsonl/i.test(name))
  expect(file).toBeTruthy()
  const full = path.join(f.root, file)
  const before = await readFile(full, 'utf8')
  expect(before).toContain('nativeToolSearch')
  const tampered = before.replace('"nativeToolSearch"', '"nativeToolSearchX"')
  expect(tampered).not.toBe(before)
  await writeFile(full, tampered)
  await expect(neoCommitLog.openCommitLog(f.options, 'read')).rejects.toMatchObject({ code: expect.any(String) })
})
