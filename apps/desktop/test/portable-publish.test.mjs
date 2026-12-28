import { mkdir, mkdtemp, mkdtempDisposable, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { publishPortable } from '../scripts/portable.mjs'

// Only intercept this test's final stage → target rename. Fixture moves,
// cleanup and successful publication all use the real filesystem.
const probes = vi.hoisted(() => new Map())
vi.mock('node:fs/promises', async original => {
  const fs = await original()
  return {
    ...fs,
    async rename(from, to) {
      const probe = probes.get(from)
      if (probe?.target === to) await probe.attempt()
      return fs.rename(from, to)
    },
  }
})

const windows = process.platform === 'win32'
const error = code => Object.assign(new Error(code), { code })
const contents = directory => readFile(join(directory, 'marker.txt'), 'utf8')
const absent = directory => expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' })

async function fixture() {
  const root = await mkdtempDisposable(join(await realpath(tmpdir()), 'neo-publish-'))
  onTestFinished(() => root.remove())
  const stage = await mkdtemp(join(root.path, '.ih-neo-portable-'))
  const ownership = await stat(stage, { bigint: true })
  const target = join(root.path, 'I-Harness')
  await writeFile(join(stage, 'marker.txt'), 'original')
  const attempt = vi.fn()
  probes.set(stage, { target, attempt })
  onTestFinished(() => { probes.delete(stage) })
  const original = async directory => {
    expect(await stat(directory, { bigint: true })).toMatchObject({ dev: ownership.dev, ino: ownership.ino })
    expect(await contents(directory)).toBe('original')
  }
  return { stage, target, attempt, original, publish: () => publishPortable(stage, target, ownership) }
}

it.each(['EPERM', 'EBUSY'])('retries a transient %s only on Windows and publishes by rename', async code => {
  const f = await fixture()
  const lock = error(code)
  f.attempt.mockRejectedValueOnce(lock)
  if (windows) {
    await f.publish()
    expect(f.attempt.mock.calls.length).toBeGreaterThan(1)
    await f.original(f.target)
    await absent(f.stage)
  } else {
    await expect(f.publish()).rejects.toBe(lock)
    expect(f.attempt).toHaveBeenCalledOnce()
    await f.original(f.stage)
    await absent(f.target)
  }
})

it('stops retrying a persistent lock and leaves the original stage unpublished', async () => {
  const f = await fixture()
  const lock = error('EPERM')
  f.attempt.mockRejectedValue(lock)
  await expect(f.publish()).rejects.toBe(lock)
  if (windows) expect(f.attempt.mock.calls.length).toBeGreaterThan(1)
  else expect(f.attempt).toHaveBeenCalledOnce()
  await f.original(f.stage)
  await absent(f.target)
}, 8000)

it.each(['EACCES', 'EXDEV'])('propagates %s immediately without a copy fallback', async code => {
  const f = await fixture()
  const failure = error(code)
  f.attempt.mockRejectedValueOnce(failure)
  await expect(f.publish()).rejects.toBe(failure)
  expect(f.attempt).toHaveBeenCalledOnce()
  await f.original(f.stage)
  await absent(f.target)
})

it.each(['destination', 'stage'])('refuses a competing %s before any further rename', async conflict => {
  const f = await fixture()
  const occupied = conflict === 'stage' ? f.stage : f.target
  const previous = f.stage + '.held'
  async function compete() {
    if (conflict === 'stage') await rename(f.stage, previous)
    await mkdir(occupied)
    await writeFile(join(occupied, 'marker.txt'), 'other')
  }
  if (windows) {
    // Introduce the conflict only after a successful first ownership recheck.
    f.attempt.mockRejectedValueOnce(error('EPERM')).mockImplementationOnce(async () => {
      await compete()
      throw error('EBUSY')
    })
  } else await compete()
  await expect(f.publish()).rejects.toThrow(conflict === 'stage' ? /ownership/ : /destination/)
  expect(f.attempt).toHaveBeenCalledTimes(windows ? 2 : 0)
  expect(await contents(occupied)).toBe('other')
  await f.original(conflict === 'stage' ? previous : f.stage)
  if (conflict === 'stage') await absent(f.target)
})
