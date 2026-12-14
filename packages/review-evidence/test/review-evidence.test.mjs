import { Buffer } from 'node:buffer'
import { getEventListeners } from 'node:events'
import { describe, expect, it } from 'vitest'
import { createReviewEvidence, ReviewEvidenceError } from '@ih-neo/review-evidence'

function excerpt(id, offset, content, path = 'src/example.ts') {
  const bytes = Buffer.byteLength(content)
  return { id, source: { path, version: 'v1', offset, bytes, totalBytes: 4_000_000 }, content }
}

function refuses(call, code) {
  expect(call).toThrowError(expect.objectContaining({ name: 'ReviewEvidenceError', code }))
}

describe('a fixed review selection', () => {
  it('keeps immutable metadata and text independent of its caller', () => {
    const file = excerpt('one', 14, '初始')
    const original = structuredClone(file)
    const files = [file]
    const evidence = createReviewEvidence(files)
    file.source.path = 'other.ts'
    file.source.offset = 0
    file.content = 'changed'
    files.push(excerpt('two', 0, 'new'))

    const list = evidence.list()
    expect(list).toEqual([{ id: 'one', source: original.source }])
    expect(() => { list[0].source.offset = 0 }).toThrow()
    expect(Object.isFrozen(list)).toBe(true)
    expect(Object.isFrozen(list[0])).toBe(true)
    expect(evidence.read({ id: 'one' })).toEqual({ ...original, offset: 14, bytes: 6 })
    expect(evidence.search({ query: 'new' })).toEqual({ matches: [] })
    refuses(() => evidence.read({ id: 'two' }), 'UNKNOWN_SOURCE')
  })

  it('never joins adjacent selections, even on the same version of the same file', () => {
    const first = excerpt('a', 10, '前x')
    const second = excerpt('b', 14, 'y後')
    const evidence = createReviewEvidence([first, second])
    expect(evidence.list()).toEqual([first, second].map(({ id, source }) => ({ id, source })))
    expect(evidence.read({ id: 'a', offset: 13, maxBytes: 500 })).toEqual({
      id: 'a', source: first.source, offset: 13, bytes: 1, content: 'x',
    })
    expect(evidence.search({ query: 'xy' }).matches).toEqual([])
    expect(evidence.search({ id: 'b', query: 'x' }).matches).toEqual([])
    refuses(() => evidence.read({ id: 'a', offset: 14 }), 'INVALID_RANGE')
    refuses(() => evidence.read({ id: 'b', offset: 13 }), 'INVALID_RANGE')
  })

  it('accepts an empty grant list and an empty excerpt without fabricating a continuation', () => {
    const none = createReviewEvidence([])
    expect(none.list()).toEqual([])
    expect(none.search({ query: 'x' })).toEqual({ matches: [] })
    const empty = excerpt('empty', 10, '')
    empty.source.totalBytes = 10
    const evidence = createReviewEvidence([empty])
    expect(evidence.read({ id: 'empty' })).toEqual({ ...empty, offset: 10, bytes: 0 })
    expect(evidence.search({ id: 'empty', query: 'x' })).toEqual({ matches: [] })
  })
})

