import { expect, it, vi } from 'vitest'
import {
  completedTextTurns,
  decodeTurnFact,
  openTextSession,
  replayTextHistory,
} from '@ih-neo/core'

const image = (overrides = {}) => ({
  sha256: 'a'.repeat(64),
  mediaType: 'image/png',
  bytes: 69,
  width: 1,
  height: 1,
  name: 'window.png',
  ...overrides,
})
const call = (id, name = 'observe') => ({ id, name, argumentsJson: '{}' })
const definition = (name = 'observe') => ({
  name,
  description: 'fixture',
  inputSchema: { type: 'object' },
})

function journal(prefix = []) {
  const data = structuredClone(prefix),
    listeners = new Set()
  const store = {
    sessionId: 's',
    supportsToolFacts: true,
    read: vi.fn(async () => data.slice()),
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    append: vi.fn(async (after, fact) => {
      if (after !== data.length) throw Error('wrong revision')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      data.push(record)
      for (const fn of listeners) fn(record)
      return record
    }),
  }
  return { data, store }
}

it('commits validated tool-result images without changing content and replays them to the next turn', async () => {
  const ref = image()
  const j = journal(),
    requests = []
  const observe = {
    definition: definition(),
    effect: 'read',
    execute: vi.fn(async () => ({ content: '{"window":"main","ok":true}', images: [ref] })),
  }
  const model = {
    async generate(request, emit) {
      requests.push(structuredClone({ inputId: request.inputId, messages: request.messages }))
      const last = request.messages.at(-1)
      if (request.inputId === 'second' && last.role === 'user') {
        emit('second answer')
        return { type: 'end' }
      }
      if (last.role === 'tool') {
        emit('observed')
        return { type: 'end' }
      }
      return { type: 'tools', calls: [call('shot-1')] }
    },
  }
  const session = await openTextSession(j.store, model, { tools: [observe] })
  try {
    await session.submit('first', 'look at the window')
    expect((await session.settled('first')).answer).toBe('observed')
    const result = j.data.find((record) => record.fact.type === 'tool/result')
    expect(result.fact).toEqual({
      type: 'tool/result',
      inputId: 'first',
      start: 2,
      request: 3,
      callId: 'shot-1',
      content: '{"window":"main","ok":true}',
      images: [ref],
    })
    expect(JSON.stringify(result.fact)).not.toContain('base64')
    const liveImages = session.snapshot().messages.at(-2).images
    expect(Object.isFrozen(liveImages)).toBe(true)
    expect(Object.isFrozen(liveImages[0])).toBe(true)

    // The next model step sees the tool message with its original JSON text and image references.
    const afterTool = requests.find((r) => r.messages.at(-1).role === 'tool')
    expect(afterTool.messages.at(-1)).toEqual({
      role: 'tool',
      content: '{"window":"main","ok":true}',
      callId: 'shot-1',
      images: [ref],
    })
    expect(session.snapshot().messages.at(-2)).toEqual(afterTool.messages.at(-1))
    expect(replayTextHistory(j.data).messages.at(-2)).toEqual(afterTool.messages.at(-1))
    expect(completedTextTurns(j.data)[0].messages.at(-2)).toEqual(afterTool.messages.at(-1))

    // A later input replays the completed exchange with the same durable reference.
    await session.submit('second', 'what changed?')
    await session.settled('second')
    const second = requests.find((r) => r.inputId === 'second' && r.messages.at(-1).role === 'user')
    expect(second.messages).toContainEqual({
      role: 'tool',
      content: '{"window":"main","ok":true}',
      callId: 'shot-1',
      images: [ref],
    })
  } finally {
    await session.close()
  }

  // Cold replay from only the committed facts produces the same model-visible messages.
  const reopened = await openTextSession(j.store, model, { tools: [observe] })
  try {
    expect(reopened.snapshot()).toEqual(replayTextHistory(j.data))
  } finally {
    await reopened.close()
  }
})

