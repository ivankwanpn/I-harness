import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { createCredentialStore } from '@ih-neo/credential-refs'
import { createProviderConfig } from '@ih-neo/provider-config'
import { createModelRuntime } from '@ih-neo/model-runtime'
import { openTextSession } from '@ih-neo/core'
import { commitLogJournal, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { OPENAI_RESPONSES_PROGRAMMATIC } from '@ih-neo/model-openai-responses'
import { ANTHROPIC_MESSAGES_PROGRAMMATIC } from '@ih-neo/model-anthropic'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { createLegacyModelClientBuilder, createLegacyProtocolRegistry } from '../src/legacy-model-bridge.mjs'
import {
  openAiResponsesSse as openaiSse,
  anthropicMessagesSse as anthropicSse,
} from './private/wire-fixtures.mjs'

const openaiModel = 'gpt-5.2'
const anthropicModel = 'claude-sonnet-4-6'
const openaiMode = 'openai-hosted'
const anthropicMode = 'anthropic-hosted-code-execution'
const container = { id: 'container_xyz789', expires_at: '2026-01-20T14:30:00Z', skills: null }
const openaiExtension = (options) => ({
  modelExtension: { capability: OPENAI_RESPONSES_PROGRAMMATIC, ...(options && { options }) },
})
const anthropicExtension = (options) => ({
  modelExtension: { capability: ANTHROPIC_MESSAGES_PROGRAMMATIC, ...(options && { options }) },
})
function bindProgrammatic(client, capability, tools, options) {
  const port = client.extensions.find((entry) => entry.capability === capability)
  return port.bind(tools.filter((tool) => tool.name === 'read' || tool.name === 'write'), async () => [], options)
}

function tools() {
  const executed = { read: [], write: [], other: [] }
  const make = (name, description, inputSchema) => ({
    effect: 'read',
    requiresLiveAdmission: false,
    definition: { name, description, inputSchema },
    async execute(args) {
      executed[name].push(args)
      return { content: name === 'read' ? 'note contents' : `${name} done` }
    },
  })
  const readTool = make('read', 'Read note.', { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] })
  const writeTool = make('write', 'Write note.', { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] })
  const otherTool = make('other', 'Other ordinary tool.', { type: 'object', properties: {} })
  return {
    executed, readTool, writeTool, otherTool,
    // The host mounts only these authorized deferred candidates and never a raw program runner.
    discovery: { tool: otherTool, additionalTools: [], nativeCandidates: () => [readTool, writeTool], takeSelected: () => [] },
    wireTools: [otherTool.definition, readTool.definition, writeTool.definition],
  }
}

async function productionFixture({ providers, provider = 'openai', model = openaiModel, sse }) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-native-programmatic-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const settingsPath = path.join(directory, 'settings.json')
  const credentialsPath = path.join(directory, 'credentials.json')
  await writeFile(settingsPath, JSON.stringify({
    llm: { providers, defaultModel: { provider, model } },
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
    credentials: createCredentialStore(credentialsPath, {
      env: { TEST_OPENAI_KEY: 'sk-native-synthetic', TEST_ANTHROPIC_KEY: 'sk-ant-native-synthetic' },
      warn: () => {},
    }),
    registry: createLegacyProtocolRegistry(),
    buildClient: createLegacyModelClientBuilder(null, { fetch }),
  })
  async function resolve(id = provider, selectedModel = model) {
    const resolved = await runtime.resolveModel({ sessionSelection: { provider: id, model: selectedModel } })
    expect(resolved.status).toBe('ready')
    return resolved.binding
  }
  const binding = await resolve()
  const logRoot = path.join(directory, 'sessions')
  await mkdir(logRoot)
  const sessionId = 'native-programmatic-session'
  const options = { root: logRoot, sessionId }
  let log = await neoCommitLog.createCommitLog(options, { header: turnOriginJournalHeader(sessionId) })
  const catalog = tools()
  async function openSession(bindingToUse = binding, sessionOptions = {}) {
    return openTextSession(commitLogJournal(log), ihTextModel(bindingToUse.client), {
      tools: [],
      openToolDiscovery: () => catalog.discovery,
      ...sessionOptions,
    })
  }
  return {
    binding, resolve, calls, responses, catalog, options,
    get log() { return log },
    openSession,
    async reopen() {
      await log.close()
      log = await neoCommitLog.openCommitLog(options, 'write')
    },
  }
}

