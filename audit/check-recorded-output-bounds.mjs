import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { createRecordedOutputIndex } from '../packages/history-context/src/index.ts'

const sha = (v) => createHash('sha256').update(v).digest('hex')
const birth = sha('synthetic birth')
const anchor = (revision, generation = birth) => revision + '.' + sha(generation + ':' + revision)
const record = (content, fields = {}) => ({
  sourceSessionId: 'fixture-session',
  sourceBirth: birth,
  inputId: 'fixture-input',
  start: 1,
  request: 2,
  revision: 3,
  requestAnchor: anchor(2),
  resultAnchor: anchor(3),
  callId: 'fixture-call',
  tool: 'fixture_tool',
  content,
  provenance: 'native',
  ...fields,
})
const scope = (records, fields = {}) => ({
  sessionId: 'fixture-session',
  birth,
  headAnchor: anchor(4),
  records,
  ...fields,
})
const page = async (index, query, kind) => {
  const value = await index.page(query)
  assert.equal(value.kind, kind)
  return value
}

test('bounded output pages preserve CRLF, supplementary Unicode, byte counts and the whole saved SHA-256', async () => {
  const content = 'AB\r\nCD🚆\n' + 'z'.repeat(65535 - 'AB\r\nCD🚆\n'.length) + '🧭\r\n香港\r\n'
  const index = await createRecordedOutputIndex(scope([record(content, { errorCode: 'FIXTURE_ERROR' })]))
  try {
    const {
      rows: [row],
    } = await page(index, { kind: 'list' }, 'list')
    assert.equal(row.errorCode, 'FIXTURE_ERROR')
    assert.equal(row.status, 'error')
    const raw = Buffer.from(content, 'utf8')
    const first = await page(index, { kind: 'read', ref: row.ref, offset: 0, limit: 3 }, 'read')
    assert.equal(first.text, 'AB')
    const second = await page(index, { kind: 'read', ref: row.ref, offset: 4, limit: 3 }, 'read')
    assert.equal(second.text, 'CD')
    let endpoint = first.nextOffset
    let joined = first.text
    while (endpoint !== null) {
      const next = await page(index, { kind: 'read', ref: row.ref, offset: endpoint, limit: 4096 }, 'read')
      assert.equal(next.offset, endpoint)
      assert.equal(next.fieldSha256, sha(raw))
      assert.equal(next.fieldBytes, raw.byteLength)
      assert.equal(next.pageBytes, Buffer.byteLength(next.text))
      if (next.nextOffset !== null)
        assert.doesNotMatch(
          content.slice(next.nextOffset - 1, next.nextOffset + 1),
          /^[\uD800-\uDBFF][\uDC00-\uDFFF]$|^\r\n$/,
        )
      joined += next.text
      endpoint = next.nextOffset
    }
    assert.deepEqual(Buffer.from(joined, 'utf8'), raw)
    const invalid = await page(
      index,
      { kind: 'read', ref: row.ref, offset: content.indexOf('🧭') + 1 },
      'unavailable',
    )
    assert.equal(invalid.reason, 'invalid-query')
  } finally {
    index.dispose()
  }
})

test('a cross-block literal hit retains its UTF-16 offset and line through a cold cursor reopen', async () => {
  const marker = '保留🚆-target'
  const preface = 'first\r\n'
  const content =
    preface + 'x'.repeat(65534 - preface.length) + marker + '\r\n' + 'other line\r\n' + marker + '\n'
  const source = scope([record(content)])
  const expected = [content.indexOf(marker), content.lastIndexOf(marker)]
  const query = { kind: 'find', query: marker, limit: 1 }
  const index = await createRecordedOutputIndex(source)
  const first = await page(index, query, 'find')
  index.dispose()
  assert.ok(first.nextCursor)
  assert.deepEqual(
    first.rows.map(({ offset, line }) => ({ offset, line })),
    [{ offset: expected[0], line: 2 }],
  )
  const reopened = await createRecordedOutputIndex(source)
  const newer = await createRecordedOutputIndex(scope(source.records, { headAnchor: anchor(5) }))
  try {
    const second = await page(reopened, { ...query, cursor: first.nextCursor }, 'find')
    assert.deepEqual(
      second.rows.map(({ offset, line }) => ({ offset, line })),
      [{ offset: expected[1], line: 4 }],
    )
    assert.equal(second.nextCursor, null)
    const atLine = await page(reopened, { kind: 'read', ref: second.rows[0].ref, line: 4 }, 'read')
    assert.equal(atLine.offset, expected[1])
    assert.equal(atLine.text, marker + '\n')
    assert.equal(
      (await page(newer, { ...query, cursor: first.nextCursor }, 'unavailable')).reason,
      'stale-cursor',
    )
  } finally {
    reopened.dispose()
    newer.dispose()
  }
})

test('disposal cancels in-flight scans and releases the selected reference', async () => {
  const index = await createRecordedOutputIndex(scope([record('x'.repeat(3 * 65536))]))
  const {
    rows: [row],
  } = await page(index, { kind: 'list' }, 'list')
  assert.equal(index.describe(row.ref).ref, row.ref)
  const pending = index.page({ kind: 'find', ref: row.ref, query: 'not in the result' })
  index.dispose()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(index.describe(row.ref), undefined)
  assert.deepEqual(await index.page({ kind: 'read', ref: row.ref }), {
    kind: 'unavailable',
    reason: 'unavailable',
  })
})

test('a fork view with the same input and call IDs has its own ref and no native result anchor', async () => {
  const content = 'recorded 😀'
  const root = scope([record(content)])
  const childBirth = sha('fixture fork')
  const fork = scope(
    [
      record(content, { provenance: 'inherited-original' }),
      record(content, { provenance: 'inherited-view', requestAnchor: undefined, resultAnchor: undefined }),
    ],
    { sessionId: 'fixture-fork', birth: childBirth, headAnchor: '0.' + childBirth },
  )
  const [parent, child] = await Promise.all([
    createRecordedOutputIndex(root),
    createRecordedOutputIndex(fork),
  ])
  try {
    const {
      rows: [native],
    } = await page(parent, { kind: 'list' }, 'list')
    const {
      rows: [original, view],
    } = await page(child, { kind: 'list' }, 'list')
    assert.equal(native.ref, original.ref)
    assert.equal(original.resultAnchor, native.resultAnchor)
    assert.notEqual(view.ref, native.ref)
    assert.equal(view.provenance, 'inherited-view')
    assert.equal(view.exact, false)
    assert.equal(view.resultAnchor, undefined)
    assert.equal((await page(child, { kind: 'read', ref: view.ref }, 'read')).text, content)
    assert.equal((await page(parent, { kind: 'read', ref: view.ref }, 'unavailable')).reason, 'unavailable')
  } finally {
    parent.dispose()
    child.dispose()
  }
})
