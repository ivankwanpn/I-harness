import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { closeSystemFetch } from '@ih-neo/http-transport'
import { localWorkspace, selectModel, withResource } from '@ih-neo/local-session'
import {
  OPENAI_RESPONSES_HOSTED_TOOL_SEARCH,
  OPENAI_RESPONSES_PROGRAMMATIC,
} from '@ih-neo/model-openai-responses'

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await closeSystemFetch()
})

const message = (text) => ({
  id: 'msg_1', type: 'message', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
})
function textFrames(text) {
  return [
    { type: 'response.output_item.added', output_index: 0, item: { ...message(text), status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: message(text) },
    { type: 'response.completed', response: { status: 'completed', output: [message(text)], usage: { input_tokens: 8, output_tokens: 2 } } },
  ]
}
const sse = (frames) => frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')

async function productionWorkspace(providerExtra, hostOptions) {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-native-composition-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'state')
  const config = path.join(root, 'config')
  await mkdir(workspace)
  await mkdir(config)
  await writeFile(path.join(config, 'settings.json'), JSON.stringify({
    llm: {
      providers: {
        openai: {
          displayName: 'OpenAI', protocol: 'openai-responses', baseURL: 'https://api.openai.com/v1',
          apiKeyEnv: 'TEST_OPENAI_KEY', models: [{ id: 'gpt-5.2' }], ...providerExtra,
        },
      },
      defaultModel: { provider: 'openai', model: 'gpt-5.2' },
    },
  }))
  await writeFile(path.join(config, 'credentials.json'), JSON.stringify({ refs: {} }))
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('TEST_OPENAI_KEY', 'sk-native-composition-synthetic')
  const calls = []
  vi.stubGlobal('fetch', vi.fn(async (input, init = {}) => {
    calls.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      headers: new Headers(init.headers),
      body: JSON.parse(init.body),
    })
    return new Response(sse(textFrames('Composed neutral extension finished.')), {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    })
  }))
  const ws = await localWorkspace(workspace, { home, ...hostOptions })
  return { ws, calls }
}

it('production localWorkspace legacy hosted tool-search alias selects the resolved canonical adapter port and reaches real wire through request.extension', async () => {
  const { ws, calls } = await productionWorkspace(
    { nativeToolSearch: { mode: 'hosted', models: ['gpt-5.2'] } },
    { nativeToolSearch: { mode: 'hosted' } },
  )
  await withResource(ws, async () => {
    const selected = await selectModel(ws.load, { profile: 'openai', model: 'gpt-5.2' })
    expect(selected.modelExtension).toEqual({ capability: OPENAI_RESPONSES_HOSTED_TOOL_SEARCH })
    expect(selected).not.toHaveProperty('nativeToolSearch')
    expect(selected).not.toHaveProperty('nativeProgrammatic')
    expect(selected.extensions.map((port) => port.capability)).toEqual([OPENAI_RESPONSES_HOSTED_TOOL_SEARCH])

    const location = ws.location('book')
    await withResource(await location.writer(false), async (log) =>
      withResource(await location.execute(log, selected), async (active) => {
        await active.submit('hosted-composition', 'Find an authorized tool.', selected)
        expect(await active.session.settled('hosted-composition')).toMatchObject({
          status: 'completed', answer: 'Composed neutral extension finished.',
        })
      }),
    )
  })
  expect(calls).toHaveLength(1)
  expect(calls[0].url).toBe('https://api.openai.com/v1/responses')
  expect(calls[0].headers.get('authorization')).toBe('Bearer sk-native-composition-synthetic')
  expect(calls[0].body.tools[0]).toEqual({ type: 'tool_search' })
  expect(calls[0].body.tools.some((tool) => tool.type === 'function' && tool.defer_loading === true)).toBe(true)
  expect(calls[0].body).not.toHaveProperty('extension')
  expect(calls[0].body).not.toHaveProperty('nativeToolSearch')
})

it('production localWorkspace legacy programmatic alias forwards opaque classification through the canonical port to real wire', async () => {
  const { ws, calls } = await productionWorkspace(
    { nativeProgrammatic: { mode: 'openai-hosted', models: ['gpt-5.2'] } },
    { nativeProgrammatic: { mode: 'openai-hosted', explicitDirect: true } },
  )
  await withResource(ws, async () => {
    const selected = await selectModel(ws.load, { profile: 'openai', model: 'gpt-5.2' })
    expect(selected.modelExtension).toEqual({ capability: OPENAI_RESPONSES_PROGRAMMATIC })
    expect(selected).not.toHaveProperty('nativeToolSearch')
    expect(selected).not.toHaveProperty('nativeProgrammatic')
    expect(selected.extensions.map((port) => port.capability)).toEqual([OPENAI_RESPONSES_PROGRAMMATIC])

    const location = ws.location('book')
    await withResource(await location.writer(false), async (log) =>
      withResource(await location.execute(log, selected), async (active) => {
        await active.submit('programmatic-composition', 'Use ordinary tools.', selected)
        expect(await active.session.settled('programmatic-composition')).toMatchObject({
          status: 'completed', answer: 'Composed neutral extension finished.',
        })
      }),
    )
  })
  expect(calls).toHaveLength(1)
  expect(calls[0].url).toBe('https://api.openai.com/v1/responses')
  expect(calls[0].body.tools[0]).toEqual({ type: 'programmatic_tool_calling' })
  const functions = calls[0].body.tools.filter((tool) => tool.type === 'function')
  expect(functions.length).toBeGreaterThan(0)
  expect(functions.some((tool) => tool.allowed_callers?.includes('programmatic'))).toBe(true)
  expect(functions.some((tool) => tool.allowed_callers?.join(',') === 'direct')).toBe(true)
  expect(calls[0].body).not.toHaveProperty('extension')
  expect(calls[0].body).not.toHaveProperty('nativeProgrammatic')
})
