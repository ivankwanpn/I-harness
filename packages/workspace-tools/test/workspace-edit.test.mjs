import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { prepareWorkspaceRestore, workspaceEditTools, workspaceReadTool } from '@ih-neo/workspace-tools'

// Actual disk operations, with a few deterministic interleavings around publication.
const hooks = vi.hoisted(() => ({}))
vi.mock('node:fs/promises', async (get) => {
  const real = await get()
  return {
    ...real,
    async mkdir(name, ...rest) {
      await hooks.beforeMkdir?.(name)
      const result = await real.mkdir(name, ...rest)
      await hooks.mkdir?.(name)
      return result
    },
    async open(name, flags, ...rest) {
      const handle = await real.open(name, flags, ...rest)
      if (flags === 'wx' && hooks.staged) {
        const close = handle.close.bind(handle)
        handle.close = async () => {
          await close()
          await hooks.staged(name)
        }
      }
      return handle
    },
    async link(source, target) {
      await hooks.beforeLink?.(target, source)
      await real.link(source, target)
      if (path.dirname(source) === path.dirname(target)) await hooks.published?.()
    },
    async rename(source, target) {
      await hooks.beforeRename?.(source, target)
      await real.rename(source, target)
      await hooks.renamed?.(source, target)
    },
  }
})

let base, tmp, root, bound, tools, read, create, edit
const context = (signal = new AbortController().signal) => ({ signal, liveAdmission: true })
const file = (name) => path.join(root, name)
const input = (version) => ({ path: 'a', version, oldText: 'old', newText: 'new' })
beforeEach(async () => {
  base = await fs.realpath(process.env.IH_NEO_TEST_ROOT ?? os.tmpdir())
  tmp = await fs.mkdtemp(path.join(base, 'neo-workspace-edit-'))
  root = path.join(tmp, 'workspace')
  await fs.mkdir(root)
  const { dev, ino } = await fs.stat(root, { bigint: true })
  bound = { dev, ino }
  tools = await workspaceEditTools(root, bound)
  const reader = await workspaceReadTool(root, bound)
  read = async (name, options) => {
    const result = await reader.execute({ path: name, ...options }, context())
    expect(result.errorCode).toBeUndefined()
    return JSON.parse(result.content)
  }
  create = (args, signal) => tools[0].execute(args, context(signal))
  edit = (args, signal) => tools[1].execute(args, context(signal))
})
afterEach(async () => {
  for (const key of Object.keys(hooks)) delete hooks[key]
  if (path.dirname(tmp) !== base || !path.basename(tmp).startsWith('neo-workspace-edit-'))
    throw Error('Unexpected test directory')
  await fs.rm(tmp, { recursive: true, force: true })
})

it('exposes two live, per-call write tools with closed schemas', () => {
  expect(tools.map((tool) => tool.definition.name)).toEqual(['create_workspace_file', 'edit_workspace_file'])
  for (const [index, tool] of tools.entries()) {
    expect(tool).toMatchObject({ effect: 'write', confirmEachCall: true, requiresLiveAdmission: true })
    const fields = index ? ['path', 'version', 'oldText', 'newText'] : ['path', 'content']
    expect(tool.definition.inputSchema).toMatchObject({
      type: 'object',
      required: fields,
      additionalProperties: false,
    })
    expect(Object.keys(tool.definition.inputSchema.properties)).toEqual(fields)
  }
  expect(tools[0].definition.description).toMatch(/relative to the workspace root/i)
  expect(tools[0].definition.description).toMatch(/missing parent directories.*created automatically/i)
  expect(tools[0].definition.description).toMatch(/never overwritten/i)
  expect(tools[0].definition.inputSchema.properties.path.description).toMatch(/workspace-relative/i)
  expect(tools[0].definition.inputSchema.properties.path.description).toMatch(/missing parent directories/i)
})

