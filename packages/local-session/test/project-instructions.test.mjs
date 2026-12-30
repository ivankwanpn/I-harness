import { it, expect } from 'vitest'
import { projectGuidance } from '../src/project-instructions.mjs'
import { ihTextModel } from '@ih-neo/ih-text-model'
const controller = () => new AbortController()
const request = (signal) => ({
  inputId: 'turn',
  sessionId: 'session',
  start: 2,
  step: 2,
  signal,
  messages: [{ role: 'user', content: 'Question' }],
})
function host(values, options = {}) {
  const reads = [],
    notices = [],
    issued = []
  const guides = projectGuidance({
    workspace: 'workspace',
    kind: 'proposal',
    limit: 32 * 1024,
    openSource: async () => ({
      kind: 'proposal',
      revision: 'version',
      async read(path) {
        reads.push(path)
        const text = values[path]
        if (text === undefined) return
        return { path, version: 'file', offset: 0, totalBytes: Buffer.byteLength(text), content: text }
      },
    }),
    onNotice: (n) => notices.push(n),
    ...options,
  })
  const model = guides.wrap(
    {
      async generate(req) {
        issued.push(req)
        return { type: 'end' }
      },
      async prepare(req) {
        return {
          measurement: { bodyBytes: Buffer.byteLength(JSON.stringify(req.messages)) + 200 },
          generate: async () => {
            issued.push(req)
            return { type: 'end' }
          },
        }
      },
    },
    'host instructions',
  )
  return { guides, model, reads, notices, issued }
}
it('defers implicit reads under per-operation approval and keeps read-only side questions within their supplied snapshot', async () => {
  const { model, guides, reads, notices, issued } = host({
    'AGENTS.md': 'private style',
    'src/AGENTS.md': 'more style',
  })
  const req = { ...request(controller().signal), approval: 'ask-all' }
  await model.generate(req, () => {})
  const original = { content: JSON.stringify({ path: 'src/a.txt', content: 'approved content' }) }
  const tool = guides.afterTool({ definition: { name: 'read_file' }, execute: async () => original })
  expect(await tool.execute({ path: 'src/a.txt' }, { ...req, request: 3, callId: 'read' })).toBe(original)
  const write = guides.afterTool({
    effect: 'write',
    definition: { name: 'edit_file' },
    execute: async () => original,
  })
  expect(await write.execute({ path: 'src/a.txt' }, { ...req, request: 3, callId: 'write' })).toBe(original)
  await model.generate({ ...request(controller().signal), purpose: 'aside' }, () => {})
  expect(reads).toEqual([])
  expect(issued.map((r) => r.messages)).toEqual([req.messages, req.messages])
  expect(notices.map((n) => n.mode)).toEqual(['explicit-reads'])
})
it('pins only the issued candidate, including an omitted guide when it would exceed the real packet budget', async () => {
  const { model, issued, notices } = host(
    { 'AGENTS.md': 'format rules '.repeat(200) },
    { maxRequestBytes: 600 },
  )
  const req = request(controller().signal)
  await model.prepare(req)
  const chosen = await model.prepare(req)
  expect(notices).toEqual([])
  expect(issued).toEqual([])
  expect(chosen.measurement.bodyBytes).toBeLessThanOrEqual(600)
  await chosen.generate(() => {})
  await (await model.prepare({ ...req, step: 4 })).generate(() => {})
  expect(issued.every((r) => r.messages[0].content === 'Question')).toBe(true)
  expect(notices).toMatchObject([{ mode: 'request-budget', files: [{ path: 'AGENTS.md' }] }])
})
it('discovers instructions only for successful batch paths and keeps the original pages', async () => {
  const { model, guides, reads } = host({ 'src/AGENTS.md': 'src only', 'absent/AGENTS.md': 'not read' })
  const req = request(controller().signal)
  await model.generate(req, () => {})
  const content = JSON.stringify({ files: [
    { path: 'src/a', version: 'a'.repeat(64), content: 'text' },
    { path: 'src/a', duplicateOf: 0 },
    { path: 'absent/b', errorCode: 'FILE_NOT_FOUND' },
  ] })
  const tool = guides.afterTool({ definition: { name: 'read_files' }, execute: async () => ({ content }) })
  const result = await tool.execute({}, { ...req, request: 3, callId: 'batch' })
  expect(result.content).toBe(content)
  expect(JSON.parse(result.modelContext).files.map(f => f.text)).toEqual(['src only'])
  expect(reads).not.toContain('absent/AGENTS.md')
})