it('owns copied tool images so later mutations cannot rewrite committed history', async () => {
  const ref = image(),
    refs = [ref]
  const j = journal()
  const observe = {
    definition: definition(),
    effect: 'read',
    execute: async () => ({ content: 'captured', images: refs }),
  }
  let steps = 0
  const session = await openTextSession(
    j.store,
    {
      async generate(request, emit) {
        if (++steps === 1) return { type: 'tools', calls: [call('one')] }
        emit('done')
        return { type: 'end' }
      },
    },
    { tools: [observe] },
  )
  try {
    await session.submit('first', 'take a picture')
    await session.settled('first')
    refs.length = 0
    ref.name = 'changed.png'
    ref.sha256 = 'b'.repeat(64)
    const result = j.data.find((record) => record.fact.type === 'tool/result')
    expect(result.fact.images).toEqual([
      {
        sha256: 'a'.repeat(64),
        mediaType: 'image/png',
        bytes: 69,
        width: 1,
        height: 1,
        name: 'window.png',
      },
    ])
    expect(replayTextHistory(j.data).messages.at(-2).images).toEqual(result.fact.images)
  } finally {
    await session.close()
  }
})

it.each([
  ['non-array', 'image'],
  ['empty name', [image({ name: '' })]],
  ['path-like name', [image({ name: '../secret.png' })]],
  ['bad digest', [image({ sha256: 'A'.repeat(64) })]],
  ['unknown media', [image({ mediaType: 'image/svg+xml' })]],
  ['zero bytes', [image({ bytes: 0 })]],
  ['oversize dimension', [image({ width: 9000, height: 1 })]],
  ['oversize pixels', [image({ width: 5000, height: 5000 })]],
  ['too many', Array.from({ length: 11 }, (_, i) => image({ sha256: String(i).repeat(64) }))],
  ['extra fields', [{ ...image(), path: 'C:\\secret.png' }]],
  ['missing fields', [{ sha256: 'a'.repeat(64), mediaType: 'image/png' }]],
])('rejects invalid tool image metadata (%s) without committing a result', async (_, images) => {
  const j = journal()
  const observe = {
    definition: definition(),
    effect: 'read',
    execute: async () => ({ content: 'captured', images }),
  }
  let steps = 0
  const session = await openTextSession(
    j.store,
    {
      async generate(request, emit) {
        if (++steps === 1) return { type: 'tools', calls: [call('one')] }
        emit('done')
        return { type: 'end' }
      },
    },
    { tools: [observe] },
  )
  try {
    await session.submit('first', 'take a picture')
    expect(await session.settled('first')).toMatchObject({ status: 'failed', code: 'INVALID_TOOL_RESULT' })
    expect(j.data.some((record) => record.fact.type === 'tool/result')).toBe(false)
  } finally {
    await session.close()
  }
})

it('normalizes an empty tool image list to a result without images', async () => {
  const j = journal()
  const session = await openTextSession(
    j.store,
    {
      async generate(request, emit) {
        if (request.messages.at(-1).role === 'user') return { type: 'tools', calls: [call('one')] }
        expect(request.messages.at(-1)).toEqual({ role: 'tool', content: 'text only', callId: 'one' })
        emit('done')
        return { type: 'end' }
      },
    },
    {
      tools: [{ definition: definition(), effect: 'read', execute: async () => ({ content: 'text only', images: [] }) }],
    },
  )
  try {
    await session.submit('first', 'take a picture')
    expect((await session.settled('first')).status).toBe('completed')
    expect(j.data.find((record) => record.fact.type === 'tool/result').fact).toEqual({
      type: 'tool/result',
      inputId: 'first',
      start: 2,
      request: 3,
      callId: 'one',
      content: 'text only',
    })
  } finally {
    await session.close()
  }
})

