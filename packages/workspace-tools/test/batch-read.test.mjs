import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { workspaceBatchReadDefinition, workspaceBatchReadTool, workspaceReadTool } from '@ih-neo/workspace-tools'

const open = vi.hoisted(() => vi.fn())
vi.mock('node:fs/promises', async (load) => ({ ...await load(), open }))

let root, original, tool
const run = (args, signal = new AbortController().signal) => tool.execute(args, { signal })
const write = (name, text) => fs.writeFile(path.join(root, name), text)

beforeEach(async () => {
  open.mockReset().mockImplementation(fs.open)
  const tmp = await fs.mkdtemp(path.join(process.env.IH_NEO_TEST_ROOT ?? os.tmpdir(), 'neo-batch-read-'))
  onTestFinished(() => fs.rm(tmp, { recursive: true, force: true }))
  root = path.join(await fs.realpath(tmp), 'workspace')
  await fs.mkdir(root)
  const { dev, ino } = await fs.stat(root, { bigint: true })
  original = { dev, ino, excludedRoots: [path.join(root, 'private')] }
  tool = await workspaceBatchReadTool(root, original)
})

it('exposes only a bounded paths array and refuses malformed or oversized calls before opening files', async () => {
  expect(tool).toMatchObject({ effect: 'read', concurrencySafe: true, requiresLiveAdmission: false })
  expect(tool.definition).toBe(workspaceBatchReadDefinition)
  expect(tool.definition.name).toBe('read_files')
  expect(tool.definition.inputSchema).toMatchObject({
    type: 'object', required: ['paths'], additionalProperties: false,
    properties: { paths: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'string' } } },
  })
  expect(Object.keys(tool.definition.inputSchema.properties)).toEqual(['paths'])
  await write('ok', 'ok')
  for (const args of [
    {}, { paths: 'ok' }, { paths: [] }, { paths: Array(7).fill('ok') }, { paths: ['ok', null] },
    { paths: [''] }, { paths: ['\0'] }, { paths: ['\ud800'] }, { paths: ['x'.repeat(2049)] },
    { paths: ['ok', ...Array(5).fill('\u0001'.repeat(140))] },
    { paths: ['ok'], revision: 'HEAD' }, { paths: ['ok'], workspace: '..' }, { paths: ['ok'], maxBytes: 4 },
  ]) {
    const result = await run(args)
    expect(result.errorCode).toBe('INVALID_READ_ARGUMENTS')
    expect(result.content.length).toBeLessThan(2048)
  }
  expect(open).not.toHaveBeenCalled()
})

