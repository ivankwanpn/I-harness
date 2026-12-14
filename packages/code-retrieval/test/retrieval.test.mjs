import assert from 'node:assert/strict'
import { createReadStream } from 'node:fs'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const { test } =
  process.env.VITEST === 'true' && process.env.VITEST_WORKER_ID !== undefined
    ? await import('vitest')
    : await import('node:test')
import { createCodeIndex } from '@ih-neo/code-retrieval'

const put = (index, path, version, text, options) =>
  index.upsert({ path, version, bytes: Buffer.from(text) }, options)

test('ranks identifiers, camel/snake subtokens, paths and aliases across name collisions', async () => {
  const index = createCodeIndex()
  await put(
    index,
    'src/billing/receipts.ts',
    'receipt-blob',
    'export function parseHTTPReceipt(raw) {\n  return normalized_receipt(raw)\n}\n',
  )
  await put(
    index,
    'src/warehouse/stock.ts',
    'stock-blob',
    'export function parseHTTPReceipt(raw) {\n  return inventoryReceipt(raw)\n}\n',
  )
  await put(
    index,
    'src/billing/adapter.py',
    'adapter-blob',
    'from upstream import receipt_parser as decode_receipt\n\ndef transform(raw):\n    return decode_receipt(raw)\n',
  )
  const lexical = index.search({ text: 'billing HTTP receipt' }).hits
  assert.equal(lexical[0].path, 'src/billing/receipts.ts')
  assert.equal(lexical[0].symbol, 'parseHTTPReceipt')
  assert.deepEqual(lexical[0].lexical.terms, ['billing', 'http', 'receipt'])
  assert.ok(lexical.some(({ path }) => path === 'src/warehouse/stock.ts'))
  assert.equal(index.search({ text: 'normalized receipt' }).hits[0].path, 'src/billing/receipts.ts')
  assert.match(index.search({ text: 'receipt parser decode' }).hits[0].text, /as decode_receipt/u)
  assert.equal(index.search({ text: 'stock.ts', limit: 1 }).hits[0].path, 'src/warehouse/stock.ts')
  assert.deepEqual(index.search({ text: 'whollyAbsent' }).hits, [])
})

test('ties are repeatable and independent of ingest order', async () => {
  const a = createCodeIndex()
  const b = createCodeIndex()
  for (const path of ['z.ts', 'a.ts']) await put(a, path, 'v1', 'function sameSymbol() {}')
  for (const path of ['a.ts', 'z.ts']) await put(b, path, 'v1', 'function sameSymbol() {}')
  const options = { text: 'same symbol' }
  assert.deepEqual(a.search(options).hits, b.search(options).hits)
  assert.deepEqual(
    a.search(options).hits.map(({ path }) => path),
    ['a.ts', 'z.ts'],
  )
})

test('preserves exact UTF-8 source bytes, BOM, newline forms and bounded long lines', async () => {
  const index = createCodeIndex({ maxChunkBytes: 29, maxChunkLines: 2 })
  const bytes = Buffer.from(
    '\uFEFF// café😀\r\nconst café = "°";\r🚲' + '𠮷'.repeat(23) + '\r\nfunction zed() {}\n終',
  )
  async function* splitBytes() {
    for (const byte of bytes) yield Uint8Array.of(byte)
  }
  const { chunks } = await index.upsert({ path: 'src/文.ts', version: 'blob', bytes: splitBytes() })
  assert.equal(chunks[0].text.charCodeAt(0), 0xfeff)
  assert.equal(chunks.find((chunk) => chunk.symbol === 'café').startLine, 2)
  assert.equal(chunks.find((chunk) => chunk.symbol === 'zed').startLine, 4)
  assert.equal(chunks.at(-1).endLine, 5)
  let nextByte = 0
  for (const chunk of chunks) {
    assert.equal(chunk.startByte, nextByte)
    assert.ok(chunk.endByte - chunk.startByte <= 29)
    assert.ok(chunk.endLine - chunk.startLine < 2)
    assert.deepEqual(Buffer.from(chunk.text), bytes.subarray(chunk.startByte, chunk.endByte))
    assert.ok(!(chunk.text.endsWith('\r') && bytes[chunk.endByte] === 10))
    nextByte = chunk.endByte
  }
  assert.equal(nextByte, bytes.length)
})

test('uses declaration boundaries and skips recognized leading license boilerplate', async () => {
  const index = createCodeIndex()
  const bytes =
    '// Copyright 2042 boilerplateBeacon\n' +
    'export function firstEntry() {\n  return helper()\n}\n' +
    'export function secondEntry() {\n  return firstEntry()\n}\n'
  const result = await put(index, 'commands.mjs', 'blob', bytes)
  assert.deepEqual(
    result.chunks.map(({ symbol, startLine, endLine }) => [symbol, startLine, endLine]),
    [
      ['firstEntry', 2, 4],
      ['secondEntry', 5, 7],
    ],
  )
  assert.equal(result.chunks[0].startByte, Buffer.byteLength(bytes.split('\n')[0] + '\n'))
  assert.equal(index.search({ text: 'first entry' }).hits[0].symbol, 'firstEntry')
  assert.equal(index.search({ text: 'boilerplateBeacon' }).hits.length, 0)
})