it('drops attempted images on tool refusals and holds outcome-unknown without persisting them', async () => {
  const ref = image()
  const j = journal()
  const refuse = {
    definition: definition('refuse'),
    effect: 'read',
    execute: async () => ({ content: 'not ready', errorCode: 'NOT_READY', images: [ref] }),
  }
  const unknown = {
    definition: definition('unknown'),
    effect: 'write',
    execute: async () => ({
      content: 'unknown outcome',
      errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
      outcomeUnknown: true,
      images: [ref],
    }),
  }
  let step = 0
  const session = await openTextSession(
    j.store,
    {
      async generate(request, emit) {
        if (request.inputId === 'refusal' && request.messages.at(-1).role === 'user')
          return { type: 'tools', calls: [call('r1', 'refuse')] }
        if (request.inputId === 'unknown' && request.messages.at(-1).role === 'user')
          return { type: 'tools', calls: [call('u1', 'unknown')] }
        emit('done')
        return { type: 'end' }
      },
    },
    { tools: [refuse, unknown] },
  )
  try {
    await session.submit('refusal', 'try')
    expect((await session.settled('refusal')).status).toBe('completed')
    const refused = j.data.find((record) => record.fact.type === 'tool/result')
    expect(refused.fact).toEqual({
      type: 'tool/result',
      inputId: 'refusal',
      start: 2,
      request: 3,
      callId: 'r1',
      content: 'not ready',
      errorCode: 'NOT_READY',
    })
    expect(replayTextHistory(j.data).messages.at(-2)).toEqual({
      role: 'tool',
      content: 'not ready',
      callId: 'r1',
      isError: true,
      errorCode: 'NOT_READY',
    })

    await session.submit('unknown', 'try')
    await expect(session.settled('unknown')).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
    const held = j.data.find((record) => record.fact.type === 'tool/result' && record.fact.inputId === 'unknown')
    expect(held.fact).toEqual({
      type: 'tool/result',
      inputId: 'unknown',
      start: j.data.find((r) => r.fact.type === 'turn/start' && r.fact.inputId === 'unknown').revision,
      request: j.data.find((r) => r.fact.type === 'tool/request' && r.fact.inputId === 'unknown').revision,
      callId: 'u1',
      content: 'unknown outcome',
      errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
    })
    expect(JSON.stringify(j.data)).not.toContain(ref.sha256)
  } finally {
    await session.close()
  }
})

it('never attaches images to provider refusals such as unavailable or denied calls', async () => {
  const j = journal()
  const denied = {
    definition: definition('change'),
    effect: 'write',
    execute: vi.fn(async () => ({ content: 'changed', images: [image()] })),
  }
  let steps = 0
  const session = await openTextSession(
    j.store,
    {
      async generate(request, emit) {
        if (request.messages.at(-1).role === 'user' && ++steps === 1)
          return { type: 'tools', calls: [call('d1', 'change')] }
        emit('done')
        return { type: 'end' }
      },
    },
    { tools: [denied], requestApproval: async () => 'deny' },
  )
  try {
    await session.submit('first', 'change it', { approval: 'ask-all' })
    expect((await session.settled('first')).status).toBe('completed')
    const result = j.data.find((record) => record.fact.type === 'tool/result')
    expect(result.fact).toMatchObject({ errorCode: 'TOOL_APPROVAL_DENIED', content: 'The user declined this tool call.' })
    expect(result.fact).not.toHaveProperty('images')
    expect(denied.execute).not.toHaveBeenCalled()
  } finally {
    await session.close()
  }
})