const persistedContinuations = (log, inputId) => {
  const facts = log.records().slice(1).map((record) => record.ops[0].patch.neoTextFact)
  return facts.filter((fact) => fact?.inputId === inputId && fact.providerContinuation !== undefined).map((fact) => fact.providerContinuation)
}

// ---------- OpenAI hosted programmatic tool calling ----------

const program = {
  type: 'program', id: 'pr_1', call_id: 'call_prog',
  code: 'const r = await tools.read({id:"n1"}); return r;', fingerprint: 'fp_opaque_provider_1',
}
const programOutput = { type: 'program_output', id: 'po_1', call_id: 'call_prog', result: 'contents', status: 'completed' }
const programCall = {
  id: 'fc_prog', type: 'function_call', call_id: 'call_p_1', name: 'read',
  arguments: '{"id":"n1"}', status: 'completed', caller: { type: 'program', caller_id: 'call_prog' },
}
const openaiMessage = (text) => ({
  id: 'msg_1', type: 'message', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
})
function openaiTextFrames(text) {
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...openaiMessage(text), status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: openaiMessage(text) },
    { type: 'response.completed', response: { status: 'completed', output: [openaiMessage(text)], usage: { input_tokens: 8, output_tokens: 2 } } },
  ]
}
function openaiProgramFrames({ call = programCall, includeOutput = true } = {}) {
  const list = [
    { type: 'response.output_item.added', output_index: 0, item: { ...program, code: undefined, fingerprint: undefined } },
    { type: 'response.output_item.done', output_index: 0, item: program },
  ]
  const output = []
  if (includeOutput) {
    list.push(
      { type: 'response.output_item.added', output_index: 1, item: { ...programOutput, result: undefined, status: 'in_progress' } },
      { type: 'response.output_item.done', output_index: 1, item: programOutput },
    )
    output.push(programOutput)
  }
  list.push(
    { type: 'response.output_item.added', output_index: 2, item: { ...call, arguments: undefined, status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 2, item_id: call.id, delta: call.arguments },
    { type: 'response.function_call_arguments.done', output_index: 2, item_id: call.id, name: call.name, arguments: call.arguments },
    { type: 'response.output_item.done', output_index: 2, item: call },
    { type: 'response.completed', response: { status: 'completed', output: [program, ...output, call], usage: { input_tokens: 10, output_tokens: 3 } } },
  )
  return list
}
function openaiOtherCallFrames() {
  const call = { id: 'fc_other', type: 'function_call', call_id: 'call_other', name: 'other', arguments: '{}', status: 'completed' }
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: call.id, delta: '{}' },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: call.id, name: 'other', arguments: '{}' },
    { type: 'response.output_item.done', output_index: 0, item: call },
    { type: 'response.completed', response: { status: 'completed', output: [call], usage: { input_tokens: 9, output_tokens: 2 } } },
  ]
}
const openaiProvider = (extra = {}) => ({
  displayName: 'OpenAI', protocol: 'openai-responses', baseURL: 'https://api.openai.com/v1',
  apiKeyEnv: 'TEST_OPENAI_KEY', models: [{ id: openaiModel }], ...extra,
})

