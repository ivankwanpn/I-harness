import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { openOutputStore } from '@ih-neo/output-retention'

vi.mock('node:fs/promises', async (original) => {
  const actual = await original()
  return { ...actual, open: vi.fn(actual.open) }
})

const unavailable = { code: 'OUTPUT_UNAVAILABLE', message: 'Retained output unavailable' }
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const ids = { workspaceId: 'project', sessionId: 'example.generation1' }

function test(name, run) {
  it(name, async () => {
    const base = await fs.realpath(fileURLToPath(new URL('.', import.meta.url)))
    const root = await fs.mkdtemp(path.join(base, '.fixture-'))
    const stores = []
    async function open(options) {
      const store = await openOutputStore({ root, ...ids, ...options })
      stores.push(store)
      return store
    }
    const files = async () => (await fs.readdir(root)).map((name) => path.join(root, name))
    try {
      await run({ root, files, open })
    } finally {
      fs.open.mockReset()
      try {
        await Promise.all(stores.map((store) => store.close()))
      } finally {
        expect(await fs.realpath(root)).toBe(root)
        expect(path.dirname(root)).toBe(base)
        await fs.rm(root, { recursive: true, force: true })
      }
    }
  })
}

test('spills the complete prefix only above the byte threshold and reopens a frozen receipt', async ({
  open,
  root,
  files,
}) => {
  const store = await open({ spillBytes: 5 })
  const writer = store.begin()
  const input = Buffer.from('A界🚲\0\r\n')
  const first = Buffer.from(input.subarray(0, 5))
  const started = writer.write(first)
  first.fill(0)
  await started
  expect(await files()).toEqual([])
  await writer.write(input.subarray(5, 6))
  const [file] = await files()
  expect(await fs.readFile(file)).toEqual(input.subarray(0, 6))
  await writer.write(input.subarray(6))
  const receipt = await writer.finish()
  expect(receipt).toEqual({ ref: expect.any(String), bytes: input.length, sha256: sha256(input) })
  expect(Object.isFrozen(receipt)).toBe(true)
  expect(JSON.stringify(receipt)).not.toContain(root)
  expect(receipt.ref).not.toMatch(/[/\\:]/)
  await expect(writer.write('more')).rejects.toThrow()
  await expect(writer.finish()).rejects.toThrow()
  await writer.abort()
  await store.close()
  const reopened = await open()
  expect(await reopened.read(receipt.ref)).toEqual({
    text: input.toString(),
    offset: 0,
    bytes: input.length,
    totalBytes: input.length,
  })
})

test('keeps empty outputs and joins split string surrogates without stripping BOMs', async ({ open }) => {
  const store = await open()
  const empty = await store.save('')
  expect(empty).toMatchObject({ bytes: 0, sha256: sha256('') })
  expect(await store.read(empty.ref)).toEqual({ text: '', offset: 0, bytes: 0, totalBytes: 0 })
  const writer = store.begin()
  await writer.write('\uFEFF\uD83D')
  await writer.write('\uDE80')
  const receipt = await writer.finish()
  expect(receipt.sha256).toBe(sha256('\uFEFF🚀'))
  expect((await store.read(receipt.ref)).text).toBe('\uFEFF🚀')
})

