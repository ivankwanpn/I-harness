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
const guidance = (nextAction) => ({ nextAction, retrySameRequest: false, message: expect.stringMatching(/\S/) })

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
  expect(files[1]).toEqual({ path: 'denied', errorCode: 'FILE_ACCESS_DENIED', guidance: guidance('stop') })
  expect(files[1].guidance.message).not.toContain(root)
  expect(files[2]).toEqual({ path: 'missing', errorCode: 'FILE_NOT_FOUND', guidance: guidance('find_files') })
  expect(files[3]).toMatchObject({ content: '', totalBytes: 0 })
  expect(files[4]).toEqual({ path: 'first', duplicateOf: 0 })
  expect(files[5]).toEqual(files[1])
  expect(open).toHaveBeenCalledTimes(3)
  await write('first', 'new')
  expect(JSON.parse((await run({ paths: ['first'] })).content).files[0].content).toBe('new')
})

it('budgets only first pages and references original request indices, not distinct paths or matching text', async () => {
  const text = '😀漢é'.repeat(227) + '12345' // exactly 2 KiB
  await write('one', text)
  await write('two', text)
  const paths = ['missing', 'one', 'one', 'two', 'one', 'two']
  const result = await run({ paths })
  expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(7 * 1024)
  const { files } = JSON.parse(result.content)
  expect(files.map((file) => file.path)).toEqual(paths)
  expect(files[0].errorCode).toBe('FILE_NOT_FOUND')
  for (const i of [1, 3]) {
    expect(files[i]).toMatchObject({ content: text, totalBytes: 2048, version: expect.any(String) })
    expect(files[i]).not.toHaveProperty('nextOffset')
  }
  expect(files[2]).toEqual({ path: 'one', duplicateOf: 1 })
  expect(files[4]).toEqual({ path: 'one', duplicateOf: 1 })
  expect(files[5]).toEqual({ path: 'two', duplicateOf: 3 })
  expect(open).toHaveBeenCalledTimes(2)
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
  const refusal = { errorCode: 'WORKSPACE_PATH_DENIED', guidance: guidance('stop') }
  expect(files.slice(0, -1)).toEqual(denied.map((path) => ({ path, ...refusal })))
  for (const file of files.slice(0, -1)) expect(file.guidance.message).not.toContain(file.path)
  expect(files.at(-1).content).toBe('safe')
  await fs.rename(root, root + '-old')
  await fs.mkdir(root)
  await write('ok', 'substitute')
  expect(JSON.parse((await run({ paths: ['ok'] })).content).files).toEqual([{ path: 'ok', ...refusal }])
})

it('isolates binary, invalid UTF-8 and non-file failures and continues on a pinned UTF-8 byte boundary', async () => {
  await write('binary', '\0')
  await write('invalid', Buffer.from([255]))
  await fs.mkdir(path.join(root, 'dir'))
  const text = 'a'.repeat(2047) + '😀tail'
  await write('large', text)
  const { files } = JSON.parse((await run({ paths: ['binary', 'invalid', 'dir', 'large'] })).content)
  expect(files.slice(0, 3)).toEqual([
    { path: 'binary', errorCode: 'NOT_A_TEXT_FILE', guidance: guidance('stop') },
    { path: 'invalid', errorCode: 'INVALID_TEXT_RANGE', guidance: guidance('stop') },
    { path: 'dir', errorCode: 'NOT_A_FILE', guidance: guidance('find_files') },
  ])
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

it('continues from the referenced multilingual page when escaped JSON, not the page limit, cuts it short', async () => {
  const name = '文'.repeat(32), denied = '\u0001'.repeat(200)
  const text = '\ufeff' + '\u0001\u0001"\\😀漢é\n'.repeat(130)
  expect(Buffer.byteLength(text)).toBeLessThan(2048)
  await write(name, text)
  const paths = [name, denied, name, denied, name, denied]
  const result = await run({ paths })
  expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(7 * 1024)
  const { files } = JSON.parse(result.content)
  expect(files.map((file) => file.path)).toEqual(paths)
  for (const i of [1, 3, 5]) {
    expect(files[i]).toEqual({ path: denied, errorCode: 'WORKSPACE_PATH_DENIED', guidance: guidance('stop') })
  }
  for (const i of [2, 4]) expect(files[i]).toEqual({ path: name, duplicateOf: 0 })
  expect(open).toHaveBeenCalledTimes(1)

  const page = files[files[4].duplicateOf]
  expect(page.totalBytes).toBe(Buffer.byteLength(text))
  // Even after charging three errors and all paths, the two references take no page shares.
  expect(page.nextOffset).toBeGreaterThan(1024)
  expect(page.nextOffset).toBeLessThan(page.totalBytes)
  expect(page.nextOffset).toBe(Buffer.byteLength(page.content))
  const read = await workspaceReadTool(root, original)
  const args = { path: page.path, offset: page.nextOffset, version: page.version }
  const tail = await read.execute(args, { signal: new AbortController().signal })
  expect(page.content + JSON.parse(tail.content).content).toBe(text)
})

it('fits all six errors and their guidance beside the full 4 KiB of escaped paths', async () => {
  const paths = Array(6).fill('\u0001'.repeat(113))
  paths[0] += 'x'.repeat(4096 - Buffer.byteLength(JSON.stringify(paths)))
  expect(Buffer.byteLength(JSON.stringify(paths))).toBe(4096)
  const result = await run({ paths })
  expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(7 * 1024)
  expect(JSON.parse(result.content).files).toEqual(paths.map((path) => ({
    path, errorCode: 'WORKSPACE_PATH_DENIED', guidance: guidance('stop'),
  })))
  expect(open).not.toHaveBeenCalled()
})

it('uses only public error codes for guidance, never text from host failures', async () => {
  await write('changing', 'before')
  await write('broken', 'text')
  open.mockImplementation(async (file, flags) => {
    if (file === path.join(root, 'broken')) throw Error(`FILE_NOT_FOUND: ${file}`)
    await fs.appendFile(file, '!')
    return fs.open(file, flags)
  })
  const { files } = JSON.parse((await run({ paths: ['changing', 'broken', 'broken'] })).content)
  expect(files[0]).toEqual({ path: 'changing', errorCode: 'FILE_CHANGED', guidance: guidance('read_file') })
  expect(files[1]).toEqual({ path: 'broken', errorCode: 'FILE_READ_FAILED', guidance: guidance('stop') })
  expect(files[1].guidance.message).not.toContain(root)
  expect(files[1].guidance.message).not.toContain('FILE_NOT_FOUND')
  expect(files[2]).toEqual(files[1])
  expect(open).toHaveBeenCalledTimes(2)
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
