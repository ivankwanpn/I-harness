import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createCheckpointVault } from '@ih-neo/cache-checkpoints'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal()
  return { ...fs, link: vi.fn(fs.link) }
})

it('keeps a substituted temp name and refuses a destination that appears at atomic create', async () => {
  const id = text => createHash('sha256').update(text).digest('hex')
  const base = await fs.realpath(process.env.CHECKPOINT_TEST_TMPDIR || os.tmpdir())
  const directory = await fs.mkdtemp(path.join(base, 'cache-identity-'))
  const scope = id('synthetic identity scope')
  const generation = id('synthetic identity generation')
  const series = id('synthetic identity series')
  const vault = createCheckpointVault({ directory, scope })
  const foreign = Buffer.from('synthetic file from another writer')
  let temporary, destination, moved
  try {
    await vault.provision(generation)
    const { link } = await vi.importActual('node:fs/promises')
    fs.link.mockImplementationOnce(async (source, target) => {
      temporary = source
      destination = target
      moved = path.join(directory, 'moved-ciphertext')
      await fs.writeFile(target, foreign, { mode: 0o600 })
      try {
        await link(source, target)
      } finally {
        await fs.rename(source, moved)
        await fs.writeFile(source, foreign, { mode: 0o600 })
      }
    })
    await expect(vault.replace(generation, series, Buffer.from('synthetic checkpoint'))).rejects
      .toMatchObject({ code: 'ERR_CHECKPOINT_VAULT' })
    expect(await fs.readFile(destination)).toEqual(foreign)
    expect(await fs.readFile(temporary)).toEqual(foreign)
    expect((await fs.readFile(moved)).subarray(0, 4).toString()).toBe('NCC1')
  } finally {
    vault.close()
    fs.link.mockReset()
    await fs.rm(directory, { recursive: true, force: true })
  }
})