test('paginates every cut of mixed UTF-8 with byte cursors and no missing or duplicated characters', async ({
  open,
}) => {
  const store = await open()
  const input = 'é\n世🚀A界\uFEFF🙂\0!'.repeat(4)
  const original = Buffer.from(input)
  const { ref, bytes } = await store.save(input)
  for (let limitBytes = 4; limitBytes <= 12; limitBytes++) {
    let offset = 0
    let text = ''
    for (;;) {
      const page = await store.read(ref, { offset, limitBytes })
      expect(page.offset).toBe(offset)
      expect(page.totalBytes).toBe(bytes)
      expect(page.bytes).toBeGreaterThan(0)
      expect(page.bytes).toBeLessThanOrEqual(limitBytes)
      expect(Buffer.from(page.text)).toEqual(original.subarray(offset, offset + page.bytes))
      text += page.text
      offset += page.bytes
      if (page.nextOffset === undefined) break
      expect(page.nextOffset).toBe(offset)
    }
    expect(text).toBe(input)
  }
  expect(await store.read(ref, { offset: bytes })).toEqual({
    text: '',
    offset: bytes,
    bytes: 0,
    totalBytes: bytes,
  })
  for (const offset of [1, 4, 7, 8, 9, -1, 0.1, NaN, bytes + 1, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(store.read(ref, { offset })).rejects.toThrow(RangeError)
  }
  for (const limitBytes of [0, 3, 65537, 9.5, Infinity, NaN, '4']) {
    await expect(store.read(ref, { limitBytes })).rejects.toThrow(RangeError)
  }
})

test('keeps invalid bytes verbatim and advances by source bytes even on malformed UTF-8', async ({
  open,
  files,
}) => {
  const store = await open()
  const input = Buffer.from([0x80, 0xff, 0x61, 0xf0, 0x90, 0x62, 0x00, 0x80])
  const { ref, sha256: hash } = await store.save(input)
  expect(hash).toBe(sha256(input))
  expect(await fs.readFile((await files())[0])).toEqual(input)
  let offset = 0
  let text = ''
  while (offset < input.length) {
    const page = await store.read(ref, { offset, limitBytes: 4 })
    expect(page.bytes).toBeGreaterThan(0)
    offset += page.bytes
    text += page.text
  }
  expect(offset).toBe(input.length)
  expect(text).toBe(input.toString('utf8'))
})

test('checks the scope and exact reference on both reads and per-output removal', async ({ open, root }) => {
  const store = await open()
  const a = await store.save('same')
  const b = await store.save('same')
  expect(a.ref).not.toBe(b.ref)
  const another = path.join(root, 'other')
  await fs.mkdir(another, { mode: 0o700 })
  for (const options of [{ workspaceId: 'other' }, { sessionId: 'example.generation2' }, { root: another }]) {
    const peer = await open(options)
    await expect(peer.read(a.ref)).rejects.toMatchObject(unavailable)
    expect(await peer.remove(a.ref)).toBe(false)
  }
  const changed = a.ref.slice(0, -1) + (a.ref.endsWith('a') ? 'b' : 'a')
  for (const ref of [
    root,
    '..',
    '../file',
    'C:\\data',
    a.ref + '/..',
    a.ref + ':raw',
    changed,
    { ref: a.ref },
  ]) {
    await expect(store.read(ref)).rejects.toMatchObject(unavailable)
    await expect(store.remove(ref)).rejects.toMatchObject(unavailable)
  }
  expect(await store.remove(a.ref)).toBe(true)
  expect(await store.remove(a.ref)).toBe(false)
  await expect(store.read(a.ref)).rejects.toMatchObject(unavailable)
  expect((await store.read(b.ref)).text).toBe('same')
})

test('cancel and close drain only owned drafts, including in-flight writes', async ({
  open,
  files,
  root,
}) => {
  const store = await open({ spillBytes: 0 })
  const peer = await open({ spillBytes: 0 })
  const sentinel = path.join(root, 'unrelated.out')
  await fs.writeFile(sentinel, 'untouched')
  const receipt = await store.save('retained')
  const other = peer.begin()
  await other.write('in progress')
  const controller = new AbortController()
  const writer = store.begin({ signal: controller.signal })
  await writer.write('discard')
  expect(await files()).toHaveLength(4)
  controller.abort()
  await expect(writer.finish()).rejects.toBe(controller.signal.reason)
  await writer.abort()
  expect(await files()).toHaveLength(3)
  const last = store.begin()
  await last.write('prefix')
  const pending = last.write('suffix')
  const closing = store.close()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await closing
  await store.close()
  expect(await files()).toHaveLength(3)
  expect(await fs.readFile(sentinel, 'utf8')).toBe('untouched')
  expect((await peer.read(receipt.ref)).text).toBe('retained')
  expect((await peer.read((await other.finish()).ref)).text).toBe('in progress')
  expect(() => store.begin()).toThrow(/closed/)
  await expect(store.read(receipt.ref)).rejects.toThrow(/closed/)
  await expect(store.remove(receipt.ref)).rejects.toThrow(/closed/)
})

test('releases failed writes and does not publish cancelled or partial inputs', async ({ open, files }) => {
  const store = await open({ spillBytes: 0 })
  const signal = AbortSignal.abort(new Error('cancelled'))
  await expect(store.save('ignored', { signal })).rejects.toBe(signal.reason)
  const writer = store.begin()
  await writer.write('first')
  await writer.write('\ud800')
  await expect(writer.finish()).rejects.toThrow(TypeError)
  await expect(store.save({ path: 'input' })).rejects.toThrow(TypeError)
  expect(await files()).toEqual([])
  const saved = await store.save('kept')
  await expect(store.read(saved.ref, { signal })).rejects.toBe(signal.reason)
  const read = store.read(saved.ref)
  await store.close()
  expect((await read).text).toBe('kept')
})

test('enforces backpressure and aborts a finish before release', async ({ open, files }) => {
  const store = await open({ spillBytes: 0 })
  const writer = store.begin()
  const pending = writer.write('first')
  await expect(writer.write('second')).rejects.toThrow(/previous/)
  await expect(writer.finish()).rejects.toThrow(/previous/)
  await pending
  const finishing = writer.finish()
  const cleanup = writer.abort()
  await expect(finishing).rejects.toMatchObject({ name: 'AbortError' })
  await cleanup
  expect(await files()).toEqual([])
})

test('validates locations and refuses a junction in the root or any ancestor', async ({ open, root }) => {
  for (const bad of [path.parse(root).root, '.', 'relative', root + '/..', root + '/./x', root + '\0']) {
    await expect(open({ root: bad })).rejects.toMatchObject(unavailable)
  }
  for (const key of ['workspaceId', 'sessionId']) {
    for (const bad of ['', undefined, '..', '../x', 'x\\y', '\uffff\0']) {
      await expect(open({ [key]: bad })).rejects.toThrow(TypeError)
    }
  }
  for (const spillBytes of [-1, 0.25, 1024 * 1024 + 1]) {
    await expect(open({ spillBytes })).rejects.toThrow(RangeError)
  }
  const target = path.join(root, 'target')
  const alias = path.join(root, 'alias')
  await fs.mkdir(target, { mode: 0o700 })
  await fs.mkdir(path.join(target, 'inner'), { mode: 0o700 })
  await fs.symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
  await expect(open({ root: alias })).rejects.toMatchObject(unavailable)
  await expect(open({ root: path.join(alias, 'inner') })).rejects.toMatchObject(unavailable)
  await fs.unlink(alias)
})

test('rejects hard links and replacement files, even when the byte length is unchanged', async ({
  open,
  files,
  root,
}) => {
  const store = await open()
  const { ref } = await store.save('safe')
  const [file] = await files()
  const link = path.join(root, 'link')
  await fs.link(file, link)
  await expect(store.read(ref)).rejects.toMatchObject(unavailable)
  await expect(store.remove(ref)).rejects.toMatchObject(unavailable)
  await fs.unlink(file)
  await fs.writeFile(file, 'trap', { mode: 0o600 })
  await expect(store.read(ref)).rejects.toMatchObject(unavailable)
  await expect(store.remove(ref)).rejects.toMatchObject(unavailable)
  expect(await fs.readFile(file, 'utf8')).toBe('trap')
  expect(await fs.readFile(link, 'utf8')).toBe('safe')
})

test('never unlinks a substituted draft or another store’s file after a root swap', async ({
  open,
  root,
}) => {
  const folder = path.join(root, 'root')
  await fs.mkdir(folder, { mode: 0o700 })
  const store = await open({ root: folder, spillBytes: 0 })
  const writer = store.begin()
  await writer.write('partial')
  const [entry] = await fs.readdir(folder)
  const file = path.join(folder, entry)
  await fs.rename(file, path.join(root, 'moved'))
  await fs.writeFile(file, 'replacement', { mode: 0o600 })
  await writer.abort()
  expect(await fs.readFile(file, 'utf8')).toBe('replacement')
  const receipt = await store.save('saved')
  await fs.rename(folder, path.join(root, 'previous'))
  await fs.mkdir(folder, { mode: 0o700 })
  await expect(store.save('new')).rejects.toMatchObject(unavailable)
  await expect(store.read(receipt.ref)).rejects.toMatchObject(unavailable)
  await expect(store.remove(receipt.ref)).rejects.toMatchObject(unavailable)
  expect(await fs.readdir(folder)).toEqual([])
})

test('reads at most three bytes before and one byte after the requested section', async ({ open }) => {
  const store = await open()
  const receipt = await store.save('A'.repeat(160 * 1024))
  const actual = await vi.importActual('node:fs/promises')
  let start,
    total = 0
  fs.open.mockImplementationOnce(async (...args) => {
    const handle = await actual.open(...args)
    const read = handle.read.bind(handle)
    handle.read = async (buffer, offset, length, position) => {
      start ??= position
      const result = await read(buffer, offset, Math.min(4096, length), position)
      total += result.bytesRead
      return result
    }
    return handle
  })
  const offset = 80 * 1024
  const page = await store.read(receipt.ref, { offset, limitBytes: 65536 })
  expect(page.bytes).toBe(65536)
  expect(page.nextOffset).toBe(offset + 65536)
  expect(start).toBeGreaterThanOrEqual(offset - 3)
  expect(total).toBeLessThanOrEqual(65536 + 4)
  expect(start + total).toBeLessThanOrEqual(offset + 65536 + 1)
  expect((await store.read(receipt.ref)).bytes).toBe(16384)
})

test('discards a partial write, sync failure or close failure without disclosing a path', async ({
  open,
  files,
}) => {
  const store = await open({ spillBytes: 0 })
  const actual = await vi.importActual('node:fs/promises')
  for (const operation of ['stat', 'writeFile', 'sync', 'close']) {
    fs.open.mockImplementationOnce(async (...args) => {
      const handle = await actual.open(...args)
      const original = handle[operation].bind(handle)
      handle[operation] = async () => {
        handle[operation] = original
        if (operation === 'writeFile') await original('partial')
        if (operation === 'close') await original()
        throw new Error('Synthetic failure at ' + args[0])
      }
      return handle
    })
    await expect(store.save('original')).rejects.toMatchObject(unavailable)
    expect(await files()).toEqual([])
  }
  const receipt = await store.save('success')
  expect((await store.read(receipt.ref)).text).toBe('success')
})

test('failed exclusive creation never cleans up an existing file', async ({ open, files }) => {
  const store = await open()
  const actual = await vi.importActual('node:fs/promises')
  fs.open.mockImplementationOnce(async (...args) => {
    await fs.writeFile(args[0], 'peer', { flag: 'wx', mode: 0o600 })
    return actual.open(...args)
  })
  await expect(store.save('mine')).rejects.toMatchObject(unavailable)
  expect(await files()).toHaveLength(1)
  expect(await fs.readFile((await files())[0], 'utf8')).toBe('peer')
})

test('cancellation during sync discards the unpublished file after the handle settles', async ({
  open,
  files,
}) => {
  const store = await open()
  const actual = await vi.importActual('node:fs/promises')
  const controller = new AbortController()
  const reason = new Error('Cancelled during sync')
  fs.open.mockImplementationOnce(async (...args) => {
    const handle = await actual.open(...args)
    const sync = handle.sync.bind(handle)
    handle.sync = async () => {
      controller.abort(reason)
      await sync()
    }
    return handle
  })
  await expect(store.save('partial', { signal: controller.signal })).rejects.toBe(reason)
  expect(await files()).toEqual([])
})