it('attaches a directory update once after successful tools, and keeps the first receipt and following mutations intact', async () => {
  const values = { 'src/AGENTS.md': 'use four spaces' }
  const { model, guides, issued } = host(values)
  const req = request(controller().signal)
  await model.generate(req, () => {})
  const ctx = { ...req, request: 3, callId: 'read' },
    raw = JSON.stringify({ path: 'src/a', revision: 'version', content: 'a' })
  const read = guides.afterTool({
    definition: { name: 'read_file' },
    execute: async () => ({ content: raw }),
  })
  const changed = JSON.stringify({ path: 'src/new', revision: 'next', operation: 'ack' })
  let writes = 0
  const write = guides.afterTool({
    effect: 'write',
    definition: { name: 'create_file' },
    execute: async () => {
      writes++
      return { content: changed }
    },
  })
  const a = await read.execute({}, ctx),
    b = await write.execute({}, { ...ctx, callId: 'write' })
  expect(a.content).toBe(raw)
  expect(JSON.parse(a.modelContext).files[0].text).toBe('use four spaces')
  expect(b).toEqual({ content: changed })
  expect(writes).toBe(1)
  const messages = [
    ...req.messages,
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'read', name: 'read_file', argumentsJson: '{}' },
        { id: 'write', name: 'create_file', argumentsJson: '{}' },
      ],
    },
    { role: 'tool', callId: 'read', content: JSON.stringify({ nextOffset: 40, revision: 4 }) },
    { role: 'tool', callId: 'write', content: b.content },
  ]
  await model.generate({ ...req, step: 6, messages }, () => {})
  const visible = JSON.parse(issued.at(-1).messages.find((m) => m.callId === 'read').content)
  expect(visible).toMatchObject({
    revision: 4,
    nextOffset: 40,
    modelContext: { files: [{ scope: 'src', text: 'use four spaces' }] },
  })
  delete values['src/AGENTS.md']
  const removal = await write.execute({}, { ...ctx, request: 7, callId: 'next' })
  expect(removal.content).toBe(changed)
  expect(writes).toBe(2)
  expect(JSON.parse(removal.modelContext).files).toMatchObject([{ scope: 'src', status: 'removed' }])
})
it('preserves a committed result when its optional tool context would exceed the next packet', async () => {
  const { model, guides, issued, notices } = host(
    { 'src/AGENTS.md': 'large project guide '.repeat(350) },
    { maxRequestBytes: 900 },
  )
  const req = request(controller().signal)
  await (await model.prepare(req)).generate(() => {})
  const content = JSON.stringify({ path: 'src/a', revision: 'new-commit', operation: 'published' })
  const op = guides.afterTool({
    effect: 'write',
    definition: { name: 'edit_file' },
    execute: async () => ({ content }),
  })
  const saved = await op.execute({}, { ...req, request: 3, callId: 'e' })
  expect(saved.content).toBe(content)
  expect(saved.modelContext).toContain('large project guide')
  const result = {
    role: 'tool',
    callId: 'e',
    content: JSON.stringify({ modelContext: JSON.parse(saved.modelContext), ...JSON.parse(content) }),
  }
  const step = {
    ...req,
    step: 5,
    messages: [
      ...req.messages,
      { role: 'assistant', content: '', toolCalls: [{ id: 'e', name: 'edit_file', argumentsJson: '{}' }] },
      result,
    ],
  }
  const prepared = await model.prepare(step)
  expect(prepared.measurement.bodyBytes).toBeLessThanOrEqual(900)
  await prepared.generate(() => {})
  expect(issued.at(-1).messages.at(-1).content).toBe(content)
  expect(notices.at(-1)).toMatchObject({ action: 'tool', mode: 'request-budget' })
})
it('retains the same workspace prefix and the original signed assistant block on a provider tool continuation', async () => {
  const values = { 'AGENTS.md': 'ROOT_WIRE', 'src/AGENTS.md': 'NESTED_WIRE' },
    wire = []
  const { guides } = host(values)
  const api = ihTextModel({
    async *stream(r) {
      wire.push(r)
      if (wire.length === 1) {
        yield { type: 'tool_call', call: { id: 'c', name: 'read_file', args: { path: 'src/a' } } }
        yield { type: 'end', providerContinuation: { opaque: 'retained-provider-state' } }
      } else {
        yield { type: 'text/chunk', text: 'ok' }
        yield { type: 'end' }
      }
    },
  })
  const req = {
    ...request(controller().signal),
    tools: [{ name: 'read_file', description: 'read', inputSchema: { type: 'object' } }],
  }
  const model = guides.wrap(api, 'stable host'),
    first = await model.generate(req, () => {})
  const read = guides.afterTool({
    definition: { name: 'read_file' },
    execute: async () => ({ content: '{"path":"src/a","content":"a"}' }),
  })
  const result = await read.execute({}, { ...req, request: 3, callId: 'c' })
  values['AGENTS.md'] = 'changed during turn'
  await model.generate(
    {
      ...req,
      step: 5,
      continuation: first.continuation,
      messages: [
        ...req.messages,
        { role: 'assistant', content: '', toolCalls: first.calls },
        { role: 'tool', callId: 'c', content: result.content },
      ],
    },
    () => {},
  )
  expect(wire[1].messages[0]).toEqual(wire[0].messages[0])
  expect(wire[1].messages[0].content.map((b) => b.text)).toEqual([
    expect.stringContaining('ROOT_WIRE'),
    'Question',
  ])
  expect(wire[1].messages[1].providerContinuation).toEqual({ opaque: 'retained-provider-state' })
  expect(JSON.parse(wire[1].messages[2].content).modelContext.files[0].text).toBe('NESTED_WIRE')
})