test('replacement, removal and binary exclusion publish complete source states', async () => {
  const index = createCodeIndex()
  const path = 'code.js'
  const prior = await put(index, path, 'v1', 'const previousPayload = 1')
  assert.equal((await put(index, path, 'v1', 'const previousPayload = 1')).snapshot, prior.snapshot)
  await assert.rejects(put(index, path, 'v1', 'different bytes'), { code: 'VERSION_CONFLICT' })
  assert.equal(index.snapshot, prior.snapshot)
  const replacement = await put(index, path, 'v2', 'const nextPayload = 1')
  assert.equal(index.search({ text: 'previous' }).hits.length, 0)
  assert.equal(index.search({ text: 'next' }).hits[0].version, 'v2')
  assert.throws(() => index.remove(path, { expectedVersion: 'v1' }), { code: 'STALE_SOURCE' })
  const binary = await put(index, path, 'v3', [0x61, 0x00, 0x62])
  assert.equal(binary.status, 'excluded')
  assert.equal(index.search({ text: 'payload' }).hits.length, 0)
  assert.deepEqual(binary.chunks, [])
  assert.equal((await put(index, 'other.js', 'octets', [0xc3, 0x28])).status, 'excluded')
  assert.equal(index.remove(path, { expectedVersion: 'v3' }), true)
  assert.equal(index.remove(path), false)
  assert.throws(() => index.search({ text: 'next', expectedSnapshot: replacement.snapshot }), {
    code: 'STALE_SNAPSHOT',
  })
  assert.throws(() => index.search({ text: 'next', expectedSnapshot: createCodeIndex().snapshot }), {
    code: 'STALE_SNAPSHOT',
  })
})

test('ingests a synthetic file stream and tracks a caller-reported move and deletion', async (t) => {
  const root = await mkdtemp(join(process.env.CODE_RETRIEVAL_TMPDIR ?? tmpdir(), 'code-retrieval-test-'))
  ;(t.after ?? t.onTestFinished).call(t, () => rm(root, { recursive: true, force: true }))
  const index = createCodeIndex()
  const from = 'old-handler.ts'
  const to = 'new-handler.ts'
  const version = 'same-blob'
  const init = (path) =>
    index.upsert({
      path,
      version,
      bytes: createReadStream(join(root, path), { highWaterMark: 7 }),
    })
  await writeFile(join(root, from), 'export function dispatchQueue() { return "✓" }\n')
  await init(from)
  await rename(join(root, from), join(root, to))
  index.remove(from, { expectedVersion: version })
  await init(to)
  assert.deepEqual(
    index.search({ text: 'dispatch queue' }).hits.map(({ path, version }) => [path, version]),
    [[to, version]],
  )
  await rm(join(root, to))
  index.remove(to, { expectedVersion: version })
  assert.deepEqual(index.search({ text: 'dispatch queue' }).hits, [])
})

test('cancellation, read failure and size limit preserve the prior version', async () => {
  const index = createCodeIndex({ maxFileBytes: 60 })
  const path = 'state.ts'
  const { snapshot } = await put(index, path, 'v1', 'const stableState = 1')
  const controller = new AbortController()
  let release
  let returned = false
  const waiting = {
    async next() {
      return new Promise((resolve) => {
        release = resolve
      })
    },
    return() {
      returned = true
      return Promise.resolve({ done: true })
    },
    [Symbol.asyncIterator]() {
      return this
    },
  }
  const pending = index.upsert({ path, version: 'v2', bytes: waiting }, { signal: controller.signal })
  await assert.rejects(put(index, path, 'v3', 'const conflict = 1'), { code: 'UPDATE_IN_PROGRESS' })
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(returned, true)
  release({ done: true })

  async function* broken() {
    yield Buffer.from('const partial = 1')
    throw new Error('read failed')
  }
  await assert.rejects(index.upsert({ path, version: 'v2', bytes: broken() }), /read failed/u)
  await assert.rejects(put(index, path, 'v2', 'a'.repeat(61)), RangeError)
  assert.equal(index.snapshot, snapshot)
  assert.equal(index.search({ text: 'stable state', expectedSnapshot: snapshot }).hits[0].version, 'v1')
  assert.throws(() => index.search({ text: 'stable', signal: controller.signal }), { name: 'AbortError' })
})

