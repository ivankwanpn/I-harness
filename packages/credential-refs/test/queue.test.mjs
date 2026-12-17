import { execFileSync } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'

vi.mock('@ih-neo/private-files', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic) }
})

import { writeFileAtomic } from '@ih-neo/private-files'
import { createCredentialStore } from '@ih-neo/credential-refs'

beforeEach(() => {
  vi.mocked(writeFileAtomic).mockClear()
})

async function scratch() {
  const dir = await fsp.mkdtempDisposable(join(tmpdir(), 'neo-credential-queue-'))
  onTestFinished(() => dir.remove())
  return dir.path
}

it('continues queued writes after an earlier write fails, without losing later keys', async () => {
  const root = await scratch()
  const documentPath = join(root, 'credentials.json')
  const store = createCredentialStore(documentPath, { env: {}, warn: () => {} })
  vi.mocked(writeFileAtomic).mockRejectedValueOnce(new Error('simulated disk failure'))
  const first = store.set('FIRST_KEY', 'first-secret')
  const second = store.set('SECOND_KEY', 'second-secret')
  await expect(first).rejects.toThrow('simulated disk failure')
  await expect(second).resolves.toBeUndefined()
  expect(store.resolve('FIRST_KEY')).toBeUndefined()
  expect(store.resolve('SECOND_KEY')).toBe('second-secret')
  expect(JSON.parse(await fsp.readFile(documentPath, 'utf8'))).toEqual({ refs: { SECOND_KEY: 'second-secret' } })
  expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(2)

  await store.set('FIRST_KEY', 'first-secret-retry')
  expect(store.resolve('FIRST_KEY')).toBe('first-secret-retry')
  expect(store.resolve('SECOND_KEY')).toBe('second-secret')
  expect(JSON.parse(await fsp.readFile(documentPath, 'utf8'))).toEqual({
    refs: { SECOND_KEY: 'second-secret', FIRST_KEY: 'first-secret-retry' },
  })
})

it('continues queued operations after a failed unset, leaving the old value until a later unset succeeds', async () => {
  const root = await scratch()
  const documentPath = join(root, 'credentials.json')
  const store = createCredentialStore(documentPath, { env: {}, warn: () => {} })
  await store.set('KEEP_KEY', 'keep-secret')
  await store.set('REMOVE_KEY', 'remove-secret')
  vi.mocked(writeFileAtomic).mockRejectedValueOnce(new Error('simulated unset failure'))
  const failedUnset = store.unset('REMOVE_KEY')
  const nextSet = store.set('NEXT_KEY', 'next-secret')
  await expect(failedUnset).rejects.toThrow('simulated unset failure')
  await expect(nextSet).resolves.toBeUndefined()
  expect(store.resolve('REMOVE_KEY')).toBe('remove-secret')
  expect(store.resolve('KEEP_KEY')).toBe('keep-secret')
  expect(store.resolve('NEXT_KEY')).toBe('next-secret')
  await store.unset('REMOVE_KEY')
  expect(store.resolve('REMOVE_KEY')).toBeUndefined()
  expect(store.resolve('KEEP_KEY')).toBe('keep-secret')
  expect(store.resolve('NEXT_KEY')).toBe('next-secret')
})

it('keeps every concurrent write across Windows case aliases of the same document', async () => {
  if (process.platform !== 'win32') return
  const root = await scratch()
  const lower = join(root, 'credentials.json')
  const upper = join(root, 'CREDENTIALS.JSON')
  const first = createCredentialStore(lower, { env: {}, warn: () => {} })
  const second = createCredentialStore(upper, { env: {}, warn: () => {} })
  const keys = Array.from({ length: 12 }, (_, index) => 'KEY_' + index)
  await Promise.all(keys.map((key, index) => (index % 2 ? second : first).set(key, 'secret-' + index)))
  const saved = JSON.parse(await fsp.readFile(lower, 'utf8'))
  expect(Object.keys(saved.refs).sort()).toEqual(keys.slice().sort())
  for (const key of keys) expect(saved.refs[key]).toBe('secret-' + key.slice(4))
  expect(first.describe([keys[0], keys[11]])).toEqual({
    [keys[0]]: { configured: true, source: 'file', writable: true },
    [keys[11]]: { configured: true, source: 'file', writable: true },
  })
})

function windowsShortPath(file) {
  const output = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(New-Object -ComObject Scripting.FileSystemObject).GetFile($env:IH_SHORT_PATH_TARGET).ShortPath',
    ],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, IH_SHORT_PATH_TARGET: file } },
  )
  return output.trim().split(/\r?\n/).at(-1).trim()
}

it('keeps every concurrent write across an existing file reached by its Windows 8.3 short name', async () => {
  if (process.platform !== 'win32') return
  const root = await scratch()
  const longParent = join(root, 'long-directory-name-for-alias-test')
  const longFile = join(longParent, 'credentials-long-file.json')
  await fsp.mkdir(longParent)
  const first = createCredentialStore(longFile, { env: {}, warn: () => {} })
  await first.set('EXISTING_KEY', 'existing-secret')
  const shortFile = windowsShortPath(longFile).toUpperCase()
  // Some volumes disable 8.3 generation; only a distinct alias exercises the bug.
  if (normalize(shortFile).toLowerCase() === normalize(longFile).toLowerCase()) return
  const second = createCredentialStore(shortFile, { env: {}, warn: () => {} })
  const keys = Array.from({ length: 12 }, (_, index) => 'SHORT_' + index)
  await Promise.all(keys.map((key, index) => (index % 2 ? second : first).set(key, 'secret-' + index)))
  const saved = JSON.parse(await fsp.readFile(longFile, 'utf8'))
  expect(saved.refs.EXISTING_KEY).toBe('existing-secret')
  for (const key of keys) expect(saved.refs[key]).toBe('secret-' + key.slice(6))
  expect(second.resolve(keys[11])).toBe('secret-11')
})

it('keeps every concurrent write across a symlinked parent directory on POSIX', async () => {
  if (process.platform === 'win32') return
  const root = await scratch()
  const real = join(root, 'real')
  const alias = join(root, 'alias')
  await fsp.mkdir(real)
  await fsp.symlink(real, alias, 'dir')
  const first = createCredentialStore(join(real, 'credentials.json'), { env: {}, warn: () => {} })
  const second = createCredentialStore(join(alias, 'credentials.json'), { env: {}, warn: () => {} })
  const keys = Array.from({ length: 12 }, (_, index) => 'ALIAS_' + index)
  await Promise.all(keys.map((key, index) => (index % 2 ? second : first).set(key, 'secret-' + index)))
  const saved = JSON.parse(await fsp.readFile(join(real, 'credentials.json'), 'utf8'))
  expect(Object.keys(saved.refs).sort()).toEqual(keys.slice().sort())
  expect(second.resolve(keys[0])).toBe('secret-0')
  expect(first.resolve(keys[11])).toBe('secret-11')
})

