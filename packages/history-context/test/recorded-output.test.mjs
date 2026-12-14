import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import {
  createRecordedOutputIndex,
  openToolResultPages,
  recordedOutputCursorScope,
  recordedOutputRef,
} from '@ih-neo/history-context'

const root = { sessionId: 'source', birth: 'a'.repeat(64) }
const child = { sessionId: 'child', birth: 'b'.repeat(64) }
const anchor = (revision, digest = 'f') => revision + '.' + digest.repeat(64)
const indexFor = (records, owner = root, head = 200) =>
  createRecordedOutputIndex({ ...owner, headAnchor: anchor(head), records })

function native(revision, options) {
  return {
    sourceSessionId: root.sessionId,
    inputId: 'turn',
    start: 2,
    request: revision - 1,
    revision,
    requestAnchor: anchor(revision - 1),
    resultAnchor: anchor(revision),
    callId: 'call',
    tool: 'read_job',
    content: 'original-output-' + revision,
    provenance: 'native',
    ...options,
  }
}

const inherited = (revision, options) =>
  native(revision, { sourceBirth: root.birth, provenance: 'inherited-original', ...options })
const legacy = (revision, options) =>
  native(revision, {
    provenance: 'inherited-view',
    requestAnchor: undefined,
    resultAnchor: undefined,
    ...options,
  })
const list = (options) => ({ kind: 'list', ...options })
const find = (query, options) => ({ kind: 'find', query, ...options })
const read = (ref, options) => ({ kind: 'read', ref, ...options })
const missing = { kind: 'unavailable', reason: 'unavailable' }
const invalid = { kind: 'unavailable', reason: 'invalid-query' }
const stale = { kind: 'unavailable', reason: 'stale-cursor' }

it('links identical source anchors across native, cold and inherited-original views without exposing bodies', async () => {
  const source = native(10, { content: 'secret output', errorCode: 'JOB_FAILED', proposalToken: 'hidden' })
  const original = await indexFor([source])
  const reopened = await indexFor([{ ...source }], root, 201)
  const fork = await indexFor(
    [inherited(10, { content: source.content, errorCode: source.errorCode }), legacy(10)],
    child,
  )
  const foreign = await indexFor([], child)
  const ref = recordedOutputRef(root.birth, source.resultAnchor)
  expect(ref).toMatch(/^ro1\.[a-f0-9]{64}$/)
  expect(ref).not.toEqual(recordedOutputRef(child.birth, source.resultAnchor))
  const rows = (await original.page(list())).rows
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    ref,
    exact: true,
    status: 'error',
    errorCode: 'JOB_FAILED',
    sourceBirth: root.birth,
    sourceSessionId: root.sessionId,
    revision: 10,
    resultAnchor: source.resultAnchor,
  })
  expect(JSON.stringify(rows)).not.toMatch(
    /secret output|proposalToken|fieldSha256|fieldBytes|contentJsonSha256|fingerprintScope/,
  )
  expect(reopened.describe(ref)).toEqual(original.describe(ref))
  expect(fork.describe(ref)).toMatchObject({ ref, exact: true, provenance: 'inherited-original' })
  const view = (await fork.page(list())).rows[1]
  expect(view).toMatchObject({ exact: false, provenance: 'inherited-view' })
  expect(view.ref).toMatch(/^rov1\.[a-f0-9]{64}$/)
  expect(view).not.toHaveProperty('resultAnchor')
  expect(await foreign.page(read(ref))).toEqual(missing)
  expect(await foreign.page(read(view.ref))).toEqual(missing)
  expect(await original.page(read(ref, { tool: 'exec' }))).toEqual(missing)
  expect(foreign.describe(ref)).toBeUndefined()
})

