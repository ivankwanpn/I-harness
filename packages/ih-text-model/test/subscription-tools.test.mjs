import { expect, it } from 'vitest'
import { ihTextModel } from '@ih-neo/ih-text-model'

const subscription = { protocol: 'openai-responses', billingKind: 'subscription' }
const readFile = {
  name: 'read_file',
  description: 'Read a page',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['path'],
    properties: {
      path: { type: 'string' },
      offset: { type: 'integer', minimum: 0 },
      maxBytes: { type: 'integer', minimum: 4, maximum: 65536 },
      version: { type: 'string' },
      inline: { type: 'boolean', description: 'Include the page verbatim' },
    },
  },
}
const findTools = {
  name: 'tool_search',
  description: 'Search by topic or select names',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: 'string' },
      names: { type: 'array', items: { type: 'string' } },
      offset: { type: 'integer', minimum: 0 },
    },
  },
}

async function exchange(tools, calls, { route = subscription, prepared = false } = {}) {
  const original = structuredClone(tools)
  let sent
  function capture(request) {
    // Another request can be using these definitions while this one is in flight.
    expect(tools).toStrictEqual(original)
    sent = structuredClone(request.tools)
  }
  async function* frames() {
    for (const call of calls) yield { type: 'tool_call', call: structuredClone(call) }
    yield { type: 'end' }
  }
  const model = ihTextModel({
    ...route,
    stream(request) {
      expect(prepared).toBe(false)
      capture(request)
      return frames()
    },
    async prepare(request) {
      expect(prepared).toBe(true)
      capture(request)
      return { stream: frames }
    },
  })
  const request = {
    sessionId: 'session',
    inputId: 'input',
    start: 0,
    messages: [{ role: 'user', content: 'Inspect the fixture' }],
    signal: new AbortController().signal,
    tools,
  }
  const reply = prepared
    ? await (await model.prepare(request)).generate(() => {})
    : await model.generate(request, () => {})
  expect(tools).toStrictEqual(original)
  expect(reply.type).toBe('tools')
  const received = reply.calls.map(({ id, name, argumentsJson }) => ({
    id,
    name,
    args: JSON.parse(argumentsJson),
  }))
  return { sent, received }
}

const first = {
  id: 'first',
  name: 'read_file',
  args: { path: 'fixture.txt', offset: 0, maxBytes: null, version: null, inline: false },
}

it.each([false, true])('projects the shared tool definitions (prepared=%s)', async (prepared) => {
  const { sent } = await exchange([readFile, findTools], [first], { prepared })
  expect(sent).toHaveLength(2)
  const [read, find] = sent
  expect(read.inputSchema.required.toSorted()).toEqual(['inline', 'maxBytes', 'offset', 'path', 'version'])
  expect(read.inputSchema.properties).toStrictEqual({
    path: { type: 'string' },
    offset: { type: ['integer', 'null'], minimum: 0 },
    maxBytes: { type: ['integer', 'null'], minimum: 4, maximum: 65536 },
    version: { type: ['string', 'null'] },
    inline: { type: ['boolean', 'null'], description: 'Include the page verbatim' },
  })
  expect(find.inputSchema.required.toSorted()).toEqual(['names', 'offset', 'query'])
  expect(find.inputSchema.properties).toStrictEqual({
    query: { type: ['string', 'null'] },
    names: { type: ['array', 'null'], items: { type: 'string' } },
    offset: { type: ['integer', 'null'], minimum: 0 },
  })
  for (const [tool, source] of [
    [read, readFile],
    [find, findTools],
  ]) {
    expect(tool).toMatchObject({
      name: source.name,
      description: source.description,
      inputSchema: { type: 'object', additionalProperties: false },
    })
  }
})