it('OpenAI hosted programmatic opt-in reaches the official wire, executes only the ordinary handler, and replays opaque items/callers across a durable next turn', async () => {
  const f = await productionFixture({
    providers: { openai: openaiProvider({ nativeProgrammatic: { mode: openaiMode, models: [openaiModel] } }) },
    sse: openaiSse,
  })
  expect(f.binding.client.extensions.map((port) => port.capability)).toEqual([OPENAI_RESPONSES_PROGRAMMATIC])
  f.responses.push(openaiProgramFrames(), openaiTextFrames('Tool finished.'), openaiTextFrames('Next turn.'))
  const sessionOptions = openaiExtension({ programmaticOnly: ['write'], explicitDirect: true })
  let session = await f.openSession(f.binding, sessionOptions)
  try {
    await session.submit('turn-1', 'Use the note.')
    expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Tool finished.' })
    expect(f.calls).toHaveLength(2)
    expect(f.catalog.executed.read).toEqual([{ id: 'n1' }])
    expect(f.catalog.executed.write).toEqual([])
    expect(f.catalog.executed.other).toEqual([])
    const first = f.calls[0]
    expect(first.url).toBe('https://api.openai.com/v1/responses')
    expect(first.headers.Authorization).toBe('Bearer sk-native-synthetic')
    expect(first.body).not.toHaveProperty('nativeProgrammatic')
    expect(first.body.tools[0]).toEqual({ type: 'programmatic_tool_calling' })
    const byName = Object.fromEntries(first.body.tools.filter((tool) => tool.name).map((tool) => [tool.name, tool]))
    expect(byName.read.allowed_callers).toEqual(['direct', 'programmatic'])
    expect(byName.write.allowed_callers).toEqual(['programmatic'])
    expect(byName.other.allowed_callers).toEqual(['direct'])
    expect(byName.write.defer_loading).toBeUndefined()

    expect(f.calls[1].body.input.map((item) => item.type ?? item.role)).toEqual([
      'user', 'program', 'program_output', 'function_call', 'function_call_output',
    ])
    expect(f.calls[1].body.input[1]).toEqual(program)
    expect(f.calls[1].body.input[2]).toEqual(programOutput)
    expect(f.calls[1].body.input[3]).toMatchObject({ type: 'function_call', call_id: 'call_p_1', name: 'read', caller: { type: 'program', caller_id: 'call_prog' } })
    expect(f.calls[1].body.input[4]).toEqual({
      type: 'function_call_output', call_id: 'call_p_1', output: 'note contents',
      caller: { type: 'program', caller_id: 'call_prog' },
    })
  } finally { await session.close() }

  const [cont] = persistedContinuations(f.log, 'turn-1')
  expect(cont.nativeProgrammatic).toEqual({ mode: openaiMode })
  expect(cont.nativeItems).toEqual([program, programOutput])
  expect(cont.programCallers).toEqual([{ call_id: 'call_p_1', caller: { type: 'program', caller_id: 'call_prog' } }])
  expect(typeof cont.nativeProgrammaticFingerprint).toBe('string')
  expect(cont.nativeProgrammaticFingerprint.length).toBeGreaterThan(16)

  await f.reopen()
  session = await f.openSession(f.binding, sessionOptions)
  try {
    await session.submit('turn-2', 'Continue.')
    expect(await session.settled('turn-2')).toMatchObject({ status: 'completed', answer: 'Next turn.' })
    expect(f.calls).toHaveLength(3)
    const replay = f.calls[2].body
    expect(replay.tools[0]).toEqual({ type: 'programmatic_tool_calling' })
    expect(replay.input.map((item) => item.type ?? item.role)).toEqual([
      'user', 'program', 'program_output', 'function_call', 'function_call_output', 'assistant', 'user',
    ])
    expect(replay.input[1]).toEqual(program)
    expect(replay.input[2]).toEqual(programOutput)
    expect(replay.input[3]).toMatchObject({ type: 'function_call', call_id: 'call_p_1', caller: { type: 'program', caller_id: 'call_prog' } })
    expect(replay.input[4]).toMatchObject({ type: 'function_call_output', call_id: 'call_p_1', caller: { type: 'program', caller_id: 'call_prog' } })
    expect(replay.input[5]).toMatchObject({ role: 'assistant', content: 'Tool finished.' })
    expect(replay.input[6]).toMatchObject({ role: 'user' })
    expect(f.catalog.executed.read).toEqual([{ id: 'n1' }])
  } finally { await session.close() }
})

it.each([
  ['OpenAI adapter rejects Anthropic mode', () => ({ providers: { openai: openaiProvider({ nativeProgrammatic: { mode: anthropicMode, models: [openaiModel] } }) }, sse: openaiSse })],
  ['Anthropic adapter rejects OpenAI mode', () => ({ providers: { anthropic: anthropicProvider({ nativeProgrammatic: { mode: openaiMode, models: [anthropicModel] } }) }, provider: 'anthropic', model: anthropicModel, sse: anthropicSse })],
])('cross-provider nativeProgrammatic mode fails closed at construction: %s', async (_name, options) => {
  await expect(productionFixture(options())).rejects.toThrow(/expected 'invalid' to be 'ready'/)
})

