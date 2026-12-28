import { link, mkdir, mkdtempDisposable, open, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { readPreviewBytes, workspaceFileByteReader, workspaceFileReader, workspaceItem, workspaceReadTool } from '@ih-neo/workspace-tools'

const signal = new AbortController().signal
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const pdf = Buffer.from('%PDF-1.7\n%\x80\0\xff\n%%EOF\n', 'latin1')
const denied = { code: 'WORKSPACE_PATH_DENIED' }

async function fixture() {
  const tmp = await mkdtempDisposable(path.join(tmpdir(), 'neo-byte-reader-'))
  onTestFinished(() => tmp.remove())
  const base = await realpath(tmp.path)
  const root = path.join(base, 'project')
  const file = name => path.join(root, name)
  await mkdir(file('docs'), { recursive: true })
  const { dev, ino } = await stat(root, { bigint: true })
  return { base, root, file, original: { dev, ino } }
}

it('reads only the named format into independent exact-size views, retaining the text reader contract', async () => {
  const { root, file, original } = await fixture()
  const read = await workspaceFileByteReader(root, original)
  for (const [name, bytes] of [
    ['相片 1.PNG', png], ['a.Jpg', Buffer.from('ffd8ffe00010', 'hex')], ['b.jpeg', Buffer.from('ffd8ffdb', 'hex')],
    ['a.gif', Buffer.from('GIF87a\0')], ['b.GIF', Buffer.from('GIF89a\0')],
    ['a.webp', Buffer.from('RIFF\x08\x00\x00\x00WEBPVP8 ')], ['a.PDF', pdf],
  ]) {
    await writeFile(file(name), bytes)
    const result = await read({ path: name }, signal)
    expect(result).toEqual({ path: name, version: expect.stringMatching(/^[a-f0-9]{64}$/),
      totalBytes: bytes.length, content: new Uint8Array(bytes) })
    expect(result.content.constructor).toBe(Uint8Array)
    expect(result.content.buffer.byteLength).toBe(bytes.length)
    result.content.fill(0)
    expect((await read({ path: name, version: result.version }, signal)).content).toEqual(new Uint8Array(bytes))
  }
  const tool = await workspaceReadTool(root, original)
  expect(tool.definition.name).toBe('read_file')
  expect((await tool.execute({ path: '相片 1.PNG' }, { signal })).errorCode).toBe('INVALID_TEXT_RANGE')
  expect((await tool.execute({ path: 'a.PDF', bytes: true }, { signal })).errorCode).toBe('INVALID_READ_ARGUMENTS')
})

it('checks size before allocating a read and rejects partial, mismatched and unsupported bytes', async () => {
  for (const [name, header, limit] of [['a.png', png, 10], ['b.pdf', pdf, 20]]) {
    const size = limit * 1024 * 1024
    const fill = vi.fn(async target => { target.set(header); return target.length })
    expect((await readPreviewBytes(name, size, signal, fill)).byteLength).toBe(size)
    await expect(readPreviewBytes(name, size + 1, signal, fill)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
    expect(fill).toHaveBeenCalledOnce()
  }
  const { root, file } = await fixture()
  const read = await workspaceFileByteReader(root)
  for (const [name, data] of [
    ['wrong.jpg', png], ['fake.pdf', png], ['broken.webp', Buffer.from('RIFF________')],
    ['empty.gif', Buffer.alloc(0)], ['ascii.png', Buffer.from('PNG')], ['wrong.jpeg', pdf],
  ]) {
    await writeFile(file(name), data)
    await expect(read({ path: name }, signal)).rejects.toMatchObject({ code: 'INVALID_PREVIEW_FORMAT' })
  }
  await writeFile(file('page.svg'), png)
  await expect(read({ path: 'page.svg' }, signal)).rejects.toMatchObject({ code: 'UNSUPPORTED_PREVIEW_FORMAT' })
  await expect(readPreviewBytes('a.png', 12, signal, async () => 8)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
  const controller = new AbortController()
  await expect(readPreviewBytes('a.png', 12, controller.signal, async () => {
    controller.abort()
    return 12
  })).rejects.toMatchObject({ name: 'AbortError' })
})

it('pins file and folder identities without reading contents, and refuses stale versions or kinds', async () => {
  const { root, file, original } = await fixture()
  const name = 'docs/report.pdf'
  await writeFile(file(name), pdf)
  const input = { path: name, kind: 'file' }
  const resolve = args => workspaceItem(root, original, args, signal)
  const read = await workspaceFileByteReader(root, original)
  const { version } = await read({ path: name }, signal)
  const handle = await open(file(name))
  const prototype = Object.getPrototypeOf(handle)
  await handle.close()
  const calls = [vi.spyOn(prototype, 'read'), vi.spyOn(prototype, 'readFile')]
  try {
    expect(await resolve({ ...input, version })).toEqual({ path: file(name), kind: 'file', version })
    const folder = await resolve({ kind: 'folder', path: 'docs/' })
    expect(folder).toEqual({ kind: 'folder', path: file('docs'), version: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(await resolve({ kind: 'folder', path: 'docs', version: folder.version })).toEqual(folder)
    for (const call of calls) expect(call).not.toHaveBeenCalled()
  } finally {
    for (const call of calls) call.mockRestore()
  }
  await writeFile(file(name), Buffer.concat([pdf, Buffer.from('new')]))
  await expect(resolve({ ...input, version })).rejects.toMatchObject({ code: 'FILE_CHANGED' })
  await expect(read({ path: name, version }, signal)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
  await expect(resolve({ kind: 'folder', path: 'docs/', version: '0'.repeat(64) })).rejects.toMatchObject({ code: 'FILE_CHANGED' })
  await expect(resolve({ ...input, kind: 'folder' })).rejects.toMatchObject(denied)
  await expect(resolve({ ...input, path: 'docs' })).rejects.toMatchObject({ code: 'NOT_A_FILE' })
  await expect(resolve({ ...input, extra: true })).rejects.toMatchObject({ code: 'INVALID_READ_ARGUMENTS' })
  await expect(read({ path: name, offset: 1 }, signal)).rejects.toMatchObject({ code: 'INVALID_READ_ARGUMENTS' })
  const stop = AbortSignal.abort()
  await expect(read({ path: name }, stop)).rejects.toBe(stop.reason)
  await expect(workspaceItem(root, original, input, stop)).rejects.toBe(stop.reason)
  await writeFile(file('text.md'), 'plain text')
  const text = await (await workspaceFileReader(root, original))({ path: 'text.md' }, signal)
  expect((await resolve({ kind: 'file', path: 'text.md', version: text.version })).version).toBe(text.version)
})

it('keeps item handoff physical and respects workspace identity and host exclusions', async () => {
  const { root, file, base, original } = await fixture()
  await writeFile(file('docs/item.png'), png)
  await link(file('docs/item.png'), file('copy.png'))
  await symlink(file('docs'), file('alias'), process.platform === 'win32' ? 'junction' : 'dir')
  const resolve = (name, kind = 'file', bound = original) => workspaceItem(root, bound, { path: name, kind }, signal)
  for (const name of ['copy.png', 'docs/item.png', '../outside', path.join(base, 'outside'), '.git/config'])
    await expect(resolve(name)).rejects.toMatchObject(denied)
  await writeFile(file('docs/other.png'), png)
  await expect(resolve('alias/other.png')).rejects.toMatchObject(denied)
  for (const folder of ['alias/', 'docs/../docs', 'docs//', '.git/', '/'])
    await expect(resolve(folder, 'folder')).rejects.toMatchObject(denied)
  const bound = { ...original, excludedRoots: [file('docs')] }
  await expect(resolve('docs/', 'folder', bound)).rejects.toMatchObject(denied)
  await expect(resolve('docs/other.png', 'file', bound)).rejects.toMatchObject(denied)
  await expect(resolve('docs', 'folder', { ...original, ino: original.ino + 1n })).rejects.toMatchObject(denied)
  const read = await workspaceFileByteReader(root, bound)
  await expect(read({ path: 'alias/other.png' }, signal)).rejects.toMatchObject(denied)
  await expect(read({ path: 'docs/other.png' }, signal)).rejects.toMatchObject(denied)
})
