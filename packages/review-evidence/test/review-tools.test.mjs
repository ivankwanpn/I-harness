import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { createReviewEvidence, createReviewTools, ReviewEvidenceError } from '@ih-neo/review-evidence'

function excerpt(id, offset, content, path = 'src/example.ts') {
  const bytes = Buffer.byteLength(content)
  const source = { path, version: 'synthetic-version', offset, bytes, totalBytes: offset + bytes + 50 }
  return { id, source, content }
}

function refuses(call, code) {
  try {
    call()
    expect.unreachable('expected a refusal')
  } catch (error) {
    expect(error).toBeInstanceOf(ReviewEvidenceError)
    expect(error.code).toBe(code)
    expect(error.message).toBe(code)
    expect(error.cause).toBeUndefined()
  }
}

describe('public review tool definitions', () => {
  const { definitions } = createReviewTools(createReviewEvidence([]))

  it('offers the same two closed schemas for every grant, including the nested cursor', () => {
    const evidence = createReviewEvidence([excerpt('granted', 20, 'sample')])
    expect(createReviewTools(evidence).definitions).toStrictEqual(definitions)
    expect(definitions.map((tool) => tool.name)).toEqual(['review_read', 'review_search'])
    for (const tool of definitions) {
      expect(tool.name).toMatch(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/)
      expect(tool.description).toContain('UTF-8')
    }
    const [read, search] = definitions.map((tool) => tool.inputSchema)
    const cursor = search.properties.cursor
    for (const schema of [read, search, cursor]) {
      expect(schema).toMatchObject({ type: 'object', additionalProperties: false })
    }
    expect(read.required).toEqual(['id'])
    expect(search.required).toEqual(['query'])
    expect(cursor.required).toEqual(['id', 'offset'])
    expect(Object.keys(read.properties)).toEqual(['id', 'offset', 'maxBytes'])
    expect(Object.keys(search.properties)).toEqual(['query', 'id', 'cursor', 'limit'])
    expect(cursor.properties).toEqual({ id: read.properties.id, offset: read.properties.offset })
    expect(read.properties.id).toMatchObject({ type: 'string' })
    expect(read.properties.offset).toMatchObject({ type: 'integer', minimum: 0 })
    expect(search.properties.id).toEqual(read.properties.id)
    expect(search.properties.query).toMatchObject({ type: 'string', minLength: 1 })
    expect(read.properties.maxBytes).toMatchObject({ type: 'integer', minimum: 1, maximum: 65_536 })
    expect(search.properties.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 32 })
    expect(() => { cursor.properties.offset.minimum = -1 }).toThrow()
    expect(() => { read.required.push('path') }).toThrow()
    expect(() => { definitions.pop() }).toThrow()
  })

  // Only the normal tool fields from Neo's five request bodies. The host tests the actual adapters.
  const functions = definitions.map(({ name, description, inputSchema }) => ({
    name, description, parameters: inputSchema,
  }))
  const envelopes = {
    chat: { tools: functions.map((fn) => ({ type: 'function', function: fn })) },
    responses: { tools: functions.map((fn) => ({ type: 'function', ...fn })) },
    messages: {
      tools: definitions.map(({ name, description, inputSchema }) => ({
        name, description, input_schema: inputSchema,
      })),
    },
    gemini: { tools: [{ functionDeclarations: functions }] },
    bedrock: {
      toolConfig: {
        tools: definitions.map(({ name, description, inputSchema }) => ({
          toolSpec: { name, description, inputSchema: { json: inputSchema } },
        })),
      },
    },
  }
  for (const [protocol, body] of Object.entries(envelopes)) {
    const json = JSON.stringify(body)
    it(`${protocol} preserves both schemas once in ${Buffer.byteLength(json)} UTF-8 bytes`, () => {
      expect(JSON.parse(json)).toStrictEqual(body)
      for (const { name, inputSchema } of definitions) {
        expect(json).toContain(JSON.stringify(name))
        expect(json.split(JSON.stringify(inputSchema))).toHaveLength(2)
      }
    })
  }
})

