import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import * as fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { beforeAll, expect, it, onTestFinished } from 'vitest'
import {
  ensurePrivateDirectory,
  protectWindowsPath,
  restrictPrivateDirectory,
  restrictPrivateFile,
  writeFileAtomic,
} from '@ih-neo/private-files'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const posix = process.platform !== 'win32'

beforeAll(() => {
  const tsc = require.resolve('typescript/lib/tsc.js')
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
    cwd: packageRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
}, 30000)

async function scratch() {
  const dir = await fsp.mkdtempDisposable(join(tmpdir(), 'neo-private-files-'))
  onTestFinished(() => dir.remove())
  return dir.path
}

async function tempNames(dir) {
  return (await fsp.readdir(dir)).filter((name) => name.endsWith('.tmp'))
}

const modeOf = async (file) => (await fsp.stat(file)).mode & 0o7777

it('creates a new text file with UTF-8 content and private parent directories', async () => {
  const root = await scratch()
  const target = join(root, 'nested', 'deeper', 'note.txt')
  await writeFileAtomic(target, '第一行 🦊\nsecond line')
  expect(await fsp.readFile(target, 'utf8')).toBe('第一行 🦊\nsecond line')
  expect(await tempNames(path.dirname(target))).toEqual([])
  if (posix) {
    expect(await modeOf(target)).toBe(0o600)
    expect(await modeOf(path.dirname(target))).toBe(0o700)
  }
})

it('writes raw Uint8Array bytes including NUL and high bytes, and honours string encoding', async () => {
  const root = await scratch()
  const binary = Uint8Array.from([0, 1, 2, 0x80, 0xff, 0x0a, 0x0d, 0x7f])
  const binPath = join(root, 'binary.dat')
  await writeFileAtomic(binPath, binary, { mode: 0o600, encoding: 'utf16le' })
  expect(await fsp.readFile(binPath)).toEqual(Buffer.from(binary))

  const encodedPath = join(root, 'encoded.txt')
  const text = 'café'
  await writeFileAtomic(encodedPath, text, { encoding: 'latin1' })
  expect(await fsp.readFile(encodedPath)).toEqual(Buffer.from(text, 'latin1'))
  expect(await fsp.readFile(encodedPath, 'utf8')).not.toBe(text)
})

it('replaces the complete content and preserves an existing destination mode unless overridden', async () => {
  const root = await scratch()
  const target = join(root, 'existing.txt')
  await fsp.writeFile(target, 'old content that is much longer than the replacement')
  if (posix) await fsp.chmod(target, 0o640)
  await writeFileAtomic(target, 'new')
  expect(await fsp.readFile(target, 'utf8')).toBe('new')
  if (posix) expect(await modeOf(target)).toBe(0o640)

  await writeFileAtomic(target, 'private replacement', 0o600)
  expect(await fsp.readFile(target, 'utf8')).toBe('private replacement')
  if (posix) expect(await modeOf(target)).toBe(0o600)

  // A numeric mode argument is accepted as the same contract as { mode }.
  await writeFileAtomic(target, 'numeric mode', 0o640)
  if (posix) expect(await modeOf(target)).toBe(0o640)
  expect(await tempNames(root)).toEqual([])
})

it('rejects invalid arguments before changing the destination', async () => {
  const root = await scratch()
  const target = join(root, 'keep.txt')
  await writeFileAtomic(target, 'keep me')
  await expect(writeFileAtomic(target, 'next', { mode: 0o10000 })).rejects.toThrow(TypeError)
  await expect(writeFileAtomic(target, 'next', 1.5)).rejects.toThrow(TypeError)
  await expect(writeFileAtomic(target, 'next', { mode: -1 })).rejects.toThrow(TypeError)
  await expect(writeFileAtomic(target, 'next', 'bad')).rejects.toThrow(TypeError)
  await expect(writeFileAtomic(target, 42)).rejects.toThrow(TypeError)
  await expect(writeFileAtomic(target, 'next', { prepareTemp: 'no' })).rejects.toThrow(TypeError)
  await expect(writeFileAtomic(target, 'next', { encoding: 'not-an-encoding' })).rejects.toThrow()
  await expect(writeFileAtomic('', 'next')).rejects.toThrow(TypeError)
  await expect(writeFileAtomic(join(root, 'bad\0name'), 'next')).rejects.toThrow(TypeError)
  expect(await fsp.readFile(target, 'utf8')).toBe('keep me')
  expect(await tempNames(root)).toEqual([])
})