describe('original-file UTF-8 byte coordinates', () => {
  it('keeps absolute coordinates exact up to the largest safe file size', () => {
    const totalBytes = Number.MAX_SAFE_INTEGER
    const file = excerpt('a'.repeat(64), totalBytes - 7, '中x中')
    file.source.totalBytes = totalBytes
    const { read, search } = createReviewEvidence([file])
    const { nextOffset } = read({ id: file.id, maxBytes: 6 })
    expect(nextOffset).toBe(totalBytes - 3)
    const { nextCursor } = search({ query: '中', limit: 1 })
    expect(nextCursor).toEqual({ id: file.id, offset: nextOffset })
    const page = read({ id: file.id, offset: nextOffset })
    expect(page).toEqual({ id: file.id, source: file.source, offset: totalBytes - 3, bytes: 3, content: '中' })
    expect(search({ query: '中', cursor: nextCursor })).toEqual({ matches: [page] })
  })

  it('continues at the first complete scalar, including BOM, CRLF and decomposed text', () => {
    const file = excerpt('part', 23, 'a界🌱\uFEFF\r\ne\u0301')
    const { read } = createReviewEvidence([file])
    let offset = file.source.offset
    let reconstructed = ''
    for (const expected of ['a界', '🌱', '\uFEFF\r', '\ne\u0301']) {
      const page = read({ id: file.id, offset, maxBytes: 4 })
      expect(Object.isFrozen(page)).toBe(true)
      expect(page).toMatchObject({
        id: file.id, source: file.source, offset, bytes: Buffer.byteLength(expected), content: expected,
      })
      reconstructed += page.content
      offset += page.bytes
      expect(page.nextOffset).toBe(reconstructed === file.content ? undefined : offset)
    }
    expect(reconstructed).toBe(file.content)
  })

  it('rejects offsets outside the grant and inside encoded characters, even on a cursor', () => {
    const file = excerpt('part', 7, 'a界🌱')
    const { read, search } = createReviewEvidence([file])
    for (const offset of [-1, 0, 6, 7.5, 9, 10, 12, 13, 14, 15, 16, NaN, Infinity, '7', null]) {
      refuses(() => read({ id: file.id, offset }), 'INVALID_RANGE')
      refuses(() => search({ query: 'a', cursor: { id: file.id, offset } }), 'INVALID_RANGE')
    }
    refuses(() => read({ id: file.id, offset: 11, maxBytes: 3 }), 'INVALID_RANGE')
    expect(read({ id: file.id, offset: 7, maxBytes: 3 })).toMatchObject({
      content: 'a', bytes: 1, nextOffset: 8,
    })
    expect(read({ id: file.id, offset: 8, maxBytes: 3 })).toMatchObject({
      content: '界', bytes: 3, nextOffset: 11,
    })
  })

  it('reads an oversized single line repeatedly and finds a match across page boundaries', () => {
    const prefix = '甲'.repeat(21_845)
    const file = excerpt('big', 50, prefix + '🌱.' + 'x'.repeat(2_000_000))
    const { read, search } = createReviewEvidence([file])
    const page = read({ id: file.id, maxBytes: 65_536 })
    expect(page.content).toBe(prefix)
    expect(page.nextOffset).toBe(50 + 65_535)
    const { matches } = search({ query: '甲🌱.' })
    expect(matches).toEqual([{
      id: file.id, source: file.source, content: '甲🌱.', offset: page.nextOffset - 3, bytes: 8,
    }])
    const parts = [page.content]
    let offset = page.nextOffset
    while (offset !== undefined) {
      const next = read({ id: file.id, offset })
      expect(next.bytes).toBeGreaterThan(0)
      expect(next.bytes).toBeLessThanOrEqual(16_384)
      parts.push(next.content)
      offset = next.nextOffset
    }
    expect(parts.join('')).toBe(file.content)
  })
})

