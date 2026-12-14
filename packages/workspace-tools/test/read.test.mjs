import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { workspaceReadTool } from '@ih-neo/workspace-tools'
let tmp, root, read
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-workspace-read-'))
  root = path.join(tmp, 'workspace')
  await fs.mkdir(root)
  const tool = await workspaceReadTool(root)
  read = (args, signal = new AbortController().signal) => tool.execute(args, { signal })
})
afterEach(async () => {
  if (
    path.dirname(tmp) !== path.resolve(os.tmpdir()) ||
    !path.basename(tmp).startsWith('neo-workspace-read-')
  )
    throw Error('Unexpected test directory')
  await fs.rm(tmp, { recursive: true, force: true })
})
it('reads ordinary code and pages UTF-8 at genuine character boundaries', async () => {
  const text = 'abc😀\r\n繁體中文\n',
    file = path.join(root, 'source.ts')
  await fs.writeFile(file, text)
  let offset = 0,
    version,
    seen = ''
  do {
    const result = await read({ path: 'source.ts', offset, maxBytes: 5, ...(version && { version }) })
    expect(result.errorCode).toBeUndefined()
    const page = JSON.parse(result.content)
    expect(page.offset).toBe(offset)
    version ??= page.version
    expect(page.version).toBe(version)
    seen += page.content
    offset = page.nextOffset
  } while (offset !== undefined)
  expect(seen).toBe(text)
  expect((await read({ path: 'source.ts', offset: 4 })).errorCode).toBe('INVALID_TEXT_RANGE')
  await fs.appendFile(file, 'changed')
  expect((await read({ path: 'source.ts', version })).errorCode).toBe('FILE_CHANGED')
})
it('handles empty, missing, binary and non-file entries truthfully', async () => {
  await fs.writeFile(path.join(root, 'empty'), '')
  expect(JSON.parse((await read({ path: 'empty' })).content)).toMatchObject({ content: '', totalBytes: 0 })
  expect((await read({ path: 'missing' })).errorCode).toBe('FILE_NOT_FOUND')
  await fs.writeFile(path.join(root, 'bin'), Buffer.from([0, 1]))
  expect((await read({ path: 'bin' })).errorCode).toBe('NOT_A_TEXT_FILE')
  await fs.mkdir(path.join(root, 'dir'))
  expect((await read({ path: 'dir' })).errorCode).toBe('NOT_A_FILE')
  expect((await read({ path: 'empty', unexpected: true })).errorCode).toBe('INVALID_READ_ARGUMENTS')
})
it('limits the read to the selected workspace, including linked directories', async () => {
  const other = path.join(tmp, 'other')
  await fs.mkdir(other)
  await fs.writeFile(path.join(other, 'data'), 'outside fixture')
  await fs.symlink(other, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const p of ['../other/data', path.join(other, 'data'), 'link/data']) {
    const r = await read({ path: p })
    expect(r.errorCode).toBe('WORKSPACE_PATH_DENIED')
    expect(r.content).not.toContain('outside fixture')
  }
})
it('passes through cancellation and rejects out-of-range byte budgets', async () => {
  const c = new AbortController()
  c.abort(Error('stop'))
  await expect(read({ path: 'file' }, c.signal)).rejects.toBe(c.signal.reason)
  for (const maxBytes of [0, 3, 65537, 1.5])
    expect((await read({ path: 'file', maxBytes })).errorCode).toBe('INVALID_READ_ARGUMENTS')
})