it('round trips read_file versions, mode, literal replacement, BOM and mixed line endings without Git', async () => {
  await fs.mkdir(file('docs'))
  const name = 'docs/繁體 中文.md',
    content = '\uFEFFfirst😀\r\nold\nlast\r'
  const created = await create({ path: name, content })
  expect(created.errorCode).toBeUndefined()
  const page = await read(name)
  expect(page.content).toBe(content)
  expect(JSON.parse(created.content)).toEqual({
    path: name,
    version: page.version,
    totalBytes: Buffer.byteLength(content),
  })
  if (process.platform !== 'win32') await fs.chmod(file(name), 0o751)
  const mode = (await fs.stat(file(name))).mode
  const { version } = await read(name)
  const result = await edit({ path: name, version, oldText: 'old', newText: '$&🌱' })
  expect(result.errorCode).toBeUndefined()
  const receipt = JSON.parse(result.content)
  expect(receipt.version).not.toBe(version)
  expect(receipt.line).toBe(2)
  const { line: reportedLine, restore, ...saved } = receipt
  expect(restore).toEqual({ offset: content.indexOf('old'), original: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(reportedLine).toBe(2)
  expect(await read(name, { version: receipt.version })).toMatchObject({
    ...saved,
    content: '\uFEFFfirst😀\r\n$&🌱\nlast\r',
  })
  expect((await fs.stat(file(name))).mode).toBe(mode)
  expect((await fs.stat(file(name))).nlink).toBe(1)
  const removed = await edit({ path: name, version: receipt.version, oldText: '$&🌱\n', newText: '' })
  expect(removed.errorCode).toBeUndefined()
  expect(await fs.readFile(file(name), 'utf8')).toBe('\uFEFFfirst😀\r\nlast\r')
  expect(await fs.readdir(root)).toEqual(['docs'])
  expect(await fs.readdir(file('docs'))).toEqual(['繁體 中文.md'])
})

it('creates absent files in existing directories, auto-creates missing parents, and validates the complete argument object', async () => {
  expect((await create({ path: 'missing/a', content: '' })).errorCode).toBeUndefined()
  expect((await create({ path: 'a', content: '' })).errorCode).toBeUndefined()
  expect((await create({ path: 'a', content: 'overwrite' })).errorCode).toBe('FILE_EXISTS')
  for (const args of [{ path: 'b' }, { path: 'b', content: 1 }, { path: 'b', content: '', extra: 1 }])
    expect((await create(args)).errorCode).toBe('INVALID_WRITE_ARGUMENTS')
  for (const content of ['x\0', '\ud800', '\udc00'])
    expect((await create({ path: 'b', content })).errorCode).toBe('NOT_A_TEXT_FILE')
  expect(await fs.readdir(root).then((names) => names.sort())).toEqual(['a', 'missing'])
  expect(await fs.readdir(file('missing'))).toEqual(['a'])
  expect(await fs.readFile(file('missing/a'), 'utf8')).toBe('')
  expect(await fs.readFile(file('a'), 'utf8')).toBe('')
})

it('scaffolds deeply nested files, reuses existing parents, and keeps existing files untouched', async () => {
  await fs.mkdir(file('existing'))
  await fs.writeFile(file('existing/keep.txt'), 'keep\n')
  const name = 'existing/habit-loop/src/runtime/errors.mjs'
  const content = 'export const errors = []\n'
  const result = await create({ path: name, content })
  expect(result.errorCode).toBeUndefined()
  const page = await read(name)
  expect(page.content).toBe(content)
  expect(JSON.parse(result.content)).toEqual({
    path: name,
    version: page.version,
    totalBytes: Buffer.byteLength(content),
  })
  for (const dir of ['habit-loop', 'habit-loop/src', 'habit-loop/src/runtime']) {
    expect((await fs.stat(file('existing/' + dir))).isDirectory()).toBe(true)
  }
  expect(await fs.readFile(file('existing/keep.txt'), 'utf8')).toBe('keep\n')
  const sibling = 'existing/habit-loop/src/runtime/index.mjs'
  expect((await create({ path: sibling, content: 'export {}\n' })).errorCode).toBeUndefined()
  expect(await fs.readFile(file(sibling), 'utf8')).toBe('export {}\n')
  expect(await fs.readdir(file('existing/habit-loop/src/runtime')).then((names) => names.sort())).toEqual([
    'errors.mjs',
    'index.mjs',
  ])
  await fs.mkdir(file('occupied'))
  expect((await create({ path: 'occupied', content: 'x' })).errorCode).toBe('FILE_EXISTS')
  expect((await fs.stat(file('occupied'))).isDirectory()).toBe(true)
})

it('cleans up only its own empty parents after staging failure or cancellation', async () => {
  await fs.writeFile(file('existing'), 'keep')
  hooks.staged = () => {
    throw Error('private disk error')
  }
  const failed = await create({ path: 'new/deep/a.txt', content: 'x' })
  expect(failed).toMatchObject({ errorCode: 'FILE_WRITE_FAILED' })
  expect(failed.content).not.toContain('private')
  expect(await fs.readdir(root).then((names) => names.sort())).toEqual(['existing'])
  expect(await fs.readFile(file('existing'), 'utf8')).toBe('keep')
  delete hooks.staged
  const controller = new AbortController()
  hooks.staged = () => controller.abort()
  const cancelled = await create({ path: 'cancelled/nested/a.txt', content: 'x' }, controller.signal)
  expect(cancelled.errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
  expect(cancelled.outcomeUnknown).toBeUndefined()
  expect(await fs.readdir(root).then((names) => names.sort())).toEqual(['existing'])
})

it('reports blocked parents and permission failures without losing sibling entries', async () => {
  await fs.writeFile(file('blocker'), 'keep')
  const blocked = await create({ path: 'blocker/nested/a.txt', content: 'x' })
  expect(blocked.errorCode).toBe('WORKSPACE_PARENT_NOT_DIRECTORY')
  expect(blocked.content).toMatch(/parent "blocker" is not a directory/i)
  expect(blocked.content).toMatch(/move the blocking entry/i)
  expect(await fs.readFile(file('blocker'), 'utf8')).toBe('keep')
  expect(await fs.readdir(root)).toEqual(['blocker'])
  let calls = 0
  hooks.beforeMkdir = () => {
    if (++calls === 2) throw Object.assign(Error('private permission'), { code: 'EACCES' })
  }
  const denied = await create({ path: 'new/first/second/a.txt', content: 'x' })
  expect(denied.errorCode).toBe('FILE_ACCESS_DENIED')
  expect(denied.content).toMatch(/create its parent directories.*permission/i)
  expect(denied.content).not.toContain('private')
  expect(await fs.readdir(root)).toEqual(['blocker'])
})

it('never replaces a competing file in a newly scaffolded parent and keeps its occupied directories', async () => {
  let target
  hooks.beforeLink = async (name) => {
    if (name === file('new/deep/a.txt')) await fs.writeFile((target = name), 'competitor', { flag: 'wx' })
  }
  const result = await create({ path: 'new/deep/a.txt', content: 'ours' })
  expect(result.errorCode).toBe('FILE_EXISTS')
  expect(target).toBe(file('new/deep/a.txt'))
  expect(await fs.readFile(target, 'utf8')).toBe('competitor')
  expect(await fs.readdir(root)).toEqual(['new'])
  expect(await fs.readdir(file('new/deep'))).toEqual(['a.txt'])
})

it('stops parent creation when a created directory is swapped for a junction', async () => {
  const outside = path.join(tmp, 'race-outside')
  await fs.mkdir(outside)
  hooks.mkdir = async (name) => {
    if (name !== file('race')) return
    await fs.rmdir(name)
    await fs.symlink(outside, name, process.platform === 'win32' ? 'junction' : 'dir')
  }
  const result = await create({ path: 'race/deep/a.txt', content: 'x' })
  expect(result.errorCode).toBe('WORKSPACE_PATH_DENIED')
  expect(await fs.readdir(outside)).toEqual([])
})

it('requires the current version and exactly one nonempty match, including overlapping matches', async () => {
  const content = 'aaa old\r\n'
  await fs.writeFile(file('a'), content)
  const args = input((await read('a')).version)
  for (const [change, errorCode] of [
    [{ version: undefined }, 'INVALID_WRITE_ARGUMENTS'],
    [{ version: 'wrong' }, 'INVALID_WRITE_ARGUMENTS'],
    [{ version: '0'.repeat(64) }, 'FILE_CHANGED'],
    [{ extra: false }, 'INVALID_WRITE_ARGUMENTS'],
    [{ oldText: '' }, 'INVALID_WRITE_ARGUMENTS'],
    [{ oldText: 'aa' }, 'AMBIGUOUS_EDIT'],
    [{ oldText: 'old\n\n' }, 'EDIT_NOT_FOUND'],
    [{ newText: 'old' }, 'NO_CHANGE'],
    [{ newText: '\ud800' }, 'NOT_A_TEXT_FILE'],
    [{ newText: '\0' }, 'NOT_A_TEXT_FILE'],
  ]) {
    const result = await edit({ ...args, ...change })
    expect(result.errorCode).toBe(errorCode)
    expect(result.outcomeUnknown).toBeUndefined()
  }
  await fs.appendFile(file('a'), 'changed')
  const stale = await edit(args)
  expect(stale.errorCode).toBe('FILE_CHANGED')
  expect(stale.content).toContain('-version ' + args.version + '\n+version ' + (await read('a')).version)
  expect(await fs.readFile(file('a'), 'utf8')).toBe(content + 'changed')
})

it('leaves a read-only file and its permissions intact', async () => {
  await fs.writeFile(file('a'), 'old')
  await fs.chmod(file('a'), 0o444)
  try {
    const mode = (await fs.stat(file('a'))).mode
    expect((await edit(input((await read('a')).version))).errorCode).toBe('WORKSPACE_PATH_DENIED')
    expect(await fs.readFile(file('a'), 'utf8')).toBe('old')
    expect((await fs.stat(file('a'))).mode).toBe(mode)
  } finally {
    await fs.chmod(file('a'), 0o600)
  }
})

it('checks the whole source for binary or invalid UTF-8 beyond the page read and bounds UTF-8 bytes', async () => {
  for (const byte of [0, 0xff]) {
    await fs.writeFile(file('a'), Buffer.from([111, 108, 100, 10, byte]))
    const { version } = await read('a', { maxBytes: 4 })
    expect((await edit(input(version))).errorCode).toBe('NOT_A_TEXT_FILE')
    expect((await fs.readFile(file('a')))[4]).toBe(byte)
  }
  await fs.truncate(file('a'), 2 * 1024 * 1024 + 1)
  const { version } = await read('a', { maxBytes: 4 })
  expect((await edit(input(version))).errorCode).toBe('FILE_TOO_LARGE')
  expect((await create({ path: 'b', content: '字'.repeat(700000) })).errorCode).toBe('FILE_TOO_LARGE')
  await fs.writeFile(file('a'), 'old + suffix')
  const expanded = { ...input((await read('a')).version), newText: '字'.repeat(699050) }
  expect((await edit(expanded)).errorCode).toBe('FILE_TOO_LARGE')
  expect(await fs.readFile(file('a'), 'utf8')).toBe('old + suffix')
  expect(await fs.readdir(root)).toEqual(['a'])
})

it('rejects traversal, VCS internals, alternate spellings, streams and device names for both operations', async () => {
  await fs.mkdir(file('Docs'))
  for (const name of [
    '', '..', './a', '../a', 'x/../a', 'missing/../../outside', 'missing/../outside', '/a', '/tmp/outside',
    'C:a', 'C:/a', 'C:/outside/a', '\\\\server\\a', 'a//b', 'a/', 'x\\a',
    'a\0b', 'x\nfoo', '\ud800', 'a.', 'a ', 'a:stream', 'NUL', 'con .txt', 'conout$', 'com¹.log',
    'Lpt1', '.git', '.Git/config', 'x/.hg/store', '.svn/a', '.bzr/a', 'git~1/a', '.g\u200cit/a',
    'docs/new', 'DOCS',
  ]) {
    expect((await create({ path: name, content: 'test' })).errorCode).toBe('WORKSPACE_PATH_DENIED')
    expect((await edit({ ...input('0'.repeat(64)), path: name })).errorCode).toBe('WORKSPACE_PATH_DENIED')
  }
  expect(await fs.readdir(root)).toEqual(['Docs'])
  expect(await fs.readdir(file('Docs'))).toEqual([])
})

it('rejects linked directories inside and outside the root, and files with another hard link', async () => {
  const outside = path.join(tmp, 'other')
  await fs.mkdir(outside)
  await fs.mkdir(file('inner'))
  await fs.writeFile(file('a'), 'old')
  await fs.link(file('a'), path.join(outside, 'other'))
  const args = input((await read('a')).version)
  expect((await edit(args)).errorCode).toBe('WORKSPACE_PATH_DENIED')
  if (process.platform !== 'win32') {
    await fs.writeFile(file('plain'), 'old')
    await fs.symlink(file('plain'), file('alias'))
    const version = (await read('plain')).version
    expect((await edit({ ...input(version), path: 'alias' })).errorCode).toBe('WORKSPACE_PATH_DENIED')
    expect(await fs.readFile(file('plain'), 'utf8')).toBe('old')
  }
  for (const [name, dest] of [['sub', file('inner')], ['external', outside]]) {
    await fs.symlink(dest, file(name), process.platform === 'win32' ? 'junction' : 'dir')
    expect((await create({ path: name + '/b', content: 'x' })).errorCode).toBe('WORKSPACE_PATH_DENIED')
    expect((await create({ path: name + '/deep/nested/b', content: 'x' })).errorCode).toBe('WORKSPACE_PATH_DENIED')
    expect((await edit({ ...args, path: name + '/other' })).errorCode).toBe('WORKSPACE_PATH_DENIED')
  }
  expect(await fs.readdir(file('inner'))).toEqual([])
  expect(await fs.readdir(outside)).toEqual(['other'])
  expect(await fs.readFile(path.join(outside, 'other'), 'utf8')).toBe('old')
})

it('refuses a replacement workspace at the same path', async () => {
  await fs.rename(root, path.join(tmp, 'previous'))
  await fs.mkdir(root)
  expect((await create({ path: 'a', content: 'hi' })).errorCode).toBe('WORKSPACE_PATH_DENIED')
  expect(await fs.readdir(root)).toEqual([])
})

it('cancels before publication, including after staging, and cleans up only its own temporary', async () => {
  const controller = new AbortController()
  hooks.staged = () => controller.abort()
  for (let i = 0; i < 2; i++) {
    const result = await create({ path: 'a', content: 'new' }, controller.signal)
    expect(result.errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
    expect(result.outcomeUnknown).toBeUndefined()
  }
  expect(await fs.readdir(root)).toEqual([])
})

it('does not overwrite a competing create or an edit made while staging', async () => {
  hooks.beforeLink = (target) => fs.writeFile(target, 'old', { flag: 'wx' })
  expect((await create({ path: 'a', content: 'new' })).errorCode).toBe('FILE_EXISTS')
  hooks.staged = () => fs.appendFile(file('a'), ' changed')
  expect((await edit(input((await read('a')).version))).errorCode).toBe('FILE_CHANGED')
  expect(await fs.readFile(file('a'), 'utf8')).toBe('old changed')
  expect(await fs.readdir(root)).toEqual(['a'])
})

it('preserves an external atomic replacement made inside the final rename call', async () => {
  await fs.writeFile(file('a'), 'old')
  const args = input((await read('a')).version)
  const replacement = file('editor-save')
  await fs.writeFile(replacement, 'external')
  const saved = await fs.stat(replacement, { bigint: true })
  let calls = 0
  hooks.beforeRename = async () => {
    calls++
    await fs.rename(replacement, file('a'))
  }
  const result = await edit(args)
  expect(calls).toBe(1)
  expect(await fs.readFile(file('a'), 'utf8')).toBe('external')
  expect(await fs.stat(file('a'), { bigint: true })).toMatchObject({
    ino: saved.ino,
    mode: saved.mode,
    mtimeNs: saved.mtimeNs,
    nlink: 1n,
  })
  expect(result.errorCode).toBe('FILE_CHANGED')
  expect(result.outcomeUnknown).toBeUndefined()
  expect(await fs.readdir(root)).toEqual(['a'])
})

it('rejects a second save at publication and shows just the changed invoice line', async () => {
  const first = '// external note\namount = 100\nunrelated line\n'
  await fs.writeFile(file('a'), first)
  const { version } = await read('a')
  const second = first.replace('100', '200')
  hooks.beforeRename = () => fs.writeFile(file('a'), second)
  const result = await edit({ path: 'a', version, oldText: '100', newText: '150' })
  expect(result.errorCode).toBe('FILE_CHANGED')
  expect(result.content).toContain('-amount = 100')
  expect(result.content).toContain('+amount = 200')
  expect(result.content).not.toMatch(/external note|unrelated line/)
  expect(await fs.readFile(file('a'), 'utf8')).toBe(second)
  expect(await fs.readdir(root)).toEqual(['a'])
})

it('checks displaced bytes even for an in-place edit with the same inode, size and mtime', async () => {
  const time = 1700000000
  await fs.writeFile(file('a'), 'old')
  await fs.utimes(file('a'), time, time)
  const before = await fs.stat(file('a'), { bigint: true })
  hooks.beforeRename = async () => {
    await fs.writeFile(file('a'), 'xyz')
    await fs.utimes(file('a'), time, time)
  }
  const result = await edit(input((await read('a')).version))
  expect(result.errorCode).toBe('FILE_CHANGED')
  expect(await fs.readFile(file('a'), 'utf8')).toBe('xyz')
  expect(await fs.stat(file('a'), { bigint: true })).toMatchObject({
    ino: before.ino,
    size: before.size,
    mtimeNs: before.mtimeNs,
    nlink: 1n,
  })
  expect(await fs.readdir(root)).toEqual(['a'])
})

it('retains the displaced external file and names it when a third writer blocks recovery', async () => {
  await fs.mkdir(file('docs'))
  const name = 'docs/a'
  await fs.writeFile(file(name), 'old')
  await fs.writeFile(file('save'), 'external')
  const saved = await fs.stat(file('save'), { bigint: true })
  hooks.beforeRename = () => fs.rename(file('save'), file(name))
  hooks.renamed = () => fs.writeFile(file(name), 'third', { flag: 'wx' })
  const result = await edit({ ...input((await read(name)).version), path: name })
  expect(result).toMatchObject({ errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true })
  expect(result.content).not.toContain(root)
  const { recoveryPath } = JSON.parse(result.content)
  expect(recoveryPath).toMatch(/^docs\/\.ih-edit-[a-z0-9]{6}\/a$/i)
  expect(await fs.readFile(file(name), 'utf8')).toBe('third')
  expect(await fs.readFile(file(recoveryPath), 'utf8')).toBe('external')
  expect(await fs.stat(file(recoveryPath), { bigint: true })).toMatchObject({ ino: saved.ino, nlink: 1n })
  expect((await create({ path: recoveryPath + '.new', content: '' })).errorCode).toBe('WORKSPACE_PATH_DENIED')
  expect((await fs.readdir(file('docs'))).sort()).toEqual([path.basename(path.dirname(recoveryPath)), 'a'])
})

it('never replaces a competing creation in the gap before the publication link', async () => {
  await fs.writeFile(file('a'), 'old')
  hooks.beforeLink = async (target, source) => {
    if (target === file('a') && path.dirname(source) === root)
      await fs.writeFile(target, 'third', { flag: 'wx' })
  }
  const result = await edit(input((await read('a')).version))
  expect(result).toMatchObject({ errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true })
  const { recoveryPath } = JSON.parse(result.content)
  expect(await fs.readFile(file('a'), 'utf8')).toBe('third')
  expect(await fs.readFile(file(recoveryPath), 'utf8')).toBe('old')
})

it('restores the original on cancellation after displacement and before publication', async () => {
  await fs.writeFile(file('a'), 'old')
  const initial = await fs.stat(file('a'), { bigint: true })
  const controller = new AbortController()
  hooks.renamed = () => controller.abort()
  const result = await edit(input((await read('a')).version), controller.signal)
  expect(controller.signal.aborted).toBe(true)
  expect(result.errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
  expect(result.outcomeUnknown).toBeUndefined()
  expect(await fs.stat(file('a'), { bigint: true })).toMatchObject({ ino: initial.ino, nlink: 1n })
  expect(await fs.readFile(file('a'), 'utf8')).toBe('old')
  expect(await fs.readdir(root)).toEqual(['a'])
})

it.each(['staged', 'renamed'])('checks the original executor after the file was %s without publishing stale bytes', async point => {
  await fs.writeFile(file('a'), 'old')
  const args = input((await read('a')).version)
  const before = await fs.stat(file('a'), { bigint: true })
  const ctx = { ...context(), sessionId: 's', inputId: 'run-1', start: 2, request: 3, callId: 'write' }
  let generation = 'run-1'
  const authorize = vi.fn(async original => original.inputId === generation)
  const tool = workspaceEditTools(root, bound, undefined, authorize)[1]
  hooks[point] = () => { generation = 'run-2' }
  hooks.beforeRename = vi.fn()
  hooks.published = vi.fn()
  const result = await tool.execute(args, ctx)
  expect(result.errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
  expect(result.outcomeUnknown).toBeUndefined()
  expect(authorize.mock.calls.map(([, phase]) => phase)).toEqual(point === 'staged' ? ['capture'] : ['capture', 'publish'])
  for (const [original, , path] of authorize.mock.calls) {
    expect(original).toBe(ctx)
    expect(path).toBe('a')
  }
  expect(hooks.beforeRename).toHaveBeenCalledTimes(point === 'staged' ? 0 : 1)
  expect(hooks.published).not.toHaveBeenCalled()
  expect(await fs.stat(file('a'), { bigint: true })).toMatchObject({ ino: before.ino, nlink: 1n })
  expect(await fs.readFile(file('a'), 'utf8')).toBe('old')
  expect(await fs.readdir(root)).toEqual(['a'])
})

it.each(['mkdir', 'publish', 'error', 'unverified'])('refuses a new file when authority is lost at %s', async point => {
  const authorize = vi.fn(async (_ctx, phase) => {
    if (phase === 'mkdir') return point !== 'mkdir'
    if (point === 'error') throw Error('private receipt failure')
    return point === 'unverified' ? 'true' : false
  })
  const tool = workspaceEditTools(root, bound, undefined, authorize)[0]
  hooks.beforeMkdir = vi.fn()
  hooks.published = vi.fn()
  const result = await tool.execute({ path: 'sub/a', content: 'new' }, context())
  expect(result.errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
  expect(result.content).not.toContain('private')
  expect(hooks.beforeMkdir).toHaveBeenCalledTimes(point === 'mkdir' ? 0 : 1)
  expect(hooks.published).not.toHaveBeenCalled()
  expect(await fs.readdir(root)).toEqual([])
})

it('allows the original executor to publish once and still checks files changed during the final lookup', async () => {
  let staged
  hooks.staged = name => { staged = name }
  hooks.published = vi.fn()
  const authorize = vi.fn(async (_ctx, phase) => {
    if (phase === 'publish' && hooks.published.mock.calls.length) await fs.appendFile(staged, 'changed')
    return true
  })
  const [start, replace] = workspaceEditTools(root, bound, undefined, authorize)
  const created = await start.execute({ path: 'a', content: 'old' }, context())
  expect(created.errorCode).toBeUndefined()
  const result = await replace.execute(input(JSON.parse(created.content).version), context())
  expect(result.errorCode).toBe('FILE_CHANGED')
  expect(authorize.mock.calls.map(([, phase]) => phase)).toEqual(['publish', 'capture', 'publish'])
  expect(hooks.published).toHaveBeenCalledTimes(1)
  expect(await fs.readFile(file('a'), 'utf8')).toBe('old')
  expect(await fs.readdir(root)).toEqual(['a'])
})

it('does not move an external save made while the owner lookup was awaiting confirmation', async () => {
  await fs.writeFile(file('a'), 'old')
  const args = input((await read('a')).version)
  const authorize = vi.fn(async (_ctx, phase) => {
    if (phase === 'capture') await fs.writeFile(file('a'), 'external')
    return true
  })
  hooks.beforeRename = vi.fn()
  const result = await workspaceEditTools(root, bound, undefined, authorize)[1].execute(args, context())
  expect(result.errorCode).toBe('FILE_CHANGED')
  expect(hooks.beforeRename).not.toHaveBeenCalled()
  expect(await fs.readFile(file('a'), 'utf8')).toBe('external')
  expect(await fs.readdir(root)).toEqual(['a'])
})

it('recovers a completed but unacknowledged move without publishing the staged file', async () => {
  await fs.writeFile(file('a'), 'old')
  let calls = 0
  hooks.renamed = () => {
    calls++
    throw Error('private native error')
  }
  const result = await edit(input((await read('a')).version))
  expect(result.errorCode).toBe('FILE_WRITE_FAILED')
  expect(result.content).not.toContain('private')
  expect(calls).toBe(1)
  expect(await fs.readFile(file('a'), 'utf8')).toBe('old')
  expect(await fs.readdir(root)).toEqual(['a'])
})

it('restores the original when the publication link fails after a successful move', async () => {
  await fs.writeFile(file('a'), 'old')
  const initial = await fs.stat(file('a'), { bigint: true })
  let attempts = 0
  hooks.beforeLink = (target, source) => {
    if (target === file('a') && path.dirname(source) === root) {
      attempts++
      throw Object.assign(Error('failed'), { code: 'EIO' })
    }
  }
  const result = await edit(input((await read('a')).version))
  expect(result).toMatchObject({ errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true })
  expect(attempts).toBe(1)
  expect(await fs.stat(file('a'), { bigint: true })).toMatchObject({ ino: initial.ino, nlink: 1n })
  expect(await fs.readFile(file('a'), 'utf8')).toBe('old')
  expect(await fs.readdir(root)).toEqual(['a'])
})

it('does not displace a file on a filesystem without hard link support', async () => {
  await fs.writeFile(file('a'), 'old')
  const { version } = await read('a')
  let moved = false
  hooks.beforeLink = () => {
    throw Object.assign(Error('unsupported'), { code: 'ENOTSUP' })
  }
  hooks.beforeRename = () => {
    moved = true
  }
  expect((await edit(input(version))).errorCode).toBe('FILE_WRITE_FAILED')
  expect(moved).toBe(false)
  expect((await read('a', { version })).content).toBe('old')
  expect(await fs.readdir(root)).toEqual(['a'])
})

it.each(['modified', 'replaced'])('keeps a recovery entry %s by another writer', async (kind) => {
  await fs.writeFile(file('a'), 'old')
  let saved
  hooks.renamed = (_, target) => {
    saved = target
  }
  hooks.published = async () => {
    if (kind === 'replaced') await fs.rename(saved, file('moved'))
    await fs.writeFile(saved, 'external')
  }
  const result = await edit(input((await read('a')).version))
  expect(result).toMatchObject({ errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true })
  expect(file(JSON.parse(result.content).recoveryPath)).toBe(saved)
  expect(await fs.readFile(saved, 'utf8')).toBe('external')
  expect(await fs.readFile(file('a'), 'utf8')).toBe('new')
  if (kind === 'replaced') expect(await fs.readFile(file('moved'), 'utf8')).toBe('old')
})

it('never recursively removes unexpected metadata in the recovery directory', async () => {
  await fs.writeFile(file('a'), 'old')
  hooks.renamed = (_, target) => fs.writeFile(path.join(path.dirname(target), 'metadata'), 'external')
  const result = await edit(input((await read('a')).version))
  expect(result).toMatchObject({ errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true })
  const { recoveryPath } = JSON.parse(result.content)
  expect(recoveryPath).toMatch(/^\.ih-edit-[a-z0-9]{6}$/i)
  expect(await fs.readdir(file(recoveryPath))).toEqual(['metadata'])
  expect(await fs.readFile(path.join(file(recoveryPath), 'metadata'), 'utf8')).toBe('external')
  expect(await fs.readFile(file('a'), 'utf8')).toBe('new')
})

it('prevents two sessions from simultaneously replacing the same observed version', async () => {
  await fs.writeFile(file('a'), 'old')
  const args = input((await read('a')).version)
  const other = await workspaceEditTools(root, bound)
  const [first, second] = await Promise.all([
    edit(args),
    other[1].execute({ ...args, newText: 'second' }, context()),
  ])
  expect(first.errorCode).toBeUndefined()
  expect(second.errorCode).toBe('FILE_BUSY')
  expect(await fs.readFile(file('a'), 'utf8')).toBe('new')
  expect(await fs.readdir(root)).toEqual(['a'])
})

it('keeps a substituted temporary intact and reports that cleanup could not be confirmed', async () => {
  let substitute
  hooks.staged = async (name) => {
    substitute = name
    await fs.rename(name, file('moved'))
    await fs.writeFile(name, 'unrelated')
  }
  const result = await create({ path: 'a', content: 'new' })
  expect(result.outcomeUnknown).toBe(true)
  expect(await fs.readFile(substitute, 'utf8')).toBe('unrelated')
  await expect(fs.stat(file('a'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('holds an unconfirmed publication without retrying or disclosing native errors', async () => {
  await fs.writeFile(file('a'), 'old')
  let calls = 0
  hooks.published = () => {
    calls++
    throw Error('private native error')
  }
  const result = await edit(input((await read('a')).version))
  expect(result).toMatchObject({ outcomeUnknown: true, errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN' })
  expect(result.content).not.toContain('private')
  expect(calls).toBe(1)
  expect(await fs.readFile(file('a'), 'utf8')).toBe('new')
  expect(await fs.readdir(root)).toEqual(['a'])
})

it('reports a confirmed edit even on late cancellation, and holds an unverified result', async () => {
  await fs.writeFile(file('a'), 'old')
  const first = new AbortController()
  hooks.published = () => first.abort()
  const result = await edit(input((await read('a')).version), first.signal)
  expect(result.errorCode).toBeUndefined()
  const page = await read('a', { version: JSON.parse(result.content).version })
  expect(page.content).toBe('new')

  const second = new AbortController()
  hooks.published = async () => {
    second.abort()
    await fs.writeFile(file('a'), 'other')
  }
  const args = { path: 'a', version: page.version, oldText: 'new', newText: 'ours' }
  expect(await edit(args, second.signal)).toMatchObject({
    outcomeUnknown: true,
    errorCode: 'TOOL_CANCELLED_OUTCOME_UNKNOWN',
  })
  expect(await fs.readFile(file('a'), 'utf8')).toBe('other')
})

it('reports the line of the replaced text as read before the edit', async () => {
  await create({ path: 'lines.txt', content: 'one\ntwo\nthree\nfour\n' })
  const page = await read('lines.txt')
  const third = await edit({ path: 'lines.txt', version: page.version, oldText: 'three', newText: 'THREE' })
  expect(third.errorCode).toBeUndefined()
  expect(JSON.parse(third.content).line).toBe(3)
  const first = await edit({ path: 'lines.txt', version: JSON.parse(third.content).version, oldText: 'one\ntwo', newText: 'ONE\nTWO' })
  expect(first.errorCode).toBeUndefined()
  expect(JSON.parse(first.content).line).toBe(1)
})

async function recordEdit(name, oldText, newText) {
  const priorVersion = (await read(name)).version
  const result = await edit({ path: name, version: priorVersion, oldText, newText })
  expect(result.errorCode).toBeUndefined()
  const {version, restore} = JSON.parse(result.content)
  return {kind:'edit', oldText, newText, priorVersion, version, restore}
}

const prepareUndo = (name, steps, signal = context().signal) =>
  prepareWorkspaceRestore(root, bound, name, steps, signal)

it('prefers an exact match and offsets it correctly when a CRLF or LF equivalent also exists', async () => {
  const content = 'first\r\nsecond\nfirst\nsecond\n'
  await fs.writeFile(file('a'), content)
  const args = { path: 'a', version: (await read('a')).version, oldText: 'first\nsecond', newText: 'EDIT' }
  const result = await edit(args)
  expect(result.errorCode).toBeUndefined()
  const receipt = JSON.parse(result.content)
  expect(receipt.restore.offset).toBe(content.indexOf('first\nsecond'))
  expect(receipt.line).toBe(3)
  expect(await fs.readFile(file('a'), 'utf8')).toBe('first\r\nsecond\nEDIT\n')
})

it('refuses ambiguous, mixed-ending and unchanged equivalent matches without fuzzy fallback', async () => {
  const duplicate = 'a\r\nb\na\r\nb'
  await fs.writeFile(file('a'), duplicate)
  const ambiguous = await edit({ path: 'a', version: (await read('a')).version, oldText: 'a\nb', newText: 'x' })
  expect(ambiguous.errorCode).toBe('AMBIGUOUS_EDIT')
  expect(await fs.readFile(file('a'), 'utf8')).toBe(duplicate)

  const overlapping = 't\nt\nt\r\nt'
  await fs.writeFile(file('b'), overlapping)
  const exactAmbiguous = await edit({ path: 'b', version: (await read('b')).version, oldText: 't\nt', newText: 'x' })
  expect(exactAmbiguous.errorCode).toBe('AMBIGUOUS_EDIT')
  expect(await fs.readFile(file('b'), 'utf8')).toBe(overlapping)

  const mixedFile = 'a\r\nb\nc'
  await fs.writeFile(file('c'), mixedFile)
  const mixedEdit = await edit({ path: 'c', version: (await read('c')).version, oldText: 'a\nb\nc', newText: 'x' })
  expect(mixedEdit.errorCode).toBe('EDIT_NOT_FOUND')
  expect(await fs.readFile(file('c'), 'utf8')).toBe(mixedFile)

  const crlfFile = 'a\r\nb\r\nc'
  await fs.writeFile(file('d'), crlfFile)
  const mixedOld = await edit({ path: 'd', version: (await read('d')).version, oldText: 'a\r\nb\nc', newText: 'x' })
  expect(mixedOld.errorCode).toBe('EDIT_NOT_FOUND')
  expect(await fs.readFile(file('d'), 'utf8')).toBe(crlfFile)

  const unchanged = 'a\r\nb'
  await fs.writeFile(file('e'), unchanged)
  const noop = await edit({ path: 'e', version: (await read('e')).version, oldText: 'a\nb', newText: 'a\r\nb' })
  expect(noop.errorCode).toBe('NO_CHANGE')
  expect(await fs.readFile(file('e'), 'utf8')).toBe(unchanged)
})

it('restores the exact original bytes after a single CRLF/LF equivalent match', async () => {
  const crlf = '\uFEFFtitle\r\nfirst line\r\nsecond line\r\n'
  await fs.writeFile(file('a'), crlf)
  const forward = await recordEdit('a', 'first line\nsecond line', 'FIRST\nSECOND')
  expect(forward.restore.offset).toBe(crlf.indexOf('first line'))
  expect(await fs.readFile(file('a'), 'utf8')).toBe('\uFEFFtitle\r\nFIRST\r\nSECOND\r\n')
  const undo = await prepareUndo('a', [forward])
  expect(undo.action).toBe('restore')
  expect((await undo.apply(undo.digest, context().signal)).errorCode).toBeUndefined()
  expect(await fs.readFile(file('a'), 'utf8')).toBe(crlf)

  const lf = 'one\ntwo\nthree\n'
  await fs.writeFile(file('b'), lf)
  const reverse = await recordEdit('b', 'one\r\ntwo', 'ONE\r\nTWO')
  expect(await fs.readFile(file('b'), 'utf8')).toBe('ONE\nTWO\nthree\n')
  const undoReverse = await prepareUndo('b', [reverse])
  expect((await undoReverse.apply(undoReverse.digest, context().signal)).errorCode).toBeUndefined()
  expect(await fs.readFile(file('b'), 'utf8')).toBe(lf)
})

it('restores the exact first bytes after repeated replacements, deletions, BOM and mixed line endings', async () => {
  const src = '\uFEFFfirst🥤\r\nswap\ncommon\r\nend\r'
  await fs.writeFile(file('a'), src)
  const chain = [await recordEdit('a', 'swap', 'common'), await recordEdit('a', 'end\r', '')]
  const review = await prepareUndo('a', chain)
  expect(review.action).toBe('restore')
  expect(await fs.readFile(file('a'), 'utf8')).toBe('\uFEFFfirst🥤\r\ncommon\ncommon\r\n')
  await expect(review.apply('wrong', context().signal)).rejects.toMatchObject({code:'FILE_CHANGED'})
  const result = await review.apply(review.digest, context().signal)
  expect(result.errorCode).toBeUndefined()
  expect(await fs.readFile(file('a'), 'utf8')).toBe(src)
  await expect(review.apply(review.digest, context().signal)).rejects.toMatchObject({code:'FILE_CHANGED'})
  await expect(prepareUndo('a', chain)).rejects.toMatchObject({code:'FILE_CHANGED'})
})

it('restores a replacement that leaves the file empty without accepting empty matches in the model edit tool', async () => {
  await fs.writeFile(file('a'), 'all')
  const undo = await prepareUndo('a', [await recordEdit('a', 'all', '')])
  expect((await undo.apply(undo.digest, context().signal)).errorCode).toBeUndefined()
  expect(await fs.readFile(file('a'), 'utf8')).toBe('all')
})

it('does not restore over a later user edit even if the visible text matches', async () => {
  await fs.writeFile(file('a'), 'old')
  const chain = [await recordEdit('a', 'old', 'new')]
  const undo = await prepareUndo('a', chain)
  await fs.rename(file('a'), file('kept'))
  await fs.writeFile(file('a'), 'new')
  expect((await undo.apply(undo.digest, context().signal)).errorCode).toBe('FILE_CHANGED')
  expect(await fs.readFile(file('a'), 'utf8')).toBe('new')
  await expect(prepareUndo('a', chain)).rejects.toMatchObject({code:'FILE_CHANGED'})
})

it('retains uncertainty for a restore whose publication was not acknowledged', async () => {
  await fs.writeFile(file('a'), 'old')
  const undo = await prepareUndo('a', [await recordEdit('a', 'old', 'new')])
  hooks.published = () => { throw Error('lost publication acknowledgement') }
  expect(await undo.apply(undo.digest, context().signal)).toMatchObject({
    errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true,
  })
  expect(await fs.readFile(file('a'), 'utf8')).toBe('old')
  await expect(undo.apply(undo.digest, context().signal)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
})

it('refuses to undo a recorded change inside a newly excluded private directory', async () => {
  const name = 'state/private.txt'
  const content = 'private'
  const { version } = JSON.parse((await create({ path: name, content })).content)
  const workspace = { ...bound, excludedRoots: [file('state')] }
  await expect(prepareWorkspaceRestore(root, workspace, name, [{ kind: 'create', version, content }], context().signal))
    .rejects.toMatchObject({ code: 'WORKSPACE_PATH_DENIED' })
  expect(await fs.readFile(file(name), 'utf8')).toBe(content)
})

it('refuses broken version chains, altered offsets, foreign roots, aliases and shared inodes', async () => {
  await fs.writeFile(file('a'), 'abcd')
  const first = await recordEdit('a','bc','ef')
  const second = await recordEdit('a','d','g')
  await expect(prepareUndo('a',[first,{...second,priorVersion:first.priorVersion}])).rejects.toMatchObject({code:'FILE_CHANGED'})
  await expect(prepareUndo('a',[{...first,restore:{...first.restore,offset:2}},second])).rejects.toMatchObject({code:'FILE_CHANGED'})
  await expect(prepareUndo('a',[{...first,restore:{...first.restore,original:'0'.repeat(64)}},second])).rejects.toMatchObject({code:'FILE_CHANGED'})
  await expect(prepareUndo('../a',[first,second])).rejects.toMatchObject({code:'WORKSPACE_PATH_DENIED'})
  await expect(prepareWorkspaceRestore(root, {...bound,ino:bound.ino+1n}, 'a',[first,second],context().signal)).rejects.toMatchObject({code:'WORKSPACE_PATH_DENIED'})
  await fs.link(file('a'),file('other'))
  await expect(prepareUndo('a',[first,second])).rejects.toMatchObject({code:'WORKSPACE_PATH_DENIED'})
  expect(await fs.readFile(file('a'),'utf8')).toBe('aefg')
})

it('can remove only the verified file created by this turn and leaves the parent and siblings alone', async () => {
  const name='nested/價格.mjs', content='new file'
  const result = await create({path:name,content})
  const first={kind:'create',content,version:JSON.parse(result.content).version}
  const chain = [first,await recordEdit(name,'new','revised')]
  await fs.writeFile(file('nested/sibling'),'keep')
  await expect(prepareUndo(name,[{...first,content:'foreign'},chain[1]])).rejects.toMatchObject({code:'FILE_CHANGED'})
  const undo=await prepareUndo(name,chain)
  expect(undo.action).toBe('remove')
  expect((await undo.apply(undo.digest,context().signal)).errorCode).toBeUndefined()
  expect(await fs.readdir(file('nested'))).toEqual(['sibling'])
  expect(await fs.readFile(file('nested/sibling'),'utf8')).toBe('keep')
})

it('keeps a file created by the agent if it was edited after the preview or the operation was cancelled', async () => {
  const result=await create({path:'a',content:'original'})
  const undo=await prepareUndo('a',[{kind:'create',content:'original',version:JSON.parse(result.content).version}])
  await expect(undo.apply(undo.digest, AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'})
  await fs.writeFile(file('a'),'manual')
  expect((await undo.apply(undo.digest,context().signal)).errorCode).toBe('FILE_CHANGED')
  expect(await fs.readFile(file('a'),'utf8')).toBe('manual')
})
