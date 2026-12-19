import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { createCredentialStore } from '@ih-neo/credential-refs'
import { createProviderConfig } from '@ih-neo/provider-config'
import { createModelRuntime } from '@ih-neo/model-runtime'
import { createOpenAIClient, OPENAI_RESPONSES_HOSTED_TOOL_SEARCH } from '@ih-neo/model-openai-responses'
import { openTextSession } from '@ih-neo/core'
import { commitLogJournal, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { ihTextModel } from '@ih-neo/ih-text-model'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { createLegacyModelClientBuilder, createLegacyProtocolRegistry } from '../src/legacy-model-bridge.mjs'
import { openAiResponsesSse as sse } from './private/wire-fixtures.mjs'

const readTool = {
  effect: 'read', requiresLiveAdmission: false,
  definition: { name: 'read', description: 'Read note.', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
  async execute() { return { content: 'note contents' } },
}
const searchTool = {
  effect: 'read', requiresLiveAdmission: false,
  definition: { name: 'tool_search', description: 'Host fallback search.', inputSchema: { type: 'object', properties: {} } },
  async execute() { return { content: '{}' } },
}
const hostedCall = { type: 'tool_search_call', id: 'ts_1', call_id: null, execution: 'server', arguments: { query: 'note' }, status: 'completed' }
const hostedOutput = {
  type: 'tool_search_output', id: 'tso_1', call_id: null, execution: 'server', status: 'completed',
  tools: [{ type: 'function', name: 'read', description: readTool.definition.description, parameters: readTool.definition.inputSchema }],
}
const msg = (text) => ({ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] })
const hostedFrames = (text) => [
  { type: 'response.output_item.added', output_index: 0, item: { ...hostedCall, status: 'in_progress' } },
  { type: 'response.output_item.done', output_index: 0, item: hostedCall },
  { type: 'response.output_item.added', output_index: 1, item: { ...hostedOutput, status: 'in_progress', tools: [] } },
  { type: 'response.output_item.done', output_index: 1, item: hostedOutput },
  { type: 'response.output_item.added', output_index: 2, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
  { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 2, content_index: 0, delta: text },
  { type: 'response.output_item.done', output_index: 2, item: msg(text) },
  { type: 'response.completed', response: { status: 'completed', output: [hostedCall, hostedOutput, msg(text)], usage: { input_tokens: 10, output_tokens: 2 } } },
]
const plainFrames = (text) => [
  { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
  { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
  { type: 'response.output_item.done', output_index: 0, item: msg(text) },
  { type: 'response.completed', response: { status: 'completed', output: [msg(text)], usage: { input_tokens: 8, output_tokens: 2 } } },
]

async function productionFixture(providerConfig) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-native-provider-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const settingsPath = path.join(directory, 'settings.json')
  const credentialsPath = path.join(directory, 'credentials.json')
  await writeFile(settingsPath, JSON.stringify({
    llm: { providers: { openai: providerConfig }, defaultModel: { provider: 'openai', model: 'gpt-5.2' } },
  }))
  await writeFile(credentialsPath, JSON.stringify({ refs: {} }))
  const calls = []
  const responses = []
  const fetch = async (url, init) => {
    calls.push({ url: String(url), serialized: init.body, body: JSON.parse(init.body), headers: { ...(init.headers ?? {}) } })
    const frames = responses.shift()
    if (!frames) throw Error('unexpected model request')
    return new Response(sse(frames), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const runtime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: { TEST_OPENAI_KEY: 'sk-native-synthetic' }, warn: () => {} }),
    registry: createLegacyProtocolRegistry(),
    buildClient: createLegacyModelClientBuilder(null, { fetch }),
  })
  const resolved = await runtime.resolveModel({ sessionSelection: { provider: 'openai', model: 'gpt-5.2' } })
  expect(resolved.status).toBe('ready')
  const logRoot = path.join(directory, 'sessions')
  await mkdir(logRoot)
  const sessionId = 'native-provider-session'
  const options = { root: logRoot, sessionId }
  const log = await neoCommitLog.createCommitLog(options, { header: turnOriginJournalHeader(sessionId) })
  let responseQueue = responses
  async function openSession() {
    const model = ihTextModel(resolved.binding.client)
    return openTextSession(commitLogJournal(log), model, {
      tools: [],
      modelExtension: { capability: OPENAI_RESPONSES_HOSTED_TOOL_SEARCH },
      openToolDiscovery: () => ({
        tool: searchTool, additionalTools: [], nativeCandidates: () => [readTool], takeSelected: () => [],
      }),
    })
  }
  return { resolved, calls, responses, log, options, openSession, setResponses: (next) => { responseQueue = next; responses.splice(0, responses.length, ...next) } }
}

const baseProvider = {
  displayName: 'OpenAI', protocol: 'openai-responses', baseURL: 'https://api.openai.com/v1',
  apiKeyEnv: 'TEST_OPENAI_KEY', models: [{ id: 'gpt-5.2' }],
}

it('explicit provider-config nativeToolSearch reaches official Responses HTTP body and durable next user turn', async () => {
  const f = await productionFixture({ ...baseProvider, nativeToolSearch: { mode: 'hosted', models: ['gpt-5.2'] } })
  expect(f.resolved.binding.client.extensions.map((port) => port.capability)).toEqual([OPENAI_RESPONSES_HOSTED_TOOL_SEARCH])
  f.responses.push(hostedFrames('Found via hosted search.'), plainFrames('Follow up.'))
  const session = await f.openSession()
  try {
    await session.submit('turn-1', 'Find note.')
    expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Found via hosted search.' })
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0].url).toBe('https://api.openai.com/v1/responses')
    expect(f.calls[0].headers.Authorization).toBe('Bearer sk-native-synthetic')
    expect(f.calls[0].body.tools).toEqual([
      { type: 'tool_search' },
      { type: 'function', name: 'tool_search', description: searchTool.definition.description, parameters: searchTool.definition.inputSchema },
      { type: 'function', name: 'read', description: readTool.definition.description, parameters: readTool.definition.inputSchema, defer_loading: true },
    ])
    expect(f.calls[0].body.tool_choice).toBeUndefined()
    expect(f.calls[0].body).not.toHaveProperty('nativeToolSearch')
    await session.submit('turn-2', 'Follow up.')
    expect(await session.settled('turn-2')).toMatchObject({ status: 'completed', answer: 'Follow up.' })
    expect(f.calls[1].body.input.map((item) => item.type ?? item.role)).toEqual(['user', 'tool_search_call', 'tool_search_output', 'assistant', 'user'])
    expect(f.calls[1].body.input[1]).toEqual(hostedCall)
    expect(f.calls[1].body.input[2]).toEqual(hostedOutput)
  } finally { await session.close() }
})