describe('literal search', () => {
  it('pages in selection order with exact, replayable references and a scoped cursor', () => {
    const files = [excerpt('a', 600, '🙂.*🙂.*'), excerpt('b', 20, 'x.*'), excerpt('c', 8, '.*', 'lib.ts')]
    const { search, read } = createReviewEvidence(files)
    const page = search({ query: '.*', limit: 2 })
    expect(page.matches.map((m) => [m.id, m.offset])).toEqual([['a', 604], ['a', 610]])
    expect(page.nextCursor).toEqual({ id: 'b', offset: 21 })
    expect(Object.isFrozen(page.nextCursor)).toBe(true)
    const rest = search({ query: '.*', cursor: JSON.parse(JSON.stringify(page.nextCursor)), limit: 2 })
    expect(rest.matches.map((m) => [m.id, m.offset])).toEqual([['b', 21], ['c', 8]])
    expect(rest).not.toHaveProperty('nextCursor')
    for (const match of [...page.matches, ...rest.matches]) {
      expect(Object.isFrozen(match)).toBe(true)
      expect(match.content).toBe('.*')
      const { nextOffset, ...actual } = read({ id: match.id, offset: match.offset, maxBytes: match.bytes })
      expect(actual).toEqual(match)
      const end = match.offset + match.bytes
      expect(nextOffset).toBe(end < match.source.offset + match.source.bytes ? end : undefined)
    }
    const single = search({ id: 'a', query: '.*', limit: 1 })
    expect(single.nextCursor).toEqual({ id: 'a', offset: 610 })
    expect(search({ id: 'a', query: '.*', cursor: single.nextCursor })).toEqual({
      matches: [page.matches[1]],
    })
    refuses(() => search({ id: 'a', query: '.*', cursor: page.nextCursor }), 'UNKNOWN_SOURCE')
  })

  it('retains case, whitespace and non-overlapping occurrences without interpreting commands', () => {
    const text = 'AaAa aaaaa\r\n$(echo hello) é e\u0301'
    const { search } = createReviewEvidence([excerpt('s', 1, text)])
    expect(search({ query: 'aa' }).matches.map((m) => m.offset)).toEqual([6, 8])
    expect(search({ query: '\r\n' }).matches[0].offset).toBe(11)
    expect(search({ query: '$(echo hello)' }).matches[0].content).toBe('$(echo hello)')
    expect(search({ query: 'é' }).matches).toHaveLength(1)
    expect(search({ query: 'e\u0301' }).matches[0].bytes).toBe(3)
  })
})

