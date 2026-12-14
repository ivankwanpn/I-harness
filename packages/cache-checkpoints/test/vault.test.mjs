import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCheckpointVault } from '@ih-neo/cache-checkpoints'

const id = label => createHash('sha256').update(label).digest('hex')
const scope = id('synthetic scope')
const generation = id('synthetic generation')
const series = id('synthetic series')
const otherSeries = id('another synthetic series')
const otherGeneration = id('another synthetic generation')
const otherScope = id('another synthetic scope')
const baseline = Buffer.from('synthetic checkpoint contents, including a nul \0 and a newline \n')
const opaque = { message: 'Checkpoint vault unavailable', code: 'ERR_CHECKPOINT_VAULT' }
const windows = process.platform === 'win32'
let home
let directory
let vaults

beforeEach(async () => {
  const base = await fs.realpath(process.env.CHECKPOINT_TEST_TMPDIR || os.tmpdir())
  home = await fs.mkdtemp(path.join(base, 'cache-vault-'))
  directory = path.join(home, 'checkpoints')
  vaults = []
})

afterEach(async () => {
  for (const vault of vaults) vault.close()
  await fs.rm(home, { recursive: true, force: true })
})

function open(options = {}) {
  const vault = createCheckpointVault({ directory, scope, ...options })
  vaults.push(vault)
  return vault
}

const generationDir = (g = generation, s = scope) => path.join(directory, s, g)
const keyPath = (g, s) => path.join(generationDir(g, s), 'generation.key')
const seriesPath = (id = series, g, s) => path.join(generationDir(g, s), 's-' + id + '.bin')

function syntheticProtector() {
  const key = randomBytes(32)
  return {
    protect(secret, { scope, generation }) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(Buffer.from(scope + generation, 'hex'))
      const data = Buffer.concat([cipher.update(secret), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), data])
    },
    unprotect(blob, { scope, generation }) {
      const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12))
      decipher.setAAD(Buffer.from(scope + generation, 'hex'))
      decipher.setAuthTag(blob.subarray(12, 28))
      return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()])
    },
  }
}

async function unavailableKeyOperations(vault, g = generation) {
  await expect(vault.seriesKey(g, series)).rejects.toMatchObject(opaque)
  await expect(vault.read(g, series)).rejects.toMatchObject(opaque)
  await expect(vault.replace(g, series, baseline)).rejects.toMatchObject(opaque)
}

async function absentOperations(vault, g = generation) {
  await unavailableKeyOperations(vault, g)
  await expect(vault.discard(g)).rejects.toMatchObject(opaque)
}

it('does no I/O on open or absent access and reports opaque input and close errors', async () => {
  const vault = open()
  await absentOperations(vault)
  await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(() => open({ scope: 'synthetic/invalid/input' })).toThrow(opaque.message)
  expect(() => open({ protector: { protect: () => baseline } })).toThrow(opaque.message)
  expect(() => open({ protector: null })).toThrow(opaque.message)
  await expect(vault.provision('F'.repeat(64))).rejects.toMatchObject(opaque)
  await expect(vault.read(generation, series + '\n')).rejects.toMatchObject(opaque)
  await expect(vault.replace(generation, series, 'synthetic sensitive input')).rejects.toMatchObject(opaque)
  vault.close()
  vault.close()
  await expect(vault.provision(generation)).rejects.toMatchObject(opaque)
})