test('guarded streams reject stale snapshots and deletion invalidates an in-flight write', async () => {
  const index = createCodeIndex()
  const { snapshot } = await put(index, 'before.ts', 'v1', 'const committed = 0')
  let release
  let notifyWaiting
  const waiting = new Promise((resolve) => {
    notifyWaiting = resolve
  })
  async function* slow() {
    yield Buffer.from('const pendingOnly = ')
    await new Promise((resolve) => {
      release = resolve
      notifyWaiting()
    })
    yield Buffer.from('42')
  }
  const pending = index.upsert(
    { path: 'before.ts', version: 'v2', bytes: slow() },
    { expectedSnapshot: snapshot },
  )
  assert.equal(index.search({ text: 'committed' }).hits[0].version, 'v1')
  assert.deepEqual(index.search({ text: 'pendingOnly' }).hits, [])
  await put(index, 'elsewhere.ts', 'new', 'const another = 1')
  await waiting
  release()
  await assert.rejects(pending, { code: 'STALE_SNAPSHOT' })
  assert.equal(index.search({ text: 'committed' }).hits[0].version, 'v1')

  const blocked = index.upsert({ path: 'before.ts', version: 'v3', bytes: slow() })
  assert.ok(index.remove('before.ts', { expectedVersion: 'v1' }))
  await put(index, 'before.ts', 'v4', 'const restored = 1')
  await assert.rejects(blocked, { code: 'SUPERSEDED_UPDATE' })
  assert.equal(index.search({ text: 'restored' }).hits[0].version, 'v4')
})

test('vector search finds caller-supplied paraphrases and fusion keeps both evidence channels', async () => {
  const index = createCodeIndex({ vectorDimensions: 3 })
  const delayed = await put(index, 'worker.ts', 'task-1', 'function scheduleBackoff() { throttle() }')
  const other = await put(index, 'other.ts', 'task-2', 'function updateTheme() {}')
  const values = new Float32Array([1, 0, 0])
  index.setVectors({
    path: 'worker.ts',
    version: 'task-1',
    vectors: [{ startByte: delayed.chunks[0].startByte, values }],
  })
  index.setVectors({
    path: 'other.ts',
    version: 'task-2',
    vectors: [{ startByte: other.chunks[0].startByte, values: [-1, 0, 0] }],
  })
  values[0] = -1
  assert.deepEqual(index.search({ text: 'delay failed jobs' }).hits, [])
  const semantic = index.search({ text: 'delay failed jobs', vector: [1, 0, 0] }).hits
  assert.equal(semantic.length, 1)
  assert.equal(semantic[0].symbol, 'scheduleBackoff')
  assert.equal(semantic[0].vector.cosine, 1)
  assert.equal(semantic[0].lexical, undefined)
  const fused = index.search({ text: 'update theme backoff', vector: [1, 0, 0] }).hits
  assert.equal(fused[0].symbol, 'scheduleBackoff')
  assert.ok(fused[0].lexical && fused[0].vector)
  assert.ok(fused[1].lexical && !fused[1].vector)
  assert.equal(index.search({ vector: [Number.MIN_VALUE, 0, 0] }).hits[0].score, 1)
  await put(index, 'worker.ts', 'task-3', 'function changedWorker() {}')
  assert.deepEqual(index.search({ vector: [1, 0, 0] }).hits, [])
  assert.throws(() => index.setVectors({ path: 'worker.ts', version: 'task-1', vectors: [] }), {
    code: 'STALE_SOURCE',
  })
})

test('rejects malformed vectors atomically and permits an explicit clear', async () => {
  const index = createCodeIndex({ vectorDimensions: 2 })
  const { chunks } = await put(index, 'src.ts', 'a', 'function foo() {}\nfunction bar() {}')
  const vectors = (entries) => index.setVectors({ path: 'src.ts', version: 'a', vectors: entries })
  const first = { startByte: chunks[0].startByte, values: [1, 0] }
  const snapshot = vectors([first])
  for (const values of [[1], [Infinity, 1], [NaN, 1], [0, 0], ['1', 0], [, 1]]) {
    assert.throws(() => index.search({ vector: values }), TypeError)
    assert.throws(() => vectors([first, { startByte: chunks[1].startByte, values }]), TypeError)
  }
  assert.throws(() => vectors([first, first]), TypeError)
  assert.throws(() => vectors([{ ...first, startByte: 2 }]), TypeError)
  assert.throws(() => createCodeIndex().search({ vector: [1, 0] }), TypeError)
  assert.equal(index.snapshot, snapshot)
  assert.equal(index.search({ vector: [Number.MAX_VALUE, 0] }).hits[0].symbol, 'foo')
  vectors([])
  assert.deepEqual(index.search({ vector: [1, 0] }).hits, [])
})

test('requires canonical relative paths and explicit immutable version labels', async () => {
  const index = createCodeIndex()
  for (const path of ['', '../x', 'x/../y', 'x/./y', 'x//y', 'x/', '/x', 'C:/x', 'x\\y', 'x\0y']) {
    await assert.rejects(put(index, path, 'v1', 'bytes'), TypeError)
    assert.throws(() => index.remove(path), TypeError)
  }
  await assert.rejects(put(index, 'src.ts', '', 'bytes'), TypeError)
  await assert.rejects(index.upsert({ path: 'src.ts', version: 'v1', bytes: 'not bytes' }), TypeError)
  assert.equal(index.snapshot.revision, 0)
})