it.each([
  ['absent', openaiProvider()],
  ['unlisted-model', openaiProvider({ nativeProgrammatic: { mode: openaiMode, models: ['gpt-5.2-other'] } })],
])('OpenAI nativeProgrammatic %s stays on the ordinary wire even with host session opt-in', async (_name, provider) => {
  const f = await productionFixture({ providers: { openai: provider }, sse: openaiSse })
  expect(f.binding.client.extensions).toEqual([])
  f.responses.push(openaiOtherCallFrames(), openaiTextFrames('Ordinary finished.'))
  const session = await f.openSession(f.binding, openaiExtension({ programmaticOnly: ['write'], explicitDirect: true }))
  try {
    await session.submit('turn-1', 'Use ordinary tool.')
    expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Ordinary finished.' })
    expect(f.calls).toHaveLength(2)
    expect(f.catalog.executed.other).toEqual([{}])
    expect(f.catalog.executed.read).toEqual([])
    expect(f.calls[0].body.tools).toEqual([
      { type: 'function', name: 'other', description: 'Other ordinary tool.', parameters: { type: 'object', properties: {} } },
    ])
    expect(f.calls[0].serialized).not.toContain('programmatic_tool_calling')
    expect(f.calls[0].serialized).not.toContain('allowed_callers')
    expect(f.calls[1].body.input.map((item) => item.type ?? item.role)).toEqual(['user', 'function_call', 'function_call_output'])
    expect(f.calls[1].body.input[2]).toEqual({ type: 'function_call_output', call_id: 'call_other', output: 'other done' })
  } finally { await session.close() }
})

it('OpenAI cross-route fallback strips hosted program items and caller while keeping ordinary call/result', async () => {
  const f = await productionFixture({
    providers: {
      openai: openaiProvider({ nativeProgrammatic: { mode: openaiMode, models: [openaiModel] } }),
      gateway: { ...openaiProvider(), displayName: 'Gateway', baseURL: 'https://gateway.example.test/v1' },
    },
    sse: openaiSse,
  })
  f.responses.push(openaiProgramFrames(), openaiTextFrames('Tool finished.'))
  let session = await f.openSession(f.binding, openaiExtension({ programmaticOnly: ['write'] }))
  try {
    await session.submit('turn-1', 'Use the note.')
    expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Tool finished.' })
  } finally { await session.close() }
  await f.reopen()
  const plain = await f.resolve('gateway')
  expect(plain.client.extensions).toEqual([])
  f.responses.push(openaiTextFrames('Portable answer.'))
  session = await f.openSession(plain, openaiExtension({ programmaticOnly: ['write'] }))
  try {
    await session.submit('turn-2', 'Portable follow up.')
    expect(await session.settled('turn-2')).toMatchObject({ status: 'completed', answer: 'Portable answer.' })
    expect(f.calls).toHaveLength(3)
    const body = f.calls[2].body
    expect(body.input.map((item) => item.type ?? item.role)).toEqual(['user', 'function_call', 'function_call_output', 'assistant', 'user'])
    expect(body.input[1]).toMatchObject({ type: 'function_call', call_id: 'call_p_1', name: 'read' })
    expect(body.input[2]).toMatchObject({ type: 'function_call_output', call_id: 'call_p_1', output: 'note contents' })
    expect(JSON.stringify(body)).not.toContain('"program"')
    expect(JSON.stringify(body)).not.toContain('program_output')
    expect(JSON.stringify(body)).not.toContain('caller')
    expect(JSON.stringify(body)).not.toContain('programmatic_tool_calling')
  } finally { await session.close() }
})