it('validates persisted tool-result images on every replay boundary', () => {
  const ref = image()
  const base = [
    { revision: 1, fact: { type: 'input/admitted', inputId: 'i', text: 'look' } },
    { revision: 2, fact: { type: 'turn/start', inputId: 'i' } },
    {
      revision: 3,
      fact: {
        type: 'tool/request',
        inputId: 'i',
        start: 2,
        text: '',
        calls: [call('c1')],
      },
    },
  ]
  const result = (extra = {}) => ({
    type: 'tool/result',
    inputId: 'i',
    start: 2,
    request: 3,
    callId: 'c1',
    content: '{"ok":true}',
    ...extra,
  })
  const accepted = [
    ...base,
    { revision: 4, fact: result({ images: [ref] }) },
    { revision: 5, fact: { type: 'turn/end', inputId: 'i', start: 2, answer: 'done' } },
  ]
  expect(replayTextHistory(accepted).messages.at(-2)).toEqual({
    role: 'tool',
    content: '{"ok":true}',
    callId: 'c1',
    images: [ref],
  })
  expect(Object.isFrozen(decodeTurnFact(result({ images: [ref] })).images)).toBe(true)

  for (const fact of [
    result({ images: [{ ...ref, sha256: 'not-a-digest' }] }),
    result({ images: [] }),
    result({ images: [ref], extra: true }),
    result({ images: [ref], errorCode: 'TOOL_APPROVAL_DENIED' }),
    result({ images: [ref], errorCode: 'NOT_READY' }),
    result({ images: [ref], errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN' }),
    result({ images: [{ ...ref, path: 'C:\\arbitrary.png' }] }),
    result({ images: [image({ bytes: 20 * 1024 * 1024 })] }),
  ]) {
    expect(() => decodeTurnFact(fact)).toThrow('Invalid text-session history')
    expect(() => replayTextHistory([...base, { revision: 4, fact }])).toThrow()
  }
})

it('keeps tool images when a paged result view replaces the inline text', async () => {
  const ref = image()
  const seen = [],
    presented = []
  const j = journal()
  const big = 'x'.repeat(40 * 1024)
  const present = vi.fn((revision, tool, result) => {
    presented.push({ revision, tool, content: result.content, images: result.images })
    return JSON.stringify({ excerpt: true, head: 'short excerpt' })
  })
  const model = {
    async generate(request, emit) {
      seen.push(structuredClone(request.messages))
      if (request.messages.at(-1).role === 'user') return { type: 'tools', calls: [call('c1')] }
      emit('done')
      return { type: 'end' }
    },
  }
  const session = await openTextSession(j.store, model, {
    tools: [{ definition: definition(), effect: 'read', execute: async () => ({ content: big, images: [ref] }) }],
    openToolResultPages: () => ({
      reader: { definition: definition('read_tool_result'), execute: async () => ({ content: 'unused' }) },
      present,
    }),
  })
  try {
    await session.submit('first', 'look')
    await session.settled('first')
    const committed = j.data.find((record) => record.fact.type === 'tool/result').fact
    expect(committed.content).toBe(big)
    expect(committed.images).toEqual([ref])
    expect(present).toHaveBeenCalledOnce()
    expect(presented[0].images).toEqual([ref])
    const request = seen.find((messages) => messages.at(-1)?.role === 'tool')
    expect(request.at(-1)).toEqual({
      role: 'tool',
      content: JSON.stringify({ excerpt: true, head: 'short excerpt' }),
      callId: 'c1',
      images: [ref],
    })
  } finally {
    await session.close()
  }
})

it('hands durable tool images to active-turn projections alongside the original result', async () => {
  const ref = image()
  const j = journal()
  const captured = []
  const model = {
    activeContextReset: 'stateless',
    async prepare(request) {
      return {
        measurement: {
          coverage: 'complete',
          bodyBytes: 100,
          estimatedInputTokens: 100,
          inputCeilingTokens: 10,
        },
        generate: (emit) => model.generate(request, emit),
      }
    },
    async generate(request, emit) {
      if (request.messages.at(-1).role === 'user') return { type: 'tools', calls: [call('c1')] }
      emit('done')
      return { type: 'end' }
    },
  }
  const session = await openTextSession(j.store, model, {
    tools: [
      {
        definition: definition(),
        effect: 'read',
        execute: async () => ({ content: '{"ok":true}', images: [ref] }),
      },
    ],
    openActiveTurnWindow: () => ({
      reader: { definition: definition('read_turn_evidence'), execute: async () => ({ content: 'unused' }) },
      prepare(input) {
        captured.push(input)
        return undefined
      },
    }),
  })
  try {
    await session.submit('first', 'look')
    expect((await session.settled('first')).status).toBe('completed')
    expect(captured).toHaveLength(1)
    const toolEntry = captured[0].entries.find((entry) => entry.message.role === 'tool')
    expect(toolEntry.message).toMatchObject({ role: 'tool', content: '{"ok":true}', images: [ref] })
    expect(toolEntry.originalResult).toMatchObject({
      callId: 'c1',
      content: '{"ok":true}',
      images: [ref],
    })
  } finally {
    await session.close()
  }
})
