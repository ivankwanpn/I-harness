import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
const gate = vi.hoisted(() => ({ open: undefined }))
vi.mock('node:fs/promises', async (get) => {
  const real = await get()
  return { ...real, open: async (...args) => (gate.open ? gate.open(real.open, args) : real.open(...args)) }
})
import { workspaceFileReader } from '../src/index.ts'
async function setup() {
  const dir = await fs.mkdtemp(path.join(process.env.IH_NEO_TEST_ROOT ?? os.tmpdir(), 'pinned-file-')),
    file = path.join(dir, 'source.ts')
  await fs.writeFile(file, 'original\n')
  return { dir, file, read: await workspaceFileReader(dir) }
}
const signal = new AbortController().signal,
  err = (code) => Object.assign(Error(code), { code })
afterEach(() => {
  gate.open = undefined
})
describe('the ordinary workspace file reader', () => {
  it('retries a transient open before delivering bytes and reports the actual open count', async () => {
    const { file, read } = await setup()
    let n = 0
    gate.open = (open, args) => {
      if (args[0] === file && ++n === 1) throw err('EBUSY')
      return open(...args)
    }
    const result = await read({ path: 'source.ts' }, signal)
    expect(result.content).toBe('original\n')
    expect(result.openAttempts).toBe(2)
    expect(n).toBe(2)
  })
  it('refuses a substitute at the same path during backoff before a second open', async () => {
    const { dir, file, read } = await setup()
    let n = 0
    gate.open = async (open, args) => {
      if (args[0] === file && ++n === 1) {
        await fs.rename(file, path.join(dir, 'original'))
        await fs.copyFile(path.join(dir, 'original'), file)
        throw err('EAGAIN')
      }
      return open(...args)
    }
    await expect(read({ path: 'source.ts' }, signal)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    expect(n).toBe(1)
  })
  it('does not retry denied access, replay a read after a handle exists, or retry on cancellation', async () => {
    const { read } = await setup()
    let calls = 0
    gate.open = () => {
      calls++
      throw err('EACCES')
    }
    await expect(read({ path: 'source.ts' }, signal)).rejects.toMatchObject({ code: 'EACCES' })
    expect(calls).toBe(1)
    calls = 0
    gate.open = async (open, args) => {
      calls++
      const h = await open(...args)
      const read = h.read.bind(h)
      h.read = async (...a) => {
        await read(...a)
        throw err('EBUSY')
      }
      return h
    }
    await expect(read({ path: 'source.ts' }, signal)).rejects.toMatchObject({ code: 'EBUSY' })
    expect(calls).toBe(1)
    const stop = new AbortController()
    calls = 0
    gate.open = () => {
      calls++
      stop.abort(Error('stopped'))
      throw err('EBUSY')
    }
    await expect(read({ path: 'source.ts' }, stop.signal)).rejects.toThrow('stopped')
    expect(calls).toBe(1)
  })
})