it('removes only its own instruction fields under budget pressure and preserves other host receipts', async () => {
  const { guides, model, issued } = host(
    { 'src/AGENTS.md': 'large project guide '.repeat(140) },
    { maxRequestBytes: 1100 },
  )
  const req = request(controller().signal)
  await (await model.prepare(req)).generate(() => {})
  const content = JSON.stringify({ path: 'src/a', revision: 'fixed', content: 'data' }),
    op = guides.afterTool({
      effect: 'read',
      definition: { name: 'read_file' },
      execute: async () => ({ content }),
    })
  const saved = await op.execute({}, { ...req, request: 3, callId: 'r' }),
    extras = { newFeature: { key: 'v1' }, toolNotice: { kind: 'repeat-tool', count: 3 } }
  const body = JSON.stringify({
    modelContext: { ...JSON.parse(saved.modelContext), ...extras },
    ...JSON.parse(content),
  })
  const step = {
    ...req,
    step: 5,
    messages: [
      ...req.messages,
      { role: 'assistant', content: '', toolCalls: [{ id: 'r', name: 'read_file', argumentsJson: '{}' }] },
      { role: 'tool', callId: 'r', content: body },
    ],
  }
  await (await model.prepare(step)).generate(() => {})
  expect(JSON.parse(issued.at(-1).messages.at(-1).content)).toEqual({
    modelContext: extras,
    ...JSON.parse(content),
  })
})

it('keeps prepended workspace guidance outside the measured completed dialogue and current turn', async () => {
  const shared = [
    { role: 'user', content: 'earlier request' },
    { role: 'assistant', content: 'committed reply' },
  ]
  for (const guided of [false, true]) {
    const { model, issued } = host(guided ? { 'AGENTS.md': 'Keep the ledger intact.' } : {})
    for (const prior of [[], shared]) {
      const r = {
        ...request(controller().signal),
        historyMessageCount: prior.length,
        messages: [...prior, { role: 'user', content: 'current' }],
      }
      const ready = await model.prepare(r)
      await ready.generate(() => {})
      const seen = issued.at(-1)
      expect(seen.historyMessageCount).toBe(prior.length + Number(guided))
      expect(seen.historyMessageOffset ?? 0).toBe(Number(guided))
      expect(seen.messages.slice(seen.historyMessageOffset ?? 0, seen.historyMessageCount)).toEqual(prior)
      expect(seen.messages.slice(seen.historyMessageCount)).toEqual([{ role: 'user', content: 'current' }])
      if (guided) expect(seen.messages[0].source).toBe('workspace')
      expect(r.historyMessageCount).toBe(prior.length)
    }
  }
})