describe('model-visible JSON pages', () => {
  it('replays absolute UTF-8 pages without losing a scalar, duplicating a match or crossing a grant', () => {
    const chunks = ['a界', '🌱', '\r\n"\\']
    const repeats = 9
    const content = chunks.join('').repeat(repeats)
    const pages = chunks.length * repeats
    const files = [excerpt('a', 901, content), excerpt('b', 17, content)]
    const { execute } = createReviewTools(createReviewEvidence(files))
    const hits = []
    for (const { id, source } of files) {
      let args = { id, maxBytes: 4 }
      let reconstructed = ''
      for (let i = 0; i < pages; i++) {
        const offset = source.offset + i * 4
        const text = execute('review_read', args)
        expect(execute('review_read', args)).toBe(text)
        const page = JSON.parse(text)
        expect(page).toStrictEqual({
          id, offset, bytes: 4, content: chunks[i % chunks.length],
          ...(i + 1 < pages && { nextOffset: offset + 4 }),
        })
        reconstructed += page.content
        args = { ...args, offset: page.nextOffset }
        if (i % chunks.length === 0) hits.push({ id, offset: offset + 1, bytes: 7 })
      }
      expect(reconstructed).toBe(content)
    }

    const query = '界🌱'
    let args = { query, limit: 2 }
    for (let i = 0; i < hits.length; i += 2) {
      const text = execute('review_search', args)
      expect(execute('review_search', args)).toBe(text)
      const page = JSON.parse(text)
      const next = hits[i + 2]
      expect(page).toStrictEqual({
        matches: hits.slice(i, i + 2),
        ...(next && { nextCursor: { id: next.id, offset: next.offset } }),
      })
      for (const { id, offset, bytes } of page.matches) {
        const read = JSON.parse(execute('review_read', { id, offset, maxBytes: bytes }))
        expect(read.content).toBe(query)
      }
      args = { ...args, cursor: page.nextCursor }
    }
    expect(JSON.parse(execute('review_search', { id: 'b', query }))).toEqual({ matches: hits.slice(repeats) })
    refuses(() => execute('review_read', hits[0]), 'INVALID_REQUEST')
  })

  it('omits source metadata, surrounding text and repeated query bytes even at the maximum hit count', () => {
    const query = '🌱'.repeat(256)
    const path = 'src/' + 'long'.repeat(16_384) + '.ts'
    const file = excerpt('x', 10, query.repeat(33) + 'unrequested', path)
    const { execute } = createReviewTools(createReviewEvidence([file]))
    const text = execute('review_search', { query, limit: 32 })
    expect(Buffer.byteLength(text)).toBeLessThan(2_048)
    expect(JSON.parse(text)).toStrictEqual({
      matches: Array.from({ length: 32 }, (_, i) => ({ id: 'x', offset: 10 + i * 1_024, bytes: 1_024 })),
      nextCursor: { id: 'x', offset: 10 + 32 * 1_024 },
    })
    expect(JSON.parse(execute('review_read', { id: 'x', maxBytes: 4 }))).toStrictEqual({
      id: 'x', offset: 10, bytes: 4, content: '🌱', nextOffset: 14,
    })
    expect(execute('review_search', { query: 'long' })).toBe('{"matches":[]}')
    refuses(() => execute('review_search', { query: query + 'a' }), 'INVALID_REQUEST')
  })
})

describe('review tool authority', () => {
  it('refuses unknown operations, additional fields and executable arguments without reflecting input', () => {
    const { execute } = createReviewTools(createReviewEvidence([excerpt('a', 10, 'only')]))
    let touched = false
    const getter = { enumerable: true, get() { touched = true } }
    const proxy = new Proxy({ id: 'a' }, { ownKeys() { touched = true; return [] } })
    for (const name of ['review_list', 'dispose', 'read', 'constructor', '__proto__', 'private-tool']) {
      refuses(() => execute(name, { id: 'a' }), 'INVALID_REQUEST')
    }
    for (const args of [
      null, '{"id":"a"}', [{ id: 'a' }], proxy, Object.create({ id: 'a' }),
      { id: 'a', path: 'other.ts' }, { id: 'a', source: {} }, { id: 'a', version: 'v2' },
      Object.defineProperty({ id: 'a' }, 'offset', getter),
      JSON.parse('{"id":"a","__proto__":{"maxBytes":1}}'),
    ]) refuses(() => execute('review_read', args), 'INVALID_REQUEST')
    for (const extra of [
      { id: undefined }, { path: '*' }, { glob: '**' }, { regex: true }, { command: 'private' },
      { cursor: { id: 'a', offset: 10, path: 'other.ts' } },
      { cursor: Object.defineProperty({ id: 'a' }, 'offset', getter) },
      { cursor: proxy }, { limit: 33 },
    ]) refuses(() => execute('review_search', { query: 'o', ...extra }), 'INVALID_REQUEST')
    expect(touched).toBe(false)
    expect(JSON.parse(execute('review_read', { id: 'a' })).content).toBe('only')
  })

  it('keeps unknown sources, cursor scope and invalid byte positions distinct', () => {
    const evidence = createReviewEvidence([excerpt('a', 9, '🌱'), excerpt('b', 13, '🌱')])
    const { execute } = createReviewTools(evidence)
    refuses(() => execute('review_read', { id: 'private-id' }), 'UNKNOWN_SOURCE')
    for (const offset of [8, 10, 13]) {
      refuses(() => execute('review_read', { id: 'a', offset }), 'INVALID_RANGE')
      const cursor = { id: 'a', offset }
      refuses(() => execute('review_search', { query: '🌱', cursor }), 'INVALID_RANGE')
    }
    refuses(() => execute('review_read', { id: 'a', maxBytes: 3 }), 'INVALID_RANGE')
    const { nextCursor } = JSON.parse(execute('review_search', { query: '🌱', limit: 1 }))
    expect(nextCursor).toEqual({ id: 'b', offset: 13 })
    refuses(() => execute('review_search', { id: 'a', query: '🌱', cursor: nextCursor }), 'UNKNOWN_SOURCE')
  })

  it.each(['CANCELLED', 'DISPOSED'])('invalidates retained calls and cursors on %s', (code) => {
    const controller = new AbortController()
    const evidence = createReviewEvidence([excerpt('x', 4, 'xx')], controller.signal)
    const { execute } = createReviewTools(evidence)
    const { nextOffset } = JSON.parse(execute('review_read', { id: 'x', maxBytes: 1 }))
    const { nextCursor } = JSON.parse(execute('review_search', { query: 'x', limit: 1 }))
    if (code === 'CANCELLED') controller.abort(new Error('private reason'))
    evidence.dispose()
    refuses(() => execute('review_read', { id: 'x', offset: nextOffset }), code)
    refuses(() => execute('review_search', { query: 'x', cursor: nextCursor }), code)
  })
})