it('uses native protection and reopens one compact record at a normal long path', async () => {
  directory = path.join(home, 'synthetic-' + 'x'.repeat(103), 'long-' + 'y'.repeat(105), 'checkpoints')
  expect(seriesPath().length).toBeGreaterThan(260)
  const vault = open()
  await vault.provision(generation)
  const keyFile = await fs.readFile(keyPath())
  const original = await vault.seriesKey(generation, series)
  expect(original).toHaveLength(32)
  await vault.provision(generation)
  expect(await fs.readFile(keyPath())).toEqual(keyFile)
  if (windows) {
    // The DPAPI provider GUID at offset four in the native blob.
    expect(keyFile.subarray(41, 57).toString('hex')).toBe('d08c9ddf0115d1118c7a00c04fc297eb')
  } else {
    for (const folder of [directory, path.dirname(generationDir()), generationDir()]) {
      const stat = await fs.stat(folder)
      expect(stat.mode & 0o7777).toBe(0o700)
      expect(stat.uid).toBe(process.getuid())
    }
    expect((await fs.stat(keyPath())).mode & 0o7777).toBe(0o600)
  }
  expect(await vault.read(generation, series)).toBeUndefined()
  await vault.replace(generation, series, baseline)
  const first = await fs.readFile(seriesPath())
  expect(first).toHaveLength(baseline.length + 32)
  expect(first.includes(baseline)).toBe(false)
  expect(first.includes(createHash('sha256').update(baseline).digest())).toBe(false)
  await vault.replace(generation, series, baseline)
  const second = await fs.readFile(seriesPath())
  expect(second.subarray(4, 16)).not.toEqual(first.subarray(4, 16))
  expect((await fs.readdir(generationDir())).sort()).toEqual(['generation.key', path.basename(seriesPath())])
  vault.close()
  const reopened = open()
  expect(await reopened.seriesKey(generation, series)).toEqual(original)
  expect(await reopened.read(generation, series)).toEqual(baseline)
  await reopened.replace(generation, series, new Uint8Array())
  expect(await reopened.read(generation, series)).toEqual(Buffer.alloc(0))
  await reopened.provision(otherGeneration)
  const otherKey = await reopened.seriesKey(otherGeneration, series)
  expect(otherKey).not.toEqual(original)
  await fs.copyFile(keyPath(), keyPath(otherGeneration))
  await expect(reopened.seriesKey(otherGeneration, series)).rejects.toMatchObject(opaque)
  await reopened.discard(generation)
  expect(await fs.readdir(generationDir())).toEqual([])
}, 25_000)

it('copies caller byte views and keeps series keys stable and independent', async () => {
  const vault = open({ protector: syntheticProtector() })
  await vault.provision(generation)
  const key = await vault.seriesKey(generation, series)
  const secondKey = await vault.seriesKey(generation, otherSeries)
  expect(secondKey).not.toEqual(key)
  key.fill(0)
  expect(await vault.seriesKey(generation, series)).not.toEqual(key)
  const source = Uint8Array.from([8, 9, 10, 11])
  const replacing = vault.replace(generation, series, source.subarray(1, 3))
  source.fill(0)
  await replacing
  expect(await vault.read(generation, series)).toEqual(Buffer.from([9, 10]))
  expect(await vault.read(generation, otherSeries)).toBeUndefined()
})

it('unwraps once across the issue path and retains only one generation per instance', async () => {
  const protector = syntheticProtector()
  const seed = open({ protector })
  await seed.provision(generation)
  await seed.provision(otherGeneration)
  const scopedSeed = open({ scope: otherScope, protector })
  await scopedSeed.provision(generation)

  const unprotect = vi.fn(protector.unprotect)
  const counted = { ...protector, unprotect }
  const vault = open({ protector: counted })
  const original = await vault.seriesKey(generation, series)
  expect(unprotect).toHaveBeenCalledTimes(1)
  expect(await vault.read(generation, series)).toBeUndefined()
  await vault.replace(generation, series, baseline)
  expect(await vault.read(generation, series)).toEqual(baseline)
  expect(await vault.seriesKey(generation, otherSeries)).not.toEqual(original)
  expect(unprotect).toHaveBeenCalledTimes(1)

  expect(await open({ protector: counted }).seriesKey(generation, series)).toEqual(original)
  expect(await open({ scope: otherScope, protector: counted }).seriesKey(generation, series)).not.toEqual(original)
  expect(unprotect).toHaveBeenCalledTimes(3)
  expect(await vault.seriesKey(otherGeneration, series)).not.toEqual(original)
  expect(await vault.seriesKey(generation, series)).toEqual(original)
  expect(unprotect).toHaveBeenCalledTimes(5)

  const damaged = await fs.readFile(seriesPath())
  damaged[16] ^= 1
  await fs.writeFile(seriesPath(), damaged)
  await expect(vault.read(generation, series)).rejects.toMatchObject(opaque)
  expect(unprotect).toHaveBeenCalledTimes(5)
  expect(await vault.seriesKey(generation, series)).toEqual(original)
  expect(unprotect).toHaveBeenCalledTimes(6)
})