it('runs prepareTemp on the empty, mode-0600 exclusive temporary before secret bytes exist', async () => {
  const root = await scratch()
  const target = join(root, 'credential.json')
  let observed
  await writeFileAtomic(target, 'sensitive payload', {
    mode: 0o600,
    async prepareTemp(tempPath) {
      const stat = await fsp.stat(tempPath)
      observed = {
        dir: path.dirname(tempPath),
        base: path.basename(tempPath),
        size: stat.size,
        content: await fsp.readFile(tempPath, 'utf8'),
        mode: stat.mode & 0o7777,
      }
    },
  })
  expect(observed.dir).toBe(root)
  expect(observed.base).toMatch(/^\.credential\.json\.[0-9a-f]{24}\.tmp$/)
  expect(observed.size).toBe(0)
  expect(observed.content).toBe('')
  if (posix) expect(observed.mode).toBe(0o600)
  expect(await fsp.readFile(target, 'utf8')).toBe('sensitive payload')
  expect(await tempNames(root)).toEqual([])
})

it('publishes one complete writer when many writers replace the same path concurrently', async () => {
  const root = await scratch()
  const target = join(root, 'race.bin')
  const candidates = Array.from({ length: 10 }, (_, index) => {
    const marker = String.fromCharCode(65 + index)
    return Buffer.from(marker.repeat(64 * 1024 + index), 'utf8')
  })
  await Promise.all(candidates.map((bytes) => writeFileAtomic(target, bytes, 0o600)))
  const final = await fsp.readFile(target)
  expect(candidates.some((candidate) => candidate.equals(final))).toBe(true)
  expect(final.length).toBeGreaterThanOrEqual(64 * 1024)
  expect(await tempNames(root)).toEqual([])
  if (posix) expect(await modeOf(target)).toBe(0o600)
})

it('refuses symbolic-link destinations without modifying the link target', async (context) => {
  const root = await scratch()
  const target = join(root, 'real.txt')
  const link = join(root, 'link.txt')
  await fsp.writeFile(target, 'original target')
  try {
    await fsp.symlink(target, link)
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) {
      context.skip()
      return
    }
    throw error
  }
  await expect(writeFileAtomic(link, 'attack', 0o600)).rejects.toMatchObject({ code: 'PRIVATE_FILES_SYMLINK' })
  expect(await fsp.readFile(target, 'utf8')).toBe('original target')
  expect((await fsp.lstat(link)).isSymbolicLink()).toBe(true)
  expect(await tempNames(root)).toEqual([])
})

it('replaces a hard-link destination entry without writing through to the other link', async () => {
  const root = await scratch()
  const other = join(root, 'other.txt')
  const destination = join(root, 'destination.txt')
  await fsp.writeFile(other, 'other inode content')
  await fsp.link(other, destination)
  await writeFileAtomic(destination, 'replacement', 0o600)
  expect(await fsp.readFile(destination, 'utf8')).toBe('replacement')
  expect(await fsp.readFile(other, 'utf8')).toBe('other inode content')
  expect(await tempNames(root)).toEqual([])
})

it('refuses a directory destination and a parent path blocked by a regular file, leaving no temporary', async () => {
  const root = await scratch()
  const directory = join(root, 'destination-dir')
  await fsp.mkdir(directory)
  await expect(writeFileAtomic(directory, 'nope')).rejects.toMatchObject({ code: 'PRIVATE_FILES_NOT_REGULAR' })
  expect(await tempNames(root)).toEqual([])

  const blocker = join(root, 'blocker')
  await fsp.writeFile(blocker, 'not a directory')
  const blocked = join(blocker, 'file.txt')
  await expect(writeFileAtomic(blocked, 'nope')).rejects.toThrow()
  expect(await fsp.readFile(blocker, 'utf8')).toBe('not a directory')
  expect(await tempNames(root)).toEqual([])
})