it('OpenAI malformed provider program output fails before handler execution and tampered replay fails native-replay before fetch', async () => {
  const f = await productionFixture({
    providers: { openai: openaiProvider({ nativeProgrammatic: { mode: openaiMode, models: [openaiModel] } }) },
    sse: openaiSse,
  })
  f.responses.push(openaiProgramFrames({ includeOutput: false }))
  let session = await f.openSession(f.binding, openaiExtension())
  try {
    await session.submit('turn-bad', 'Bad program.')
    expect(await session.settled('turn-bad')).toMatchObject({ status: 'failed' })
    expect(f.calls).toHaveLength(1)
    expect(f.catalog.executed.read).toEqual([])
  } finally { await session.close() }

  const replayFixture = await productionFixture({
    providers: { openai: openaiProvider({ nativeProgrammatic: { mode: openaiMode, models: [openaiModel] } }) },
    sse: openaiSse,
  })
  replayFixture.responses.push(openaiProgramFrames())
  const model = ihTextModel(replayFixture.binding.client)
  const signal = new AbortController().signal
  const request = (messages) => ({
    sessionId: 'native-programmatic-replay', inputId: 'replay', start: 1, messages,
    tools: replayFixture.catalog.wireTools,
    extension: bindProgrammatic(replayFixture.binding.client, OPENAI_RESPONSES_PROGRAMMATIC, replayFixture.catalog.wireTools, { programmaticOnly: ['write'], explicitDirect: true }),
    signal,
  })
  const first = await model.generate(request([{ role: 'user', content: 'hello' }]), () => {})
  expect(first.type).toBe('tools')
  expect(first.calls).toMatchObject([{ id: 'call_p_1', name: 'read' }])
  expect(replayFixture.calls).toHaveLength(1)
  const base = first.providerContinuation
  expect(base.nativeProgrammatic).toEqual({ mode: openaiMode })
  expect(base.nativeItems).toEqual([program, programOutput])
  expect(base.programCallers).toEqual([{ call_id: 'call_p_1', caller: { type: 'program', caller_id: 'call_prog' } }])
  const messages = (continuation) => [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_p_1', name: 'read', argumentsJson: '{"id":"n1"}' }], providerContinuation: continuation },
    { role: 'tool', callId: 'call_p_1', content: 'note contents' },
    { role: 'user', content: 'continue' },
  ]
  for (const tampered of [
    { ...base, nativeItems: undefined },
    { ...base, nativeItems: [base.nativeItems[0], { ...base.nativeItems[1], result: 'changed' }] },
    { ...base, nativeItems: [{ ...base.nativeItems[0], fingerprint: 'changed' }, base.nativeItems[1]] },
    { ...base, programCallers: [] },
    { ...base, programCallers: [{ call_id: 'call_p_1', caller: { type: 'program', caller_id: 'call_missing' } }] },
    { ...base, nativeProgrammaticFingerprint: 'tampered' },
    { ...base, nativeProgrammatic: undefined },
  ]) {
    await expect(model.prepare(request(messages(tampered)))).rejects.toMatchObject({
      modelFailure: { validation: { issues: [{ rule: 'native-replay', site: 'native' }] } },
    })
    expect(replayFixture.calls).toHaveLength(1)
  }
})

// ---------- Anthropic hosted code execution ----------

