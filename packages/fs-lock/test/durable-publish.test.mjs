import { access, mkdtempDisposable, open as openFile, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, toNamespacedPath } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { durablePublish, DurablePublishUnsupportedError } from '@ih-neo/fs-lock'

const nativeIt = process.platform === 'win32' || process.platform === 'linux' ? it : it.skip
const winIt = process.platform === 'win32' ? it : it.skip

async function scratchFiles() {
  const scratch = await mkdtempDisposable(join(tmpdir(), 'neo-durable-publish-'))
  onTestFinished(() => scratch.remove())
  return {
    root: scratch.path,
    source: join(scratch.path, '會話-🦊.tmp'),
    target: join(scratch.path, '會話-🦊.final'),
  }
}

it('rejects malformed paths/options and unsupported platforms without publishing', async () => {
  const { root, source, target } = await scratchFiles()
  await writeFile(source, 'old')
  for (const [existing, next, options] of [
    ['', target, { replace: false }],
    ['   ', target, { replace: false }],
    [source, join(root, 'bad\0name'), { replace: false }],
    [source, target, undefined],
    [source, target, {}],
    [source, target, { replace: 'false' }],
  ]) {
    await expect(durablePublish(existing, next, options)).rejects.toBeInstanceOf(TypeError)
  }
  await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' })

  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  let error
  try {
    Object.defineProperty(process, 'platform', { value: 'plan9', configurable: true })
    error = await durablePublish(source, target, { replace: false }).catch((failure) => failure)
  } finally {
    if (original) Object.defineProperty(process, 'platform', original)
  }
  expect(error).toBeInstanceOf(DurablePublishUnsupportedError)
  expect(error.name).toBe('DurablePublishUnsupportedError')
  expect(error.message).toContain('unsupported on plan9')
  expect(await readFile(source, 'utf8')).toBe('old')
  await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' })
})

nativeIt('publishes no-replace links, preserves EEXIST, and atomically renames replacements', async () => {
  const { source, target } = await scratchFiles()
  await writeFile(source, 'generation one')
  await durablePublish(source, target, { replace: false })
  expect(await readFile(target, 'utf8')).toBe('generation one')

  await writeFile(source, 'generation two')
  const conflict = await durablePublish(source, target, { replace: false }).catch((failure) => failure)
  expect(conflict).toBeInstanceOf(Error)
  expect(conflict).toMatchObject({ code: 'EEXIST' })
  expect(await readFile(target, 'utf8')).toBe('generation one')
  expect(await readFile(source, 'utf8')).toBe('generation two')

  await durablePublish(source, target, { replace: true })
  expect(await readFile(target, 'utf8')).toBe('generation two')
  await expect(access(source)).rejects.toMatchObject({ code: 'ENOENT' })

  // A fresh handle observes the renamed bytes, not an old open file identity.
  const reopened = await openFile(target, 'r')
  try {
    expect((await reopened.stat()).size).toBe(Buffer.byteLength('generation two'))
    expect((await reopened.readFile()).toString('utf8')).toBe('generation two')
  } finally {
    await reopened.close()
  }

  // Replace also publishes when no prior destination exists.
  await writeFile(source, 'replacement without predecessor')
  await durablePublish(source, join(target, '..', 'fresh'), { replace: true })
  expect(await readFile(join(target, '..', 'fresh'), 'utf8')).toBe('replacement without predecessor')
  await expect(durablePublish(source, join(target, '..', 'never'), { replace: false })).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(access(join(target, '..', 'never'))).rejects.toMatchObject({ code: 'ENOENT' })
})

winIt('maps an exclusively locked Windows destination to EPERM and leaves both files unchanged', async () => {
  const { root, source, target } = await scratchFiles()
  await writeFile(source, 'new generation')
  await writeFile(target, 'old generation')
  const require = createRequire(import.meta.url)
  const koffi = require('koffi')
  const kernel32 = koffi.load('kernel32.dll')
  const PVOID = koffi.pointer('void')
  const createFileW = kernel32.func('__stdcall', 'CreateFileW', PVOID, [
    'str16', 'uint32', 'uint32', PVOID, 'uint32', 'uint32', PVOID,
  ])
  const closeHandle = kernel32.func('__stdcall', 'CloseHandle', 'int', [PVOID])
  // GENERIC_READ|GENERIC_WRITE, no sharing, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL.
  const handle = createFileW(toNamespacedPath(target), 0xc0000000, 0, null, 3, 0x80, null)
  expect(handle).toBeTruthy()
  try {
    const error = await durablePublish(source, target, { replace: true }).catch((failure) => failure)
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({
      code: 'EPERM',
      errno: 5,
      win32Code: 5,
      syscall: 'MoveFileExW',
      path: source,
      dest: target,
    })
    expect(error.message).toContain('Win32 5')
    expect(await readFile(source, 'utf8')).toBe('new generation')
  } finally {
    closeHandle(handle)
  }
  expect(await readFile(target, 'utf8')).toBe('old generation')
  // Retrying after the sharing holder closes is the caller's decision and succeeds.
  await durablePublish(source, target, { replace: true })
  expect(await readFile(target, 'utf8')).toBe('new generation')
  await expect(access(join(root, '會話-🦊.final'))).resolves.toBeUndefined()
})

winIt('maps an exclusively locked Windows source to EBUSY and leaves both files unchanged', async () => {
  const { source, target } = await scratchFiles()
  await writeFile(source, 'new generation')
  await writeFile(target, 'old generation')
  const koffi = createRequire(import.meta.url)('koffi')
  const kernel32 = koffi.load('kernel32.dll')
  const PVOID = koffi.pointer('void')
  const createFileW = kernel32.func('__stdcall', 'CreateFileW', PVOID, [
    'str16', 'uint32', 'uint32', PVOID, 'uint32', 'uint32', PVOID,
  ])
  const closeHandle = kernel32.func('__stdcall', 'CloseHandle', 'int', [PVOID])
  const handle = createFileW(toNamespacedPath(source), 0xc0000000, 0, null, 3, 0x80, null)
  expect(handle).toBeTruthy()
  try {
    const error = await durablePublish(source, target, { replace: true }).catch((failure) => failure)
    expect(error).toMatchObject({
      code: 'EBUSY',
      errno: 32,
      win32Code: 32,
      syscall: 'MoveFileExW',
      path: source,
      dest: target,
    })
  } finally {
    closeHandle(handle)
  }
  expect(await readFile(source, 'utf8')).toBe('new generation')
  expect(await readFile(target, 'utf8')).toBe('old generation')
  await durablePublish(source, target, { replace: true })
  expect(await readFile(target, 'utf8')).toBe('new generation')
})