it('keeps legacy view refs at the same child birth and scopes cursors to a verified old window', async () => {
  const views = [legacy(10, { viewId: 'private-view' }), legacy(12, { viewId: 'private-view' })]
  const first = await indexFor(views, child)
  const page = await first.page(list({ limit: 1 }))
  expect(recordedOutputCursorScope(page.nextCursor)).toEqual({ birth: child.birth, headAnchor: anchor(200) })
  expect(page.nextCursor).not.toContain('private-view')
  expect(recordedOutputCursorScope(page.nextCursor + 'x')).toBeUndefined()
  const appended = await indexFor(
    [...views, native(201, { sourceSessionId: child.sessionId, resultAnchor: anchor(201) })],
    child,
    201,
  )
  expect(appended.describe(page.rows[0].ref)).toEqual(page.rows[0])
  expect(await appended.page(list({ cursor: page.nextCursor }))).toEqual(stale)
  const frozenWindow = await indexFor(
    views.map((record) => ({ ...record })),
    child,
  )
  expect(await frozenWindow.page(list({ cursor: page.nextCursor, limit: 2 }))).toMatchObject({
    kind: 'list',
    rows: [{ revision: 12 }],
    nextCursor: null,
  })
  expect(await frozenWindow.page(list({ cursor: page.nextCursor, tool: 'read_job' }))).toEqual(stale)
  const restricted = await indexFor([views[0]], child)
  expect(await restricted.page(list({ cursor: page.nextCursor }))).toEqual(stale)
  const otherBirth = await indexFor(views, { ...child, birth: 'c'.repeat(64) })
  expect(await otherBirth.page(read(page.rows[0].ref))).toEqual(missing)
})