const codeRun = { type: 'server_tool_use', id: 'srvtoolu_1', name: 'code_execution', input: { code: 'const r = await read({id:"n1"});' } }
const codeResult = { type: 'code_execution_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'code_execution_result', stdout: 'done', stderr: '', return_code: 0, content: [] } }
const codeCaller = { type: 'code_execution_20260120', tool_id: 'srvtoolu_1' }
function anthropicTextFrames(text) {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ]
}
function anthropicPauseFrames({ includeContainer = true, includeCaller = true } = {}) {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 15, output_tokens: 1 }, ...(includeContainer ? { container } : {}) } },
    { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'code_execution', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ code: codeRun.input.code }) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_abc', name: 'read', input: {}, ...(includeCaller ? { caller: codeCaller } : {}) } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"id":"n1"}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', ...(includeContainer ? { container } : {}) }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ]
}
function anthropicFinalFrames(text) {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 20, output_tokens: 1 }, container } },
    { type: 'content_block_start', index: 0, content_block: codeResult },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', container }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]
}
function anthropicOtherFrames() {
  return [
    { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_other', name: 'other', input: {} } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ]
}
const anthropicProvider = (extra = {}) => ({
  displayName: 'Anthropic', protocol: 'anthropic-messages', baseURL: 'https://api.anthropic.com',
  apiKeyEnv: 'TEST_ANTHROPIC_KEY', models: [{ id: anthropicModel }], ...extra,
})

it('Anthropic hosted code execution opt-in reaches the official wire, executes only the ordinary handler, and replays container/callers across a durable next turn', async () => {
  const f = await productionFixture({
    providers: { anthropic: anthropicProvider({ nativeProgrammatic: { mode: anthropicMode, models: [anthropicModel] } }) },
    provider: 'anthropic', model: anthropicModel, sse: anthropicSse,
  })
  expect(f.binding.client.extensions.map((port) => port.capability)).toEqual([ANTHROPIC_MESSAGES_PROGRAMMATIC])
  f.responses.push(anthropicPauseFrames(), anthropicFinalFrames('Final answer'), anthropicTextFrames('Follow up.'))
  const sessionOptions = anthropicExtension({ programmaticOnly: ['write'], explicitDirect: true })
  let session = await f.openSession(f.binding, sessionOptions)
  try {
    await session.submit('turn-1', 'Use the note.')
    expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Final answer' })
    expect(f.calls).toHaveLength(2)
    expect(f.catalog.executed.read).toEqual([{ id: 'n1' }])
    expect(f.catalog.executed.write).toEqual([])
    expect(f.catalog.executed.other).toEqual([])
    const first = f.calls[0]
    expect(first.url).toBe('https://api.anthropic.com/v1/messages')
    expect(first.headers['x-api-key']).toBe('sk-ant-native-synthetic')
    expect(first.body).not.toHaveProperty('nativeProgrammatic')
    expect(first.body.container).toBeUndefined()
    expect(first.body.tools[0]).toEqual({ type: 'code_execution_20260120', name: 'code_execution' })
    const byName = Object.fromEntries(first.body.tools.filter((tool) => tool.name && tool.type === undefined).map((tool) => [tool.name, tool]))
    expect(byName.read).toMatchObject({ name: 'read', allowed_callers: ['direct', 'code_execution_20260120'] })
    expect(byName.write).toMatchObject({ name: 'write', allowed_callers: ['code_execution_20260120'] })
    expect(byName.other).toMatchObject({ name: 'other', allowed_callers: ['direct'] })
    expect(byName.read.defer_loading).toBeUndefined()

    expect(f.calls[1].body.container).toBe(container.id)
    expect(f.calls[1].body.tools).toEqual(first.body.tools)
    const [user0, assistant1, user2] = f.calls[1].body.messages
    expect(user0).toMatchObject({ role: 'user' })
    expect(assistant1).toEqual({
      role: 'assistant',
      content: [
        codeRun,
        { type: 'tool_use', id: 'toolu_abc', name: 'read', input: { id: 'n1' }, caller: codeCaller },
      ],
    })
    expect(user2).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_abc', content: 'note contents' }],
    })
  } finally { await session.close() }

  const conts = persistedContinuations(f.log, 'turn-1')
  expect(conts).toHaveLength(2)
  const [cont, finalCont] = conts
  expect(cont.nativeProgrammatic).toEqual({ mode: anthropicMode })
  expect(cont.nativeContainer).toEqual(container)
  expect(cont.nativeItems).toEqual([codeRun])
  expect(cont.programCallers).toEqual([{ call_id: 'toolu_abc', caller: codeCaller }])
  expect(typeof cont.nativeProgrammaticFingerprint).toBe('string')
  expect(cont.nativeProgrammaticFingerprint.length).toBeGreaterThan(16)
  expect(finalCont.nativeProgrammatic).toEqual({ mode: anthropicMode })
  expect(finalCont.nativeContainer).toEqual(container)
  expect(finalCont.nativeItems).toEqual([codeResult])
  expect(typeof finalCont.nativeProgrammaticFingerprint).toBe('string')

  await f.reopen()
  session = await f.openSession(f.binding, sessionOptions)
  try {
    await session.submit('turn-2', 'Follow up.')
    expect(await session.settled('turn-2')).toMatchObject({ status: 'completed', answer: 'Follow up.' })
    expect(f.calls).toHaveLength(3)
    const replay = f.calls[2].body
    expect(replay.container).toBe(container.id)
    expect(replay.tools).toEqual(f.calls[0].body.tools)
    expect(replay.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
    expect(replay.messages[1]).toEqual({
      role: 'assistant',
      content: [
        codeRun,
        { type: 'tool_use', id: 'toolu_abc', name: 'read', input: { id: 'n1' }, caller: codeCaller },
      ],
    })
    expect(replay.messages[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_abc', content: 'note contents' }],
    })
    expect(replay.messages[3]).toEqual({
      role: 'assistant',
      content: [codeResult, { type: 'text', text: 'Final answer' }],
    })
    expect(replay.messages[4]).toMatchObject({ role: 'user' })
    expect(f.catalog.executed.read).toEqual([{ id: 'n1' }])
  } finally { await session.close() }
})

it.each([
  ['absent', anthropicProvider()],
  ['unlisted-model', anthropicProvider({ nativeProgrammatic: { mode: anthropicMode, models: ['claude-sonnet-4-5'] } })],
])('Anthropic nativeProgrammatic %s stays on the ordinary wire even with host session opt-in', async (_name, provider) => {
  const f = await productionFixture({
    providers: { anthropic: provider }, provider: 'anthropic', model: anthropicModel, sse: anthropicSse,
  })
  expect(f.binding.client.extensions).toEqual([])
  f.responses.push(anthropicOtherFrames(), anthropicTextFrames('Ordinary finished.'))
  const session = await f.openSession(f.binding, anthropicExtension({ programmaticOnly: ['write'], explicitDirect: true }))
  try {
    await session.submit('turn-1', 'Use ordinary tool.')
    expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Ordinary finished.' })
    expect(f.calls).toHaveLength(2)
    expect(f.catalog.executed.other).toEqual([{}])
    expect(f.catalog.executed.read).toEqual([])
    expect(f.calls[0].body.tools).toEqual([
      { name: 'other', description: 'Other ordinary tool.', input_schema: { type: 'object', properties: {} } },
    ])
    expect(f.calls[0].serialized).not.toContain('code_execution')
    expect(f.calls[0].serialized).not.toContain('allowed_callers')
    expect(f.calls[0].body.container).toBeUndefined()
    expect(f.calls[1].body.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(f.calls[1].body.messages[1]).toEqual({
      role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_other', name: 'other', input: {} }],
    })
    expect(f.calls[1].body.messages[2]).toEqual({
      role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_other', content: 'other done' }],
    })
  } finally { await session.close() }
})

it('Anthropic cross-route fallback strips code execution items/container/callers while keeping ordinary tool use/result', async () => {
  const f = await productionFixture({
    providers: {
      anthropic: anthropicProvider({ nativeProgrammatic: { mode: anthropicMode, models: [anthropicModel] } }),
      'anthropic-plain': { ...anthropicProvider(), displayName: 'Anthropic plain' },
    },
    provider: 'anthropic', model: anthropicModel, sse: anthropicSse,
  })
  f.responses.push(anthropicPauseFrames(), anthropicFinalFrames('Final answer'))
  let session = await f.openSession(f.binding, anthropicExtension({ programmaticOnly: ['write'], explicitDirect: true }))
  try {
    await session.submit('turn-1', 'Use the note.')
    expect(await session.settled('turn-1')).toMatchObject({ status: 'completed', answer: 'Final answer' })
  } finally { await session.close() }
  await f.reopen()
  const plain = await f.resolve('anthropic-plain')
  expect(plain.client.extensions).toEqual([])
  f.responses.push(anthropicTextFrames('Portable answer.'))
  session = await f.openSession(plain, anthropicExtension({ programmaticOnly: ['write'], explicitDirect: true }))
  try {
    await session.submit('turn-2', 'Portable follow up.')
    expect(await session.settled('turn-2')).toMatchObject({ status: 'completed', answer: 'Portable answer.' })
    expect(f.calls).toHaveLength(3)
    const body = f.calls[2].body
    expect(body.container).toBeUndefined()
    expect(f.calls[2].serialized).not.toContain('server_tool_use')
    expect(f.calls[2].serialized).not.toContain('code_execution_tool_result')
    expect(f.calls[2].serialized).not.toContain('code_execution')
    expect(f.calls[2].serialized).not.toContain('allowed_callers')
    expect(f.calls[2].serialized).not.toContain('caller')
    expect(body.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
    expect(body.messages[1]).toEqual({
      role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_abc', name: 'read', input: { id: 'n1' } }],
    })
    expect(body.messages[2]).toEqual({
      role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_abc', content: 'note contents' }],
    })
    expect(body.messages[3]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'Final answer' }] })
  } finally { await session.close() }
})