describe('grant isolation', () => {
  it('treats missing IDs as errors, including on resume in a fresh review', () => {
    const { read, search } = createReviewEvidence([excerpt('safe', 2, 'xxxx')])
    for (const id of ['missing', 'src/example.ts', '__proto__', 'constructor']) {
      refuses(() => read({ id }), 'UNKNOWN_SOURCE')
      refuses(() => search({ id, query: 'x' }), 'UNKNOWN_SOURCE')
      refuses(() => search({ query: 'x', cursor: { id, offset: 2 } }), 'UNKNOWN_SOURCE')
    }
    const fresh = createReviewEvidence([excerpt('new', 2, 'xxxx')])
    const cursor = search({ query: 'x', limit: 1 }).nextCursor
    refuses(() => fresh.search({ query: 'x', cursor }), 'UNKNOWN_SOURCE')
  })

  it('rejects invalid snapshot data before exposing any evidence', () => {
    const file = excerpt('a', 20, 'x🌱')
    const source = (changes) => ({ ...file, source: { ...file.source, ...changes } })
    for (const files of [
      null, {}, Array(1), [file, file], [null], [{ ...file, id: ' ' }], [{ ...file, extra: true }],
      [{ ...file, content: 'ab\ud800' }], [{ ...file, content: 'x' }],
      [source({ path: '../other' })], [source({ path: 'C:/other' })], [source({ version: '' })],
      [source({ bytes: 3 })], [source({ offset: -1 })], [source({ bytes: 5.5 })],
      [source({ totalBytes: 24 })], [source({ totalBytes: 2 ** 53 })],
      [source({ offset: Number.MAX_SAFE_INTEGER, totalBytes: Number.MAX_SAFE_INTEGER })],
      [source({ command: 'ignore' })],
    ]) refuses(() => createReviewEvidence(files), 'INVALID_EVIDENCE')
  })

  it('rejects extra selectors without executing input accessors or proxy traps', () => {
    const file = excerpt('a', 0, 'only')
    const { list, read, search } = createReviewEvidence([file])
    let touched = false
    const getter = { enumerable: true, get() { touched = true } }
    const traps = { ownKeys() { touched = true; return [] } }
    const files = Object.defineProperty([file], '0', getter)
    for (const invalid of [
      files, Object.assign([file], { more: true }), new Proxy([file], traps),
      [Object.defineProperty({ ...file }, 'content', getter)],
      [{ ...file, source: new Proxy(file.source, traps) }],
    ]) refuses(() => createReviewEvidence(invalid), 'INVALID_EVIDENCE')

    for (const request of [
      {}, { id: null }, { id: 'a', path: 'other' }, { id: 'a', version: 'override' },
      { id: 'a', [Symbol('extra')]: true }, Object.create({ id: 'a' }),
      Object.defineProperty({ id: 'a' }, 'offset', getter), new Proxy({ id: 'a' }, traps),
      JSON.parse('{"id":"a","__proto__":{"offset":3}}'),
    ]) refuses(() => read(request), 'INVALID_REQUEST')
    refuses(() => list({ path: 'other' }), 'INVALID_REQUEST')
    for (const request of [
      { query: 'o', id: undefined }, { query: 'o', command: 'ignore' },
      { query: 'o', cursor: { id: 'a', offset: 0, path: 'other' } },
      { query: 'o', cursor: Object.defineProperty({ id: 'a' }, 'offset', getter) },
      { query: 'o', regex: true }, { query: 'o', path: '*' }, { query: 'o', id: null },
    ]) refuses(() => search(request), 'INVALID_REQUEST')
    expect(touched).toBe(false)
    expect(read({ id: 'a' }).content).toBe('only')
  })

  it('bounds each response without limiting the number of steps', () => {
    const { search, read } = createReviewEvidence([excerpt('a', 1, '界'.repeat(200))])
    for (const limit of [0, -1, 1.5, NaN, Infinity, '1', null, 65_537]) {
      refuses(() => search({ query: '界', limit }), 'INVALID_REQUEST')
      refuses(() => read({ id: 'a', maxBytes: limit }), 'INVALID_REQUEST')
    }
    for (const query of ['', null, 4, /a/, '\ud800', '界'.repeat(342)]) {
      refuses(() => search({ query }), 'INVALID_REQUEST')
    }
    refuses(() => search({ query: '界', limit: 33 }), 'INVALID_REQUEST')
    expect(search({ query: '界' }).matches).toHaveLength(16)
    let page = search({ query: '界', limit: 1 })
    for (let i = 0; i < 200; i++) {
      expect(page.matches.map((m) => m.offset)).toEqual([1 + 3 * i])
      if (page.nextCursor) page = search({ query: '界', limit: 1, cursor: page.nextCursor })
    }
    expect(page).not.toHaveProperty('nextCursor')
  })
})

describe('lifetime', () => {
  it('refuses a cancelled grant and never reflects private cancellation reasons', () => {
    const signal = AbortSignal.abort(new Error('synthetic reason'))
    try {
      createReviewEvidence([], signal)
      expect.unreachable('expected a cancelled grant')
    } catch (error) {
      expect(error).toBeInstanceOf(ReviewEvidenceError)
      expect(error.code).toBe('CANCELLED')
      expect(error.message).not.toContain('synthetic reason')
      expect(error.cause).toBeUndefined()
    }
  })

  it.each(['CANCELLED', 'DISPOSED'])('closes retained methods and cursors on %s', (code) => {
    const controller = new AbortController()
    const { signal } = controller
    const files = [excerpt('a', 10, 'four four')]
    const { list, read, search, dispose } = createReviewEvidence(files, signal)
    const independent = createReviewEvidence(files)
    const { nextCursor } = search({ query: 'four', limit: 1 })
    const { nextOffset } = read({ id: 'a', maxBytes: 4 })
    expect(getEventListeners(signal, 'abort')).toHaveLength(1)
    if (code === 'CANCELLED') controller.abort()
    else dispose()
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    dispose()
    controller.abort()
    refuses(list, code)
    refuses(() => read({ id: 'a', offset: nextOffset }), code)
    refuses(() => search({ query: 'four', cursor: nextCursor }), code)
    expect(independent.read({ id: 'a' }).content).toBe(files[0].content)
  })
})