it('pages literal overlapping occurrences with bounded snippets and stable UTF-16 line coordinates', async () => {
  const acrossChunk = 'z'.repeat(65534) + '\r\n😀needle\r\n'
  const rows = [
    native(10, { content: 'aaa\r\naaa\r\n😀aaaa', errorCode: 'FAILED' }),
    native(12, { content: acrossChunk }),
    native(14, { content: 'aa', tool: 'edit_file' }),
  ]
  const index = await indexFor(rows)
  let cursor
  const found = []
  do {
    const page = await index.page(find('aa', { tool: 'read_job', cursor, limit: 1 }))
    expect(page.kind).toBe('find')
    expect(page.rows).toHaveLength(1)
    found.push(...page.rows)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  expect(found.map(({ offset, line, status }) => [offset, line, status])).toEqual([
    [0, 1, 'error'],
    [1, 1, 'error'],
    [5, 2, 'error'],
    [6, 2, 'error'],
    [12, 3, 'error'],
    [13, 3, 'error'],
    [14, 3, 'error'],
  ])
  const first = await index.page(find('aa', { limit: 1 }))
  expect(await index.page(find('aaa', { cursor: first.nextCursor }))).toEqual(stale)
  expect(await index.page(list({ cursor: first.nextCursor }))).toEqual(stale)
  expect(await index.page(find('\uDE00'))).toEqual({ kind: 'find', rows: [], nextCursor: null })
  const spanning = await index.page(find('\r\n😀needle', { ref: recordedOutputRef(root.birth, anchor(12)) }))
  expect(spanning.rows).toHaveLength(1)
  expect(spanning.rows[0]).toMatchObject({ offset: 65534, line: 1 })
  expect(spanning.rows[0].snippet).toContain('\r\n😀needle')
  expect(spanning.rows[0].snippet.length).toBeLessThanOrEqual(320)
  expect(first.nextCursor).not.toContain('original-output')
})

it('checks a recomputed find cursor line against the text on both warm and cold reopen', async () => {
  const content = 'target\r\n' + 'x'.repeat(65536) + '\r\nlater target'
  const rows = [native(10, { content })]
  const warm = await indexFor(rows)
  const query = find('target', { limit: 1 })
  const first = await warm.page(query)
  const parts = first.nextCursor.split('.')
  parts[7] = '42'
  parts[8] = createHash('sha256').update(parts.slice(0, -1).join('.')).digest('hex')
  const forged = parts.join('.')
  // The passive hint sees a well-shaped cursor with a recomputed public checksum.
  expect(recordedOutputCursorScope(forged)).toEqual(recordedOutputCursorScope(first.nextCursor))
  const cold = await indexFor(rows)
  for (const index of [warm, cold]) {
    expect(await index.page({ ...query, cursor: forged })).toEqual({
      kind: 'unavailable',
      reason: 'invalid-cursor',
    })
    expect(await index.page({ ...query, cursor: first.nextCursor })).toMatchObject({
      kind: 'find',
      rows: [{ line: 3, offset: content.lastIndexOf('target') }],
      nextCursor: null,
    })
  }
})

it('reads all text in tiny UTF-16 pages with CRLF and hashes the exact complete field as UTF-8', async () => {
  const content = '字\r\n😀e\u0301\nlast\r'
  const index = await indexFor([native(10, { content })])
  const ref = recordedOutputRef(root.birth, anchor(10))
  const fingerprint = {
    fieldBytes: Buffer.byteLength(content, 'utf8'),
    fieldSha256: createHash('sha256').update(content, 'utf8').digest('hex'),
  }
  let offset = 0
  const chunks = []
  while (offset !== null) {
    const page = await index.page(read(ref, { offset, limit: 2 }))
    expect(page).toMatchObject({
      kind: 'read',
      offset,
      offsetUnit: 'utf16',
      totalUnits: content.length,
      ...fingerprint,
    })
    expect(page.pageBytes).toBe(Buffer.byteLength(page.text, 'utf8'))
    chunks.push(page.text)
    offset = page.nextOffset
  }
  expect(chunks).toEqual(['字', '\r\n', '😀', 'e\u0301', '\nl', 'as', 't\r'])
  expect(chunks.join('')).toBe(content)
  expect(await index.page(read(ref, { line: 2, limit: 2 }))).toMatchObject({ offset: 3, text: '😀' })
  expect(await index.page(read(ref, { line: 3 }))).toMatchObject({ text: 'last\r', nextOffset: null })
  expect(await index.page(read(ref, { line: 4 }))).toEqual(invalid)
  expect(await index.page(read(ref, { offset: content.length + 1 }))).toEqual(invalid)
  expect(await index.page(read(recordedOutputRef(root.birth, anchor(11)), { line: 4 }))).toEqual(missing)
  expect(await index.page(read(ref, { offset: 4 }))).toEqual(invalid)
  expect(await index.page(read(ref, { offset: 0, line: 1 }))).toEqual(invalid)
  expect(await index.page(read(ref, { limit: 1 }))).toEqual(invalid)
  expect(await index.page(read(ref, { offset: content.length }))).toMatchObject({
    text: '',
    nextOffset: null,
  })
  const loneSurrogate = 'x\uD800y'
  const unusual = await indexFor([native(10, { content: loneSurrogate })])
  expect(await unusual.page(read(ref, { offset: 1 }))).toMatchObject({
    text: '\uD800y',
    fieldBytes: Buffer.byteLength(loneSurrogate),
    fieldSha256: createHash('sha256').update(loneSurrogate).digest('hex'),
  })
})

it('checks native scope and journal aliases while accepting repeated call ids in different requests', async () => {
  const first = native(10)
  const index = await indexFor([first, { ...first }, native(12)])
  expect((await index.page(list())).rows.map(({ revision }) => revision)).toEqual([10, 12])
  for (const records of [
    [native(10, { sourceSessionId: 'foreign' })],
    [native(10, { sourceBirth: child.birth })],
    [native(10, { resultAnchor: anchor(11) })],
    [native(10, { requestAnchor: anchor(8) })],
    [native(201)],
    [native(200, { resultAnchor: anchor(200, 'b') })],
    [native(10, { request: 2, requestAnchor: anchor(2) })],
    [inherited(10, { sourceSessionId: 'wrong-id' })],
    [first, { ...first, content: 'different bytes' }],
    [first, { ...first, resultAnchor: anchor(10, 'e') }],
    [first, native(11, { request: first.request, requestAnchor: first.requestAnchor })],
    [first, native(12, { start: 3 })],
    [first, native(11)],
  ]) {
    await expect(indexFor(records)).rejects.toMatchObject({ code: 'INVALID_RECORDED_OUTPUT' })
  }
  await expect(indexFor([inherited(10, { sourceBirth: undefined })], child)).rejects.toMatchObject({
    code: 'INVALID_RECORDED_OUTPUT',
  })
  expect(() => recordedOutputRef(root.birth, anchor(0))).toThrow()
})

it('matches live JSON fingerprints across native and fork reads while distinguishing surrogate-altered views', async () => {
  const lead = '"\\\uD800='
  // The valid pair straddles the 64 Ki-unit input boundary. The lone surrogates must remain escaped.
  const content = lead + 'x'.repeat(65535 - lead.length) + '😀\uDC00"\\\r\n\u2028\uD800'
  const viewText = content.toWellFormed()
  const parent = await indexFor([native(10, { content }), native(12, { content: '' })])
  const fork = await indexFor([inherited(10, { content }), legacy(10, { content: viewText })], child)
  const live = openToolResultPages({
    ...root,
    inputId: 'turn',
    start: 2,
    signal: new AbortController().signal,
    isActive: () => true,
  })
  const receipt = JSON.parse(live.present(10, 'read_job', { content }))
  const ref = recordedOutputRef(root.birth, anchor(10))
  const original = await parent.page(read(ref, { limit: 2 }))
  const inheritedOriginal = await fork.page(read(ref, { offset: 65535, limit: 2 }))
  const expectedJson = createHash('sha256').update(JSON.stringify(content)).digest('hex')
  expect(original).toMatchObject({
    kind: 'read',
    contentJsonSha256: expectedJson,
    fingerprintScope: 'original',
  })
  expect(original.contentJsonSha256).toBe(receipt.contentJsonSha256)
  expect(original.contentJsonSha256).not.toBe(original.fieldSha256)
  expect(inheritedOriginal).toMatchObject({
    text: '😀',
    contentJsonSha256: expectedJson,
    fieldSha256: original.fieldSha256,
    fieldBytes: original.fieldBytes,
    fingerprintScope: 'original',
  })

  const {
    rows: [, view],
  } = await fork.page(list())
  const inheritedView = await fork.page(read(view.ref, { limit: 2 }))
  expect(inheritedView).toMatchObject({
    record: { exact: false, provenance: 'inherited-view' },
    fingerprintScope: 'view',
    fieldSha256: original.fieldSha256,
    contentJsonSha256: createHash('sha256').update(JSON.stringify(viewText)).digest('hex'),
  })
  expect(inheritedView.contentJsonSha256).not.toBe(original.contentJsonSha256)
  expect(await parent.page(read(recordedOutputRef(root.birth, anchor(12))))).toMatchObject({
    fieldBytes: 0,
    contentJsonSha256: createHash('sha256').update('""').digest('hex'),
  })
})

it('keeps native opaque input and call ids literal without blocking ordinary output in the same session', async () => {
  const inputId = '  \t' + '舊輸入🚆'.repeat(180) + '\u0000tail\n '
  const callId = '\t ' + '工具參照😀'.repeat(180) + '\u007fend '
  const unusual = native(10, { inputId, callId, content: 'hit inside the unusual receipt' })
  const ordinary = native(20, { inputId: 'ordinary', start: 15, content: 'hit inside the ordinary receipt' })
  const index = await indexFor([unusual, ordinary])
  const first = await index.page(list({ limit: 1 }))
  expect(first.rows).toMatchObject([{ inputId, callId, revision: 10 }])
  expect(await index.page(list({ limit: 1, cursor: first.nextCursor }))).toMatchObject({
    rows: [{ inputId: 'ordinary', revision: 20 }],
    nextCursor: null,
  })
  expect(await index.page(list({ inputId }))).toMatchObject({ rows: [{ inputId, callId }], nextCursor: null })
  expect(await index.page(list({ inputId: inputId.trim() }))).toEqual({
    kind: 'list',
    rows: [],
    nextCursor: null,
  })
  expect((await index.page(find('hit', { inputId }))).rows).toMatchObject([{ inputId, callId, offset: 0 }])
  const ref = recordedOutputRef(root.birth, unusual.resultAnchor)
  expect(await index.page(read(ref, { inputId, limit: 2 }))).toMatchObject({
    record: { inputId, callId },
    text: 'hi',
    pageBytes: 2,
  })
  expect(await index.page(read(ref, { inputId: 'ordinary' }))).toEqual(missing)
  expect(await index.page(list({ inputId: ' \n\t' }))).toEqual(invalid)
  await expect(indexFor([native(10, { callId: ' \n\t' })])).rejects.toMatchObject({
    code: 'INVALID_RECORDED_OUTPUT',
  })
})

it('yields during long searches and digest reads, and disposing closes all subsequent access', async () => {
  const text = 'z'.repeat(65535) + '😀' + 'q'.repeat(3 * 65536)
  const index = await indexFor([native(10, { content: text })])
  const ref = recordedOutputRef(root.birth, anchor(10))
  for (const query of [find('missing'), read(ref, { limit: 2 })]) {
    const controller = new AbortController()
    const reason = Error('stop this page')
    setImmediate(() => setImmediate(() => controller.abort(reason)))
    await expect(index.page(query, controller.signal)).rejects.toThrow(reason)
  }
  const intact = await index.page(read(ref, { offset: 65535, limit: 2 }))
  expect(intact).toMatchObject({
    text: '😀',
    nextOffset: 65537,
    fieldBytes: Buffer.byteLength(text),
    fieldSha256: createHash('sha256').update(text).digest('hex'),
  })
  const pending = index.page(find('missing'))
  index.dispose()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(index.describe(ref)).toBeUndefined()
  expect(await index.page(list())).toEqual(missing)
  const preAborted = AbortSignal.abort(Error('closed before indexing'))
  await expect(
    createRecordedOutputIndex({ ...root, headAnchor: anchor(200), records: [] }, preAborted),
  ).rejects.toThrow('closed before indexing')
})