it('fails closed at adapter construction for unknown stale-disabled native mode', async () => {
  await expect(productionFixture({ ...baseProvider, nativeToolSearch: { mode: 'disabled', models: ['gpt-5.2'] } })).rejects.toThrow(/expected 'invalid' to be 'ready'/)
})

it.each([
  ['absent', { ...baseProvider }],
  ['unlisted-model', { ...baseProvider, nativeToolSearch: { mode: 'hosted', models: ['gpt-5.2-other'] } }],
  ['custom-url', { ...baseProvider, baseURL: 'https://gateway.example.test/v1', nativeToolSearch: { mode: 'hosted', models: ['gpt-5.2'] } }],
])('keeps default/fallback legacy body when provider-config native search is %s', async (_name, provider) => {
  const f = await productionFixture(provider)
  expect(f.resolved.binding.client.extensions).toEqual([])
  f.responses.push(plainFrames('Legacy answer.'))
  const session = await f.openSession()
  try {
    await session.submit('turn-1', 'Hello')
    expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Legacy answer.' })
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0].body.tools).toEqual([
      { type: 'function', name: 'tool_search', description: searchTool.definition.description, parameters: searchTool.definition.inputSchema },
    ])
    expect(JSON.stringify(f.calls[0].body)).not.toContain('defer_loading')
    expect(JSON.stringify(f.calls[0].body)).not.toContain('"type":"tool_search"')
  } finally { await session.close() }
})