it('provides private directory and file restriction helpers and refuses symlinks/missing paths', async (context) => {
  const root = await scratch()
  const parent = join(root, 'parent')
  const leaf = join(parent, 'private')
  await fsp.mkdir(parent, { mode: 0o755 })
  if (posix) await fsp.chmod(parent, 0o755)
  const parentBefore = await fsp.stat(parent).then((stat) => stat.mode & 0o7777)
  await ensurePrivateDirectory(leaf)
  expect((await fsp.stat(leaf)).isDirectory()).toBe(true)
  if (posix) {
    expect(await modeOf(leaf)).toBe(0o700)
    expect(await modeOf(parent)).toBe(parentBefore)
  }
  if (process.platform !== 'win32') {
    const file = join(leaf, 'secret.txt')
    await fsp.writeFile(file, 'secret')
    await fsp.chmod(file, 0o644)
    await restrictPrivateFile(file)
    expect(await modeOf(file)).toBe(0o600)
    await fsp.chmod(leaf, 0o755)
    await restrictPrivateDirectory(leaf)
    expect(await modeOf(leaf)).toBe(0o700)
    const link = join(root, 'link')
    await fsp.symlink(leaf, link, 'junction').catch(async () => {
      await fsp.symlink(leaf, link).catch(() => undefined)
    })
    if ((await fsp.lstat(link)).isSymbolicLink()) {
      await expect(restrictPrivateDirectory(link)).rejects.toMatchObject({ code: 'PRIVATE_FILES_SYMLINK' })
      await expect(restrictPrivateFile(link)).rejects.toMatchObject({ code: 'PRIVATE_FILES_SYMLINK' })
    }
    const regular = join(leaf, 'secret.txt')
    await expect(restrictPrivateDirectory(regular)).rejects.toMatchObject({ code: 'PRIVATE_FILES_NOT_DIRECTORY' })
    await expect(restrictPrivateFile(leaf)).rejects.toMatchObject({ code: 'PRIVATE_FILES_NOT_REGULAR' })
    await expect(restrictPrivateFile(join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(ensurePrivateDirectory(regular)).rejects.toThrow()
  } else {
    // On Windows the helpers use the current-user protected DACL instead of POSIX modes.
    const file = join(leaf, 'secret.txt')
    await fsp.writeFile(file, 'secret')
    await restrictPrivateFile(file)
    await restrictPrivateDirectory(leaf)
    expect(existsSync(file)).toBe(true)
  }
  void context
})

it('loads raw TypeScript source under plain Node 24 without loading koffi, and loads the built dist entry', async () => {
  const root = await scratch()
  const rawEntry = pathToFileURL(join(packageRoot, 'src', 'index.ts')).href
  const rawTarget = join(root, 'raw.txt')
  const script = [
    "import assert from 'node:assert/strict'",
    `const api = await import(${JSON.stringify(rawEntry)})`,
    "const shared = () => JSON.stringify(process.report.getReport().sharedObjects ?? []).toLowerCase()",
    "assert.equal(shared().includes('koffi'), false)",
    `await api.writeFileAtomic(${JSON.stringify(rawTarget)}, 'raw node24 🦊', 0o600)`,
    "assert.equal(shared().includes('koffi'), false)",
    "assert.equal(await (await import('node:fs/promises')).readFile(" + JSON.stringify(rawTarget) + ", 'utf8'), 'raw node24 🦊')",
  ].join('\n')
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', windowsHide: true })
  if (posix) expect(await modeOf(rawTarget)).toBe(0o600)

  const built = await import(pathToFileURL(join(packageRoot, 'dist', 'index.js')).href)
  expect(typeof built.writeFileAtomic).toBe('function')
  expect(typeof built.protectWindowsPath).toBe('function')
  expect(typeof built.ensurePrivateDirectory).toBe('function')
  expect(typeof built.restrictPrivateFile).toBe('function')
  expect(typeof built.restrictPrivateDirectory).toBe('function')
  const distTarget = join(root, 'dist.txt')
  await built.writeFileAtomic(distTarget, 'dist entry')
  expect(readFileSync(distTarget, 'utf8')).toBe('dist entry')
})

it('non-win32 protectWindowsPath rejects explicitly (or win32 missing path rejects fail-closed)', async () => {
  const root = await scratch()
  if (process.platform !== 'win32') {
    await expect(protectWindowsPath(join(root, 'file'))).rejects.toThrow('win32-only')
  } else {
    await expect(protectWindowsPath(join(root, 'missing-file'))).rejects.toThrow(/Cannot protect path/)
  }
})