it('overlaps independent opens, keeps input order and shares both successes and failures only within the call', async () => {
  await write('first', '初')
  await write('second', '')
  await write('denied', 'secret')
  const second = Promise.withResolvers()
  open.mockImplementation(async (file, flags) => {
    if (file === path.join(root, 'first')) await second.promise
    if (file === path.join(root, 'second')) second.resolve()
    if (file === path.join(root, 'denied')) throw Object.assign(Error(file), { code: 'EACCES' })
    return fs.open(file, flags)
  })
  const paths = ['first', 'denied', 'missing', 'second', 'first', 'denied']
  const result = await run({ paths })
  expect(result.errorCode).toBeUndefined()
  const { files } = JSON.parse(result.content)
  expect(files.map((file) => file.path)).toEqual(paths)
  expect(files[0]).toMatchObject({ content: '初', totalBytes: 3, version: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(files[0]).not.toHaveProperty('nextOffset')
  expect(files[1]).toEqual({ path: 'denied', errorCode: 'FILE_ACCESS_DENIED' })
  expect(files[2].errorCode).toBe('FILE_NOT_FOUND')
  expect(files[3]).toMatchObject({ content: '', totalBytes: 0 })
  expect(files[4]).toEqual(files[0])
  expect(files[5]).toEqual(files[1])
  expect(open).toHaveBeenCalledTimes(3)
  await write('first', 'new')
  expect(JSON.parse((await run({ paths: ['first'] })).content).files[0].content).toBe('new')
})

it('denies traversal, links, private roots and Git metadata per path, and checks root identity on every read', async () => {
  const other = path.join(root, '..', 'other')
  for (const dir of [other, path.join(root, 'private'), path.join(root, '.git')]) {
    await fs.mkdir(dir)
    await fs.writeFile(path.join(dir, 'data'), 'secret')
  }
  await fs.symlink(other, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  await write('ok', 'safe')
  const denied = ['../other/data', path.join(other, 'data'), 'link/data', 'private/data', '.git/data']
  const { files } = JSON.parse((await run({ paths: [...denied, 'ok'] })).content)
  expect(files.slice(0, -1)).toEqual(denied.map((path) => ({ path, errorCode: 'WORKSPACE_PATH_DENIED' })))
  expect(files.at(-1).content).toBe('safe')
  await fs.rename(root, root + '-old')
  await fs.mkdir(root)
  await write('ok', 'substitute')
  expect(JSON.parse((await run({ paths: ['ok'] })).content).files).toEqual([
    { path: 'ok', errorCode: 'WORKSPACE_PATH_DENIED' },
  ])
})

it('isolates binary, invalid UTF-8 and non-file failures and continues on a pinned UTF-8 byte boundary', async () => {
  await write('binary', '\0')
  await write('invalid', Buffer.from([255]))
  await fs.mkdir(path.join(root, 'dir'))
  const text = 'a'.repeat(2047) + '😀tail'
  await write('large', text)
  const { files } = JSON.parse((await run({ paths: ['binary', 'invalid', 'dir', 'large'] })).content)
  expect(files.slice(0, 3).map((f) => f.errorCode)).toEqual(['NOT_A_TEXT_FILE', 'INVALID_TEXT_RANGE', 'NOT_A_FILE'])
  const page = files[3]
  expect(page.nextOffset).toBe(2047)
  expect(page.totalBytes).toBe(Buffer.byteLength(text))
  const read = await workspaceReadTool(root, original)
  const args = { path: page.path, offset: page.nextOffset, version: page.version }
  const ctx = { signal: new AbortController().signal }
  expect(page.content + JSON.parse((await read.execute(args, ctx)).content).content).toBe(text)
  await write('large', 'changed')
  expect((await read.execute(args, ctx)).errorCode).toBe('FILE_CHANGED')
})

it('bounds serialized JSON including repeated, heavily escaped paths and content without losing the next byte', async () => {
  const name = '文'.repeat(32), denied = '\u0001'.repeat(200)
  const text = '\ufeff' + '\u0001"\\😀漢\n'.repeat(120)
  await write(name, text)
  const paths = [name, denied, name, denied, name, denied]
  const result = await run({ paths })
  expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(7 * 1024)
  const { files } = JSON.parse(result.content)
  expect(files.map((file) => file.path)).toEqual(paths)
  for (const file of files) {
    if (file.path === denied) expect(file.errorCode).toBe('WORKSPACE_PATH_DENIED')
    else {
      expect(file.nextOffset).toBeGreaterThan(0)
      expect(file.nextOffset).toBeLessThan(file.totalBytes)
      expect(file.nextOffset).toBe(Buffer.byteLength(file.content))
      expect(file.content).toBe(Buffer.from(text).subarray(0, file.nextOffset).toString('utf8'))
      expect(file).toEqual(files[0])
    }
  }
  expect(open).toHaveBeenCalledTimes(1)
})

it('propagates the original cancellation before and during a read even if it resembles a file failure', async () => {
  await write('a', 'data')
  const stop = new AbortController()
  const reason = Object.assign(Error('stop'), { code: 'ENOENT' })
  open.mockImplementationOnce(async () => {
    stop.abort(reason)
    throw reason
  })
  await expect(run({ paths: ['a', 'a'] }, stop.signal)).rejects.toBe(reason)
  await expect(run({ paths: ['a'] }, stop.signal)).rejects.toBe(reason)
  expect(open).toHaveBeenCalledTimes(1)
})