it.each([false, true])('restores read_file and tool_search arguments (prepared=%s)', async (prepared) => {
  const version = 'a'.repeat(64)
  const { received } = await exchange(
    [readFile, findTools],
    [
      first,
      {
        id: 'next',
        name: 'read_file',
        args: { path: 'fixture.txt', offset: 16, maxBytes: 8, version, inline: null },
      },
      {
        id: 'empty',
        name: 'read_file',
        args: { path: 'fixture.txt', offset: null, maxBytes: null, version: '', inline: null },
      },
      { id: 'topic', name: 'tool_search', args: { query: '', names: null, offset: 0 } },
      { id: 'exact', name: 'tool_search', args: { query: null, names: ['list_tasks'], offset: null } },
    ],
    { prepared },
  )
  expect(received).toStrictEqual([
    { id: 'first', name: 'read_file', args: { path: 'fixture.txt', offset: 0, inline: false } },
    { id: 'next', name: 'read_file', args: { path: 'fixture.txt', offset: 16, maxBytes: 8, version } },
    { id: 'empty', name: 'read_file', args: { path: 'fixture.txt', version: '' } },
    { id: 'topic', name: 'tool_search', args: { query: '', offset: 0 } },
    { id: 'exact', name: 'tool_search', args: { names: ['list_tasks'] } },
  ])
})

it('restores omission only at the promoted object paths and leaves other nulls for the tool', async () => {
  const options = {
    type: 'object',
    required: ['key', 'pinned'],
    properties: {
      key: { type: 'string' },
      pinned: { type: ['string', 'null'] },
      version: { type: ['string', 'null'] },
      untyped: { description: 'Any value' },
      mode: { type: 'string', enum: ['brief', 'full'] },
    },
  }
  const inspect = {
    name: 'inspect',
    description: 'Inspect options',
    inputSchema: { type: 'object', properties: { version: { type: ['string', 'null'] }, options } },
  }
  // Even invalid required values must reach tool validation. Only new placeholders mean omission.
  const originalNulls = { key: null, pinned: null, version: null, untyped: null, extra: null }
  const { sent, received } = await exchange([readFile, inspect], [
    { id: 'nested', name: 'inspect', args: { version: null, options: { ...originalNulls, mode: null } } },
    { id: 'absent', name: 'inspect', args: { options: null } },
    first,
  ])
  expect(received).toStrictEqual([
    { id: 'nested', name: 'inspect', args: { version: null, options: originalNulls } },
    { id: 'absent', name: 'inspect', args: {} },
    { id: 'first', name: 'read_file', args: { path: 'fixture.txt', offset: 0, inline: false } },
  ])
  const schema = sent[1].inputSchema
  expect(schema.required).toEqual(['options'])
  const nested = schema.properties.options
  expect(nested.type).toEqual(['object', 'null'])
  expect(nested.required.toSorted()).toEqual(['key', 'mode', 'pinned'])
  expect(nested.properties).toStrictEqual({
    ...options.properties,
    mode: { type: ['string', 'null'], enum: ['brief', 'full', null] },
  })
})

it('adds null to a non-null type union and preserves an already nullable union', async () => {
  const ref = { type: ['string', 'integer'] }
  const note = { type: ['string', 'null'] }
  const tool = {
    name: 'lookup',
    description: 'Look up a reference',
    inputSchema: { type: 'object', properties: { ref, note } },
  }
  const { sent, received } = await exchange([tool], [
    { id: 'lookup', name: 'lookup', args: { ref: null, note: null } },
  ])
  expect.soft(sent[0].inputSchema.required).toEqual(['ref'])
  expect.soft(sent[0].inputSchema.properties).toStrictEqual({
    ref: { type: ['string', 'integer', 'null'] },
    note,
  })
  expect(received).toStrictEqual([{ id: 'lookup', name: 'lookup', args: { note: null } }])
})

it.each([
  { protocol: 'openai-responses' },
  { protocol: 'openai-responses', billingKind: 'api-key' },
  { protocol: 'openai-compatible', billingKind: 'subscription' },
  { billingKind: 'subscription' },
])('preserves the original schema and arguments for %j', async (route) => {
  const { sent, received } = await exchange([readFile, findTools], [first], { route })
  expect(sent).toStrictEqual([readFile, findTools])
  expect(received).toStrictEqual([first])
})
