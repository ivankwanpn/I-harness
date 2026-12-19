import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { createCredentialStore } from '@ih-neo/credential-refs'
import { createProviderConfig } from '@ih-neo/provider-config'
import { createModelRuntime } from '@ih-neo/model-runtime'
import { openTextSession } from '@ih-neo/core'
import { ANTHROPIC_MESSAGES_REGEX_TOOL_SEARCH } from '@ih-neo/model-anthropic'
import { commitLogJournal, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { ihTextModel } from '@ih-neo/ih-text-model'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { createLegacyModelClientBuilder, createLegacyProtocolRegistry } from '../src/legacy-model-bridge.mjs'
import { anthropicMessagesSse as sse } from './private/wire-fixtures.mjs'

const modelId = 'claude-sonnet-4-6'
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
const searchUse = { type: 'server_tool_use', id: 'srvtoolu_1', name: 'tool_search_tool_regex', input: { query: 'read note' } }
const searchResult = {
  type: 'tool_search_tool_result', tool_use_id: 'srvtoolu_1',
  content: { type: 'tool_search_tool_search_result', tool_references: [{ type: 'tool_reference', tool_name: 'read' }] },
}
function nativeFrames(text) {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: searchUse.id, name: searchUse.name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"read note"}' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: searchResult },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ]
}
function plainFrames(text) {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 15, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ]
}

it('wires Anthropic server search from settings/runtime through core and replays durable opaque items on the next user turn', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-native-anthropic-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const settingsPath = path.join(directory, 'settings.json')
  const credentialsPath = path.join(directory, 'credentials.json')
  await writeFile(settingsPath, JSON.stringify({
    llm: {
      providers: { anthropic: {
        displayName: 'Anthropic', protocol: 'anthropic-messages', baseURL: 'https://api.anthropic.com',
        apiKeyEnv: 'TEST_ANTHROPIC_KEY', models: [{ id: modelId }],
        nativeToolSearch: { mode: 'anthropic-server-regex', models: [modelId] },
      } },
      defaultModel: { provider: 'anthropic', model: modelId },
    },
  }))
  await writeFile(credentialsPath, JSON.stringify({ refs: {} }))
  const calls = []
  const responses = [nativeFrames('Found via Anthropic search.'), plainFrames('Follow up.')]
  const fetch = async (url, init) => {
    calls.push({ url: String(url), serialized: init.body, body: JSON.parse(init.body), headers: { ...(init.headers ?? {}) } })
    const frames = responses.shift()
    if (!frames) throw Error('unexpected model request')
    return new Response(sse(frames), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const runtime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: { TEST_ANTHROPIC_KEY: 'sk-ant-native-synthetic' }, warn: () => {} }),
    registry: createLegacyProtocolRegistry(),
    buildClient: createLegacyModelClientBuilder(null, { fetch }),
  })
  const resolved = await runtime.resolveModel({ sessionSelection: { provider: 'anthropic', model: modelId } })
  expect(resolved.status).toBe('ready')
  expect(resolved.binding.client.extensions.map((port) => port.capability)).toEqual([ANTHROPIC_MESSAGES_REGEX_TOOL_SEARCH])
  const logRoot = path.join(directory, 'sessions')
  await mkdir(logRoot)
  const sessionId = 'native-anthropic-session'
  const log = await neoCommitLog.createCommitLog({ root: logRoot, sessionId }, { header: turnOriginJournalHeader(sessionId) })
  const session = await openTextSession(commitLogJournal(log), ihTextModel(resolved.binding.client), {
    tools: [],
    modelExtension: { capability: ANTHROPIC_MESSAGES_REGEX_TOOL_SEARCH },
    openToolDiscovery: () => ({
      tool: searchTool, additionalTools: [], nativeCandidates: () => [readTool], takeSelected: () => [],
    }),
  })
  try {
    await session.submit('turn-1', 'Find note.')
    expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Found via Anthropic search.' })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages')
    expect(calls[0].headers['x-api-key']).toBe('sk-ant-native-synthetic')
    expect(calls[0].body.tools[0]).toEqual({ type: 'tool_search_tool_regex_20251119', name: 'tool_search_tool_regex' })
    expect(calls[0].body.tools[1]).toMatchObject({ name: 'tool_search' })
    expect(calls[0].body.tools[1].defer_loading).toBeUndefined()
    expect(calls[0].body.tools[2]).toMatchObject({ name: 'read', defer_loading: true })
    expect(calls[0].body).not.toHaveProperty('nativeToolSearch')

    await session.submit('turn-2', 'Follow up.')
    const settled = await session.settled('turn-2')
    expect(settled, JSON.stringify(settled)).toMatchObject({ status: 'completed', answer: 'Follow up.' })
    expect(calls).toHaveLength(2)
    expect(calls[1].body.messages.map(message => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(calls[1].body.messages[1].content).toEqual([
      searchUse, searchResult, { type: 'text', text: 'Found via Anthropic search.' },
    ])
  } finally { await session.close() }
})