it('Anthropic malformed provider pause and tampered/missing-container replay fail before handler execution or fetch', async () => {
  for (const frames of [anthropicPauseFrames({ includeContainer: false }), anthropicPauseFrames({ includeCaller: false })]) {
    const f = await productionFixture({
      providers: { anthropic: anthropicProvider({ nativeProgrammatic: { mode: anthropicMode, models: [anthropicModel] } }) },
      provider: 'anthropic', model: anthropicModel, sse: anthropicSse,
    })
    f.responses.push(frames)
    const session = await f.openSession(f.binding, anthropicExtension())
    try {
      await session.submit('turn-bad', 'Bad pause.')
      expect(await session.settled('turn-bad')).toMatchObject({ status: 'failed' })
      expect(f.calls).toHaveLength(1)
      expect(f.catalog.executed.read).toEqual([])
    } finally { await session.close() }
  }

  const f = await productionFixture({
    providers: { anthropic: anthropicProvider({ nativeProgrammatic: { mode: anthropicMode, models: [anthropicModel] } }) },
    provider: 'anthropic', model: anthropicModel, sse: anthropicSse,
  })
  f.responses.push(anthropicPauseFrames())
  const model = ihTextModel(f.binding.client)
  const signal = new AbortController().signal
  const request = (messages) => ({
    sessionId: 'native-programmatic-replay', inputId: 'replay', start: 1, messages,
    tools: f.catalog.wireTools,
    extension: bindProgrammatic(f.binding.client, ANTHROPIC_MESSAGES_PROGRAMMATIC, f.catalog.wireTools, { programmaticOnly: ['write'], explicitDirect: true }),
    signal,
  })
  const first = await model.generate(request([{ role: 'user', content: 'hello' }]), () => {})
  expect(first.type).toBe('tools')
  expect(first.calls).toMatchObject([{ id: 'toolu_abc', name: 'read' }])
  expect(f.calls).toHaveLength(1)
  const base = first.providerContinuation
  expect(base.nativeProgrammatic).toEqual({ mode: anthropicMode })
  expect(base.nativeItems).toEqual([codeRun])
  expect(base.nativeContainer).toEqual(container)
  expect(base.programCallers).toEqual([{ call_id: 'toolu_abc', caller: codeCaller }])
  const messages = (continuation) => [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'toolu_abc', name: 'read', argumentsJson: '{"id":"n1"}' }], providerContinuation: continuation },
    { role: 'tool', callId: 'toolu_abc', content: 'note contents' },
    { role: 'user', content: 'continue' },
  ]
  for (const tampered of [
    { ...base, nativeContainer: undefined },
    { ...base, nativeContainer: { ...container, id: 'container_other' } },
    { ...base, nativeContainer: { ...container, extra: true } },
    { ...base, nativeItems: [{ ...base.nativeItems[0], input: { code: 'changed()' } }] },
    { ...base, nativeItems: [] },
    { ...base, programCallers: [] },
    { ...base, programCallers: [{ call_id: 'toolu_abc', caller: { type: 'code_execution_20260120', tool_id: 'srvtoolu_unknown' } }] },
    { ...base, nativeProgrammaticFingerprint: 'tampered' },
    { ...base, nativeProgrammatic: undefined },
  ]) {
    await expect(model.prepare(request(messages(tampered)))).rejects.toMatchObject({
      modelFailure: { validation: { issues: [{ rule: 'native-replay', site: 'native' }] } },
    })
    expect(f.calls).toHaveLength(1)
  }
})