it('unwraps again after identity changes and evicts on corruption, deletion, and discard', async () => {
  const protector = syntheticProtector()
  const seed = open({ protector })
  await seed.provision(generation)
  const differentDirectory = path.join(home, 'different-vault')
  await open({ directory: differentDirectory, protector }).provision(generation)
  const unprotect = vi.fn(protector.unprotect)
  const vault = open({ protector: { ...protector, unprotect } })
  const original = await vault.seriesKey(generation, series)
  const temporary = path.join(generationDir(), 'synthetic-substitute')

  const identity = await fs.stat(keyPath(), { bigint: true })
  await fs.copyFile(keyPath(), temporary)
  await fs.rename(temporary, keyPath())
  expect((await fs.stat(keyPath(), { bigint: true })).ino).not.toBe(identity.ino)
  expect(await vault.seriesKey(generation, series)).toEqual(original)
  expect(unprotect).toHaveBeenCalledTimes(2)

  await fs.copyFile(path.join(differentDirectory, scope, generation, 'generation.key'), temporary)
  await fs.rename(temporary, keyPath())
  const replacement = await vault.seriesKey(generation, series)
  expect(replacement).not.toEqual(original)
  expect(unprotect).toHaveBeenCalledTimes(3)

  const valid = await fs.readFile(keyPath())
  const corrupt = Buffer.from(valid)
  corrupt[5] ^= 1
  await fs.writeFile(keyPath(), corrupt)
  await expect(vault.seriesKey(generation, series)).rejects.toMatchObject(opaque)
  expect(unprotect).toHaveBeenCalledTimes(4)
  await fs.writeFile(keyPath(), valid)
  expect(await vault.seriesKey(generation, series)).toEqual(replacement)
  expect(unprotect).toHaveBeenCalledTimes(5)

  await fs.unlink(keyPath())
  await expect(vault.read(generation, series)).rejects.toMatchObject(opaque)
  expect(unprotect).toHaveBeenCalledTimes(5)
  // Simulate external restoration for the invalidation check.
  await fs.writeFile(keyPath(), valid, { mode: 0o600 })
  expect(await vault.seriesKey(generation, series)).toEqual(replacement)
  expect(unprotect).toHaveBeenCalledTimes(6)
  await vault.discard(generation)
  await expect(vault.seriesKey(generation, series)).rejects.toMatchObject(opaque)
  expect(unprotect).toHaveBeenCalledTimes(6)
})

it('isolates key files and ciphertext across scopes, generations and series', async () => {
  const protector = syntheticProtector()
  const vault = open({ protector })
  const second = open({ scope: otherScope, protector })
  await vault.provision(generation)
  await vault.provision(otherGeneration)
  await second.provision(generation)
  await vault.replace(generation, series, baseline)
  const hmacKey = await vault.seriesKey(generation, series)
  expect(await vault.seriesKey(otherGeneration, series)).not.toEqual(hmacKey)
  expect(await second.seriesKey(generation, series)).not.toEqual(hmacKey)
  for (const [filename, read] of [
    [seriesPath(otherSeries), () => vault.read(generation, otherSeries)],
    [seriesPath(series, otherGeneration), () => vault.read(otherGeneration, series)],
    [seriesPath(series, generation, otherScope), () => second.read(generation, series)],
  ]) {
    await fs.copyFile(seriesPath(), filename)
    await expect(read()).rejects.toMatchObject(opaque)
  }
  await fs.copyFile(keyPath(), keyPath(generation, otherScope))
  await expect(second.provision(generation)).rejects.toMatchObject(opaque)
  await expect(second.read(generation, series)).rejects.toMatchObject(opaque)
})

it('rejects authenticated data corruption and refuses to replace a damaged key', async () => {
  const vault = open({ protector: syntheticProtector() })
  await vault.provision(generation)
  await vault.replace(generation, series, baseline)
  const record = await fs.readFile(seriesPath())
  record[16] ^= 1
  await fs.writeFile(seriesPath(), record)
  await expect(vault.read(generation, series)).rejects.toMatchObject(opaque)
  await vault.replace(generation, series, baseline)
  await fs.truncate(seriesPath(), 15)
  await expect(vault.read(generation, series)).rejects.toMatchObject(opaque)
  const key = await fs.readFile(keyPath())
  key[5] ^= 1
  await fs.writeFile(keyPath(), key)
  await absentOperations(vault)
  await expect(vault.provision(generation)).rejects.toMatchObject(opaque)
  expect(await fs.readFile(keyPath())).toEqual(key)
})

