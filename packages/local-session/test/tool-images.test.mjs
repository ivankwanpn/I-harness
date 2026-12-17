import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource, publishToolImages, inspectToolImages } from '@ih-neo/local-session'
import { closeSystemFetch } from '@ih-neo/http-transport'
import { selectModel } from '../src/model.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { PNG, GIF } from '../../../test/fixtures/images.mjs'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
afterEach(async () => {
  vi.unstubAllEnvs()
  await closeSystemFetch()
})

async function fixture() {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-tool-images-'))
  onTestFinished(() => scratch.remove())
  const workspace = path.join(scratch.path, 'project'),
    home = path.join(scratch.path, 'state')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, { home })
  onTestFinished(() => ws.close())
  return { ws, workspace, home }
}

function observeTool(ws, payloads) {
  return {
    definition: {
      name: 'observe_image',
      description: 'Capture a fixture window image for inspection.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    effect: 'read',
    async execute(_args, context) {
      const refs = await ws.publishToolImages(context.sessionId, payloads, context.signal)
      return { content: JSON.stringify({ window: 'main', ok: true }), images: refs }
    },
  }
}

it('validates host-generated image buffers through the shared decoder and requires the active writer', async () => {
  const { ws, workspace } = await fixture()
  const pngBytes = Buffer.from(PNG, 'base64')
  const checked = await inspectToolImages([{ mediaType: 'image/png', bytes: pngBytes, name: 'window.png' }])
  expect(checked).toHaveLength(1)
  expect(checked[0].ref).toEqual({
    sha256: hash(pngBytes),
    mediaType: 'image/png',
    bytes: pngBytes.length,
    width: 5,
    height: 3,
    name: 'window.png',
  })
  const canonical = await inspectToolImages([{ mediaType: 'image/gif', dataBase64: GIF, name: 'clip.gif' }])
  expect(canonical[0].ref).toMatchObject({ mediaType: 'image/gif', width: 3, height: 5, name: 'clip.gif' })
  await expect(
    inspectToolImages([{ mediaType: 'image/png', bytes: Buffer.from('not an image') }]),
  ).rejects.toMatchObject({ code: 'INVALID_IMAGE_ATTACHMENT' })
  await expect(
    inspectToolImages([{ mediaType: 'image/png', dataBase64: GIF, name: '../escape.png' }]),
  ).rejects.toMatchObject({ code: 'INVALID_IMAGE_ATTACHMENT' })
  await expect(
    inspectToolImages([
      { mediaType: 'image/png', bytes: pngBytes, path: path.join(workspace, 'outside.png') },
    ]),
  ).rejects.toMatchObject({ code: 'INVALID_IMAGE_ATTACHMENT' })
  await expect(inspectToolImages([])).rejects.toMatchObject({ code: 'INVALID_IMAGE_ATTACHMENT' })

  // Publishing requires an executing session writer; validation never falls back to a filesystem path.
  await expect(
    publishToolImages(ws, 'not-open', [{ mediaType: 'image/png', bytes: pngBytes }]),
  ).rejects.toMatchObject({ code: 'IMAGE_WRITER_REQUIRED' })
  await expect(
    ws.publishToolImages('not-open', [{ mediaType: 'image/png', bytes: Buffer.from('broken') }]),
  ).rejects.toMatchObject({ code: 'INVALID_IMAGE_ATTACHMENT' })
})

it('publishes validated tool images, projects them to the model, and hydrates and reconciles them on replay', async () => {
  const { ws } = await fixture()
  const sessionId = 'images'
  const model = (callTool) => {
    const wires = []
    return {
      wires,
      client: {
        imageInput: true,
        async *stream(wire) {
          wires.push(wire)
          if (callTool && wire.messages.at(-1).role === 'user') {
            yield { type: 'tool_call', call: { id: 'shot-1', name: 'observe_image', args: {} } }
          } else {
            yield { type: 'text/chunk', text: callTool ? 'I can see the main window.' : 'follow-up answer' }
          }
          yield { type: 'end' }
        },
      },
    }
  }
  const first = model(true)
  const location = ws.location(sessionId)
  const payload = [{ mediaType: 'image/png', bytes: Buffer.from(PNG, 'base64'), name: 'window.png' }]
  const expectedRef = (
    await ws.inspectImages([{ mediaType: 'image/png', dataBase64: PNG, name: 'window.png' }])
  )[0].ref
  let facts = []
  let orphanRef
  await withResource(await location.writer(false), async (log) => {
    await withResource(
      await location.execute(log, first.client, { operatorTools: () => [observeTool(ws, payload)] }),
      async (active) => {
        await active.submit('turn-1', 'look at the app')
        expect((await active.session.settled('turn-1')).status).toBe('completed')
        // Stage an extra generated image that no committed result references.
        orphanRef = await ws.publishToolImages(sessionId, [
          { mediaType: 'image/gif', bytes: Buffer.from(GIF, 'base64'), name: 'orphan.gif' },
        ])
        facts = readTextJournal(log).map((record) => record.fact)
        // The committed tool result retains its exact JSON text and durable image refs.
        const result = facts.find((fact) => fact.type === 'tool/result')
        expect(result).toMatchObject({
          type: 'tool/result',
          callId: 'shot-1',
          content: '{"window":"main","ok":true}',
          images: [expectedRef],
        })
        expect(JSON.stringify(result)).not.toContain(PNG)
        // The session image store returns the validated original bytes by content address.
        const stored = await ws.images(sessionId).load(expectedRef)
        expect(stored).toEqual({ mediaType: 'image/png', dataBase64: PNG, name: 'window.png' })
        await expect(ws.images(sessionId).load(orphanRef[0])).resolves.toMatchObject({ dataBase64: GIF })
      },
    )
  })
  expect(first.wires).toHaveLength(2)
  const toolWire = first.wires[1].messages.find((message) => message.role === 'tool')
  expect(toolWire).toEqual({
    role: 'tool',
    toolCallId: 'shot-1',
    content: [
      { type: 'text', text: '{"window":"main","ok":true}' },
      { type: 'image', image: { mediaType: 'image/png', dataBase64: PNG, name: 'window.png' } },
    ],
  })
  expect(first.wires[1].messages.at(-1).role).toBe('tool')

  // Cold reopen: reconcile keeps the committed tool image and collects the unreferenced orphan.
  const second = model(false)
  await withResource(await location.writer(true), async (log) => {
    await withResource(await location.execute(log, second.client), async (active) => {
      await active.submit('turn-2', 'what is on the screen?')
      expect((await active.session.settled('turn-2')).status).toBe('completed')
    })
    facts = readTextJournal(log).map((record) => record.fact)
  })
  expect(facts.filter((fact) => fact.type === 'tool/result')).toHaveLength(1)
  await expect(ws.images(sessionId).load(expectedRef)).resolves.toMatchObject({ dataBase64: PNG })
  await expect(ws.images(sessionId).load(orphanRef[0])).rejects.toMatchObject({
    code: 'IMAGE_ATTACHMENT_MISSING',
  })
  const replayedTool = second.wires[0].messages.find((message) => message.role === 'tool')
  expect(replayedTool).toEqual({
    role: 'tool',
    toolCallId: 'shot-1',
    content: [
      { type: 'text', text: '{"window":"main","ok":true}' },
      { type: 'image', image: { mediaType: 'image/png', dataBase64: PNG, name: 'window.png' } },
    ],
  })
  expect(second.wires[0].messages.at(-1).role).not.toBe('tool')
})

it.each([
  ['chat', 'openai-compatible'],
  ['responses', 'openai-responses'],
  ['messages', 'anthropic-messages'],
  ['gemini', 'gemini'],
])('reaches the real %s adapter body as a provider tool image with its original text', async (protocol, expected) => {
  const packets = []
  const hasResult = (body) => {
    if (protocol === 'chat') return body.messages?.some((message) => message.role === 'tool')
    if (protocol === 'responses')
      return body.input?.some((item) => item.type === 'function_call_output' && item.call_id === 'shot-1')
    if (protocol === 'messages')
      return body.messages?.some(
        (message) =>
          Array.isArray(message.content) &&
          message.content.some((block) => block.type === 'tool_result' && block.tool_use_id === 'shot-1'),
      )
    return body.contents?.some((content) =>
      content.parts?.some((part) => part.functionResponse?.id === 'shot-1'),
    )
  }
  const peer = await startLocalModels({
    handleTool({ body }) {
      packets.push(body)
      if (!hasResult(body)) return { tool: 'observe_image', id: 'shot-1', args: {} }
      return { text: 'saw the image' }
    },
  })
  onTestFinished(() => peer.close())
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_PROTOCOL', protocol)
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-only')
  vi.stubEnv('IH_NEO_MODEL', 'fixture-vision')
  vi.stubEnv('IH_NEO_IMAGE_INPUT', '1')
  vi.stubEnv('IH_NEO_PROMPT_CACHE', 'off')
  const selected = await selectModel(async () => {
    throw Error('direct route must not load a legacy runtime')
  }, { model: 'fixture-vision' })
  expect(selected.protocol).toBe(expected)
  expect(selected.imageInput).toBe(true)
  const { ws } = await fixture()
  const location = ws.location('provider-images')
  await withResource(await location.writer(false), async (log) => {
    await withResource(
      await location.execute(log, selected, {
        operatorTools: () => [
          observeTool(ws, [{ mediaType: 'image/png', bytes: Buffer.from(PNG, 'base64'), name: 'window.png' }]),
        ],
      }),
      async (active) => {
        await active.submit('turn-1', 'look at the app')
        expect((await active.session.settled('turn-1')).status).toBe('completed')
      },
    )
  })
  await selected.dispose?.()
  expect(packets.length).toBeGreaterThanOrEqual(2)
  const second = packets.find(hasResult)
  expect(second).toBeDefined()
  const body = JSON.stringify(second)
  if (protocol === 'chat') {
    const messages = second.messages
    const tool = messages.find((message) => message.role === 'tool')
    expect(tool.tool_call_id).toBe('shot-1')
    expect(tool.content).toEqual([{ type: 'text', text: '{"window":"main","ok":true}' }])
    const companion = messages.find(
      (message) =>
        message.role === 'user' &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === 'text' && part.text.includes('Images from tool call')),
    )
    expect(companion.content).toEqual([
      { type: 'text', text: 'Images from tool call "shot-1":' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + PNG } },
    ])
  } else if (protocol === 'responses') {
    const output = second.input.find(
      (item) => item.type === 'function_call_output' && item.call_id === 'shot-1',
    )
    expect(output.output).toEqual([
      { type: 'input_text', text: '{"window":"main","ok":true}' },
      { type: 'input_image', image_url: 'data:image/png;base64,' + PNG },
    ])
  } else if (protocol === 'messages') {
    const blocks = second.messages.flatMap((message) =>
      Array.isArray(message.content) ? message.content : [],
    )
    expect(blocks).toContainEqual({
      type: 'tool_result',
      tool_use_id: 'shot-1',
      content: [
        { type: 'text', text: '{"window":"main","ok":true}' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
      ],
    })
  } else {
    const contents = second.contents
    const response = contents
      .flatMap((content) => content.parts ?? [])
      .find((part) => part.functionResponse?.id === 'shot-1')
    expect(response.functionResponse.response).toMatchObject({ window: 'main', ok: true })
    const images = contents
      .flatMap((content) => content.parts ?? [])
      .filter((part) => part.inlineData)
    expect(images).toEqual([{ inlineData: { mimeType: 'image/png', data: PNG } }])
    expect(body).toContain('Images from tool call')
  }
})
