import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { writeFileAtomic } from '@ih-neo/private-files'

const faults = {
  openError: null,
  chmodError: null,
  writeFileError: null,
  syncError: null,
  closeAfterActual: null,
  rename: null,
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal()
  const wrap = (handle) =>
    new Proxy(handle, {
      get(target, prop) {
        if (prop === 'chmod') {
          return async (...args) => {
            if (faults.chmodError) throw faults.chmodError
            return target.chmod(...args)
          }
        }
        if (prop === 'writeFile') {
          return async (...args) => {
            if (faults.writeFileError) throw faults.writeFileError
            return target.writeFile(...args)
          }
        }
        if (prop === 'sync') {
          return async (...args) => {
            if (faults.syncError) throw faults.syncError
            return target.sync(...args)
          }
        }
        if (prop === 'close') {
          return async (...args) => {
            if (faults.closeAfterActual) {
              await target.close(...args)
              throw faults.closeAfterActual
            }
            return target.close(...args)
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  return {
    ...actual,
    open: vi.fn(async (...args) => {
      if (faults.openError) throw faults.openError
      return wrap(await actual.open(...args))
    }),
    rename: vi.fn(async (...args) => {
      if (faults.rename && faults.rename.remaining > 0) {
        faults.rename.remaining -= 1
        throw Object.assign(new Error('simulated rename ' + faults.rename.code), { code: faults.rename.code })
      }
      return actual.rename(...args)
    }),
  }
})

const posix = process.platform !== 'win32'

beforeEach(() => {
  faults.openError = null
  faults.chmodError = null
  faults.writeFileError = null
  faults.syncError = null
  faults.closeAfterActual = null
  faults.rename = null
  vi.mocked(fs.open).mockClear()
  vi.mocked(fs.rename).mockClear()
})

async function scenario() {
  const dir = await fs.mkdtempDisposable(join(tmpdir(), 'neo-private-failure-'))
  onTestFinished(() => dir.remove())
  const target = join(dir.path, 'secret.dat')
  await fs.writeFile(target, 'original')
  return { root: dir.path, target }
}

async function temps(dir) {
  return (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'))
}

for (const stage of ['chmod', 'writeFile', 'sync', 'close']) {
  it(`cleans the temporary and keeps the old destination when ${stage} fails`, async () => {
    if (stage === 'chmod' && !posix) return
    const { root, target } = await scenario()
    const failure = Object.assign(new Error('simulated ' + stage + ' failure'), { code: 'EIO' })
    faults[stage === 'close' ? 'closeAfterActual' : stage + 'Error'] = failure
    await expect(writeFileAtomic(target, 'secret payload', 0o600)).rejects.toBe(failure)
    faults[stage === 'close' ? 'closeAfterActual' : stage + 'Error'] = null
    expect(await fs.readFile(target, 'utf8')).toBe('original')
    expect(await temps(root)).toEqual([])
    await writeFileAtomic(target, 'secret payload', 0o600)
    expect(await fs.readFile(target, 'utf8')).toBe('secret payload')
  })
}

it('cleans the empty temporary and keeps the old destination when prepareTemp rejects', async () => {
  const { root, target } = await scenario()
  let seen
  const failure = new Error('simulated protection failure')
  await expect(
    writeFileAtomic(target, 'secret payload', {
      mode: 0o600,
      async prepareTemp(tempPath) {
        seen = { content: await fs.readFile(tempPath, 'utf8'), size: (await fs.stat(tempPath)).size }
        throw failure
      },
    }),
  ).rejects.toBe(failure)
  expect(seen).toEqual({ content: '', size: 0 })
  expect(await fs.readFile(target, 'utf8')).toBe('original')
  expect(await temps(root)).toEqual([])
})

it('propagates exclusive temporary creation failure without leaving a temporary', async () => {
  const { root, target } = await scenario()
  const failure = Object.assign(new Error('simulated open failure'), { code: 'EACCES' })
  faults.openError = failure
  await expect(writeFileAtomic(target, 'new content', 0o600)).rejects.toBe(failure)
  faults.openError = null
  expect(await fs.readFile(target, 'utf8')).toBe('original')
  expect(await temps(root)).toEqual([])
  await writeFileAtomic(target, 'new content', 0o600)
  expect(await fs.readFile(target, 'utf8')).toBe('new content')
})

it('cleans the temporary and keeps the old destination when rename fails', async () => {
  const { root, target } = await scenario()
  faults.rename = { remaining: 1, code: 'EIO' }
  await expect(writeFileAtomic(target, 'new content', 0o600)).rejects.toMatchObject({ code: 'EIO' })
  expect(faults.rename.remaining).toBe(0)
  expect(await fs.readFile(target, 'utf8')).toBe('original')
  expect(await temps(root)).toEqual([])
  await writeFileAtomic(target, 'new content', 0o600)
  expect(await fs.readFile(target, 'utf8')).toBe('new content')
})

it('fails without temporary residue when the parent directory cannot be prepared', async () => {
  const dir = await fs.mkdtempDisposable(join(tmpdir(), 'neo-private-failure-'))
  onTestFinished(() => dir.remove())
  const blocker = join(dir.path, 'blocker')
  await fs.writeFile(blocker, 'file blocks mkdir')
  await expect(writeFileAtomic(join(blocker, 'child.txt'), 'content')).rejects.toThrow()
  expect(await temps(dir.path)).toEqual([])
})

const winIt = posix ? it.skip : it
const posixIt = posix ? it : it.skip

winIt('retries transient Windows rename EPERM/EBUSY failures and then publishes', async () => {
  const { root, target } = await scenario()
  faults.rename = { remaining: 2, code: 'EPERM' }
  await writeFileAtomic(target, 'retried content', 0o600)
  expect(faults.rename.remaining).toBe(0)
  expect(await fs.readFile(target, 'utf8')).toBe('retried content')
  expect(vi.mocked(fs.rename).mock.calls.length).toBeGreaterThanOrEqual(3)
  expect(await temps(root)).toEqual([])
})

winIt('bounds Windows rename EPERM retries, reports the original failure and removes the temporary', async () => {
  const { root, target } = await scenario()
  faults.rename = { remaining: Number.POSITIVE_INFINITY, code: 'EBUSY' }
  const started = performance.now()
  await expect(writeFileAtomic(target, 'never published', 0o600)).rejects.toMatchObject({ code: 'EBUSY' })
  const elapsed = performance.now() - started
  expect(elapsed).toBeGreaterThanOrEqual(350)
  expect(elapsed).toBeLessThan(4000)
  expect(vi.mocked(fs.rename).mock.calls.length).toBeGreaterThan(1)
  faults.rename = null
  expect(await fs.readFile(target, 'utf8')).toBe('original')
  expect(await temps(root)).toEqual([])
})

posixIt('does not retry rename EPERM on POSIX and cleans up the temporary', async () => {
  const { root, target } = await scenario()
  faults.rename = { remaining: 5, code: 'EPERM' }
  await expect(writeFileAtomic(target, 'never published')).rejects.toMatchObject({ code: 'EPERM' })
  expect(faults.rename.remaining).toBe(4)
  expect(vi.mocked(fs.rename).mock.calls.length).toBe(1)
  expect(await fs.readFile(target, 'utf8')).toBe('original')
  expect(await temps(root)).toEqual([])
})