it('retains retirement across opens, preserves foreign files and rotates to a fresh generation', async () => {
  const protector = syntheticProtector()
  const vault = open({ protector })
  const second = open({ protector })
  await vault.provision(generation)
  await vault.provision(otherGeneration)
  await vault.replace(generation, series, baseline)
  await vault.replace(otherGeneration, series, baseline)
  await fs.copyFile(seriesPath(series, otherGeneration), seriesPath(otherSeries))
  await fs.writeFile(path.join(generationDir(), 'unmanaged'), baseline, { mode: 0o600 })
  const key = await second.seriesKey(generation, series)
  await vault.discard(generation)
  expect((await fs.readdir(generationDir())).sort()).toEqual([path.basename(seriesPath(otherSeries)), 'unmanaged'])
  await unavailableKeyOperations(second)
  await expect(second.provision(generation)).rejects.toMatchObject(opaque)
  expect(await second.seriesKey(otherGeneration, series)).not.toEqual(key)
  expect(await second.read(otherGeneration, series)).toEqual(baseline)
})

it('acknowledges repeated discard after key unlink and leaves all remaining files untouched', async () => {
  const protector = syntheticProtector()
  const seed = open({ protector })
  await seed.provision(generation)
  await seed.replace(generation, series, baseline)
  const ciphertext = await fs.readFile(seriesPath())
  const extra = path.join(generationDir(), 'unmanaged')
  await fs.writeFile(extra, baseline, { mode: 0o600 })
  // Simulate interruption after unlink and before series cleanup.
  await fs.unlink(keyPath())
  const unprotect = vi.fn(protector.unprotect)
  const reopened = open({ protector: { ...protector, unprotect } })
  await expect(reopened.discard(generation)).resolves.toBeUndefined()
  await expect(reopened.discard(generation)).resolves.toBeUndefined()
  expect(unprotect).not.toHaveBeenCalled()
  expect(await fs.readFile(seriesPath())).toEqual(ciphertext)
  expect(await fs.readFile(extra)).toEqual(baseline)
  await expect(reopened.provision(generation)).rejects.toMatchObject(opaque)
  await expect(reopened.discard(otherGeneration)).rejects.toMatchObject(opaque)
  await expect(fs.lstat(generationDir(otherGeneration))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('never publishes wrapped key material on protector failure, passthrough, or a bad round trip', async () => {
  let captured
  const working = syntheticProtector()
  for (const protector of [
    { ...working, protect() { throw new Error(baseline.toString()) } },
    { ...working, protect(secret) { return Buffer.concat([Buffer.of(1), secret]) } },
    { ...working, unprotect() { return Buffer.alloc(32) } },
    { ...working, protect() { return Buffer.alloc(16 * 1024 + 1) } },
  ]) {
    const g = id(String(vaults.length))
    const vault = open({ protector })
    await expect(vault.provision(g)).rejects.toSatisfy(error => error.message === opaque.message
      && error.code === opaque.code && !Object.hasOwn(error, 'cause') && !error.stack.includes(baseline.toString()))
    expect(await fs.readdir(generationDir(g))).toEqual([])
  }
  const wrapped = open({ protector: {
    ...working,
    protect(secret, context) {
      captured = Buffer.from(secret)
      return working.protect(secret, context)
    },
  } })
  await wrapped.provision(generation)
  const keyFile = await fs.readFile(keyPath())
  expect(keyFile.includes(captured)).toBe(false)
  expect(keyFile.includes(Buffer.from(captured.toString('hex')))).toBe(false)
  const unavailable = open()
  await expect(unavailable.provision(generation)).rejects.toMatchObject(opaque)
  expect(await fs.readFile(keyPath())).toEqual(keyFile)
})

it('revalidates after a pending unwrap and never revives a deleted key', async () => {
  const protector = syntheticProtector()
  const vault = open({ protector })
  await vault.provision(generation)
  await vault.replace(generation, series, baseline)
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const waiting = open({ protector: {
    ...protector,
    async unprotect(bytes, context) {
      entered.resolve()
      await resume.promise
      return protector.unprotect(bytes, context)
    },
  } })
  const reading = expect(waiting.read(generation, series)).rejects.toMatchObject(opaque)
  await entered.promise
  try {
    await vault.discard(generation)
  } finally {
    resume.resolve()
  }
  await reading
  expect(await fs.readdir(generationDir())).toEqual([])
})

it('never overwrites material introduced while an explicit provision is pending', async () => {
  const protector = syntheticProtector()
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const vault = open({ protector: {
    ...protector,
    async protect(secret, context) {
      entered.resolve()
      await resume.promise
      return protector.protect(secret, context)
    },
  } })
  const provisioning = expect(vault.provision(generation)).rejects.toMatchObject(opaque)
  await entered.promise
  try {
    await fs.writeFile(keyPath(), baseline, { mode: 0o600 })
  } finally {
    resume.resolve()
  }
  await provisioning
  expect(await fs.readdir(generationDir())).toEqual(['generation.key'])
  expect(await fs.readFile(keyPath())).toEqual(baseline)
})

it('refuses hardlinked keys and series and preserves their other links', async () => {
  const vault = open({ protector: syntheticProtector() })
  await vault.provision(generation)
  await vault.replace(generation, series, baseline)
  const seriesAlias = path.join(home, 'series-alias')
  await fs.link(seriesPath(), seriesAlias)
  const record = await fs.readFile(seriesAlias)
  await expect(vault.read(generation, series)).rejects.toMatchObject(opaque)
  await expect(vault.replace(generation, series, baseline)).rejects.toMatchObject(opaque)
  const keyAlias = path.join(home, 'key-alias')
  await fs.link(keyPath(), keyAlias)
  await absentOperations(vault)
  expect(await fs.readFile(keyPath())).toEqual(await fs.readFile(keyAlias))
  await fs.unlink(keyAlias)
  await vault.discard(generation)
  expect(await fs.readFile(seriesAlias)).toEqual(record)
  expect(await fs.readFile(seriesPath())).toEqual(record)
})

it('refuses a linked ancestor and a linked generation directory', async () => {
  const protector = syntheticProtector()
  const vault = open({ protector })
  await vault.provision(generation)
  const type = windows ? 'junction' : 'dir'
  const alias = path.join(home, 'directory-alias')
  await fs.symlink(home, alias, type)
  const linked = open({ directory: path.join(alias, 'checkpoints'), protector })
  await expect(linked.provision(generation)).rejects.toMatchObject(opaque)
  const outside = path.join(home, 'outside-generation')
  await fs.mkdir(outside, { mode: 0o700 })
  await fs.symlink(outside, generationDir(otherGeneration), type)
  await expect(vault.provision(otherGeneration)).rejects.toMatchObject(opaque)
  await absentOperations(vault, otherGeneration)
  expect(await fs.readdir(outside)).toEqual([])
})

describe.skipIf(windows)('POSIX native file checks', () => {
  it('rejects shared ancestors, changed private modes, and unowned files when root can set ownership', async () => {
    await fs.mkdir(directory, { mode: 0o755 })
    const vault = open()
    await expect(vault.provision(generation)).rejects.toMatchObject(opaque)
    await fs.chmod(directory, 0o700)
    await fs.chmod(home, 0o777)
    try {
      await expect(vault.provision(generation)).rejects.toMatchObject(opaque)
    } finally {
      await fs.chmod(home, 0o700)
    }
    await vault.provision(generation)
    await fs.chmod(generationDir(), 0o750)
    await expect(vault.seriesKey(generation, series)).rejects.toMatchObject(opaque)
    await fs.chmod(generationDir(), 0o700)
    await fs.chmod(keyPath(), 0o640)
    await absentOperations(vault)
    await fs.chmod(keyPath(), 0o600)
    if (process.getuid() === 0) {
      await fs.chown(keyPath(), 65534, 65534)
      await expect(vault.provision(generation)).rejects.toMatchObject(opaque)
      await fs.chown(keyPath(), 0, process.getgid())
    }
    await vault.discard(generation)
  })

  it('refuses symlinked files and does not erase their destinations', async () => {
    const vault = open()
    await vault.provision(generation)
    const outside = path.join(home, 'outside-file')
    await fs.writeFile(outside, baseline, { mode: 0o600 })
    await fs.symlink(outside, seriesPath())
    await expect(vault.read(generation, series)).rejects.toMatchObject(opaque)
    await expect(vault.replace(generation, series, baseline)).rejects.toMatchObject(opaque)
    await vault.discard(generation)
    expect((await fs.lstat(seriesPath())).isSymbolicLink()).toBe(true)
    await fs.mkdir(generationDir(otherGeneration), { mode: 0o700 })
    await fs.symlink(outside, keyPath(otherGeneration))
    await expect(vault.provision(otherGeneration)).rejects.toMatchObject(opaque)
    await absentOperations(vault, otherGeneration)
    expect(await fs.readFile(outside)).toEqual(baseline)
  })
})
