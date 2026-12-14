import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'
import fs, { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { Header, Pax } from 'tar'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createNodeInstaller, unpackNodeTarGzip } from '@ih-neo/runtime-install'

// Use the real filesystem except for the entry budget and controlled I/O races.
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal()
  return { ...original, mkdir: vi.fn(original.mkdir), open: vi.fn(original.open) }
})

const version = '24.22.3'
const npmVersion = '11.0.0'
const root = 'node-v' + version + '-linux-x64'
const npm = root + '/lib/node_modules/npm'
const node = root + '/bin/node'
const signal = new AbortController().signal
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function member(path, content = '', options = {}) {
  const body = Buffer.from(content)
  const header = new Header({ path, size: body.length, type: 'File', mode: 0o644, ...options })
  const pax = header.encode() ? new Pax({ path }).encode() : Buffer.alloc(0)
  return Buffer.concat([pax, header.block, body, Buffer.alloc((512 - body.length % 512) % 512)])
}

const directoryEntry = path => member(path, '', { type: 'Directory' })
const alias = (path, linkpath) => member(path, '', { type: 'SymbolicLink', linkpath })
const manifest = JSON.stringify({ name: 'npm', version: npmVersion, bin: { npm: 'bin/npm-cli.js' } })
const npmFiles = [
  member(npm + '/package.json', manifest),
  member(npm + '/bin/npm-cli.js', 'fake CLI'),
  member(npm + '/lib/cli.js', 'fake library'),
]
const required = [member(node, 'fake node'), ...npmFiles]
const tar = (...members) => Buffer.concat([...members, Buffer.alloc(1024)])
const archive = (...extra) => gzipSync(tar(...extra, ...required))

async function fixture(bytes, format = 'tar.gz', sha256 = hash(bytes)) {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'runtime-gzip-'))
  onTestFinished(() => rm(base, { recursive: true, maxRetries: 2 }))
  const directory = join(base, 'selected')
  const name = root + '.' + format
  const dist = 'https://nodejs.org/dist/'
  const url = dist + 'v' + version + '/'
  const responses = new Map([
    [dist + 'index.json', JSON.stringify([{ version: 'v' + version, files: ['linux-x64'], npm: npmVersion }])],
    [url + 'SHASUMS256.txt', sha256 + '  ' + name],
    [url + name, bytes],
  ])
  const inspect = vi.fn(async file => ({
    file, sha256: hash(await readFile(file)), platform: 'linux', arch: 'x64', machine: 62,
  }))
  const installer = createNodeInstaller({
    fetchOfficial: async key => new Response(responses.get(key)),
    unpack: unpackNodeTarGzip,
    inspect,
  })
  const plan = await installer.prepare({ directory, source: { kind: 'official' }, version, arch: 'x64', format }, signal)
  const install = (stop = signal) => plan.install(version, stop)
  const input = { archive: bytes, release: plan.release, directory }
  return { base, directory, installer, inspect, install, input }
}

async function refused(bytes, code = 'UNPACK_FAILED', format, sha256) {
  const f = await fixture(bytes, format, sha256)
  await expect(f.install()).rejects.toMatchObject({ name: 'NodeInstallError', code })
  expect(f.inspect).not.toHaveBeenCalled()
  expect(await readdir(f.base)).toEqual([])
}

describe('unpackNodeTarGzip', () => {
  it('installs the exact verified Node and npm tree, then reopens without the archive', async () => {
    const binary = Buffer.alloc(150_001, 'synthetic node')
    const dep = 'node_modules/@scope/dep/index.js'
    const bytes = gzipSync(tar(
      directoryEntry(root + '/'), directoryEntry(root + '/bin/'),
      member(node, binary, { mode: 0o7777 }),
      member(root + '/bin/node-extra', 'skip'),
      member(root + '/include/node/header.h', 'skip'),
      member(npm + '-other/package.json', 'skip'),
      alias(root + '/bin/npm', '../lib/node_modules/npm/bin/npm-cli.js'),
      alias(root + '/bin/npx', '../lib/node_modules/npm/bin/npx-cli.js'),
      alias(root + '/bin/corepack', '../lib/node_modules/corepack/dist/corepack.js'),
      directoryEntry(npm + '/'), ...npmFiles, directoryEntry(npm + '/lib/'),
      directoryEntry(npm + '/empty/'), member(npm + '/zero'),
      new Pax({ path: npm + '/' + dep }).encode(), member(root + '/placeholder', 'nested'),
    ))
    const f = await fixture(bytes)
    const saved = await f.install()
    expect(saved.release.sha256).toBe(hash(bytes))
    expect(saved.node.sha256).toBe(hash(binary))
    expect((await readdir(f.directory)).sort()).toEqual(['bin', 'npm'])
    expect(await readdir(join(f.directory, 'bin'))).toEqual(['node'])
    expect(await readFile(saved.npm.cli, 'utf8')).toBe('fake CLI')
    expect(await readFile(join(f.directory, 'npm', dep), 'utf8')).toBe('nested')
    expect(await readdir(join(f.directory, 'npm', 'empty'))).toEqual([])
    expect((await lstat(join(f.directory, 'npm', 'zero'))).size).toBe(0)
    if (process.platform !== 'win32') expect((await lstat(saved.node.file)).mode & 0o7777).toBe(0o700)
    expect(await f.installer.reopen(saved, signal)).toEqual(saved)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  })

  it('requires the verified gzip selection and both parts of the release', async () => {
    await refused(archive(), 'CHECKSUM_MISMATCH', 'tar.gz', hash('different'))
    await refused(archive(), 'UNPACK_FAILED', 'tar.xz')
    await refused(tar(...required))
    await refused(gzipSync(tar(...npmFiles, member(node + '.bak', 'wrong'))))
    await refused(gzipSync(tar(member(node, 'only node'))))
  })

  it.each([
    root + '-other/bin/node', '/' + node, root + '/./bin/node', root + '//bin/node',
    root + '/share/../bad', npm + '/../../outside', npm + '/a\\b', npm + '/bad\nname',
    npm + '/C:/other', npm + '/data:stream', npm + '/NUL.js', npm + '/com¹.txt',
    npm + '/CONOUT$', npm + '/aux .txt', npm + '/dir./x', npm + '/trailing ', npm + '/star*',
  ])('rejects an unsafe or foreign member %j', async path => {
    await refused(archive(member(path, 'bad')))
  })

  it('checks effective PAX and GNU names, duplicates, and file/directory conflicts', async () => {
    await refused(archive(new Pax({ path: npm + '/../outside' }).encode(), member(npm + '/safe')))
    await refused(archive(member('././@LongLink', npm + '/..\\bad\0', { type: 'NextFileHasLongPath' }), member(npm + '/safe')))
    await refused(archive(member(node, 'second node')))
    await refused(archive(member(npm + '/Package.JSON', 'collision')))
    await refused(archive(member(npm + '/Lib/dep.js', 'case alias')))
    await refused(archive(directoryEntry(npm + '/lib'), directoryEntry(npm + '/lib/')))
    await refused(archive(member(npm + '/bin', 'file')))
    await refused(archive(member(npm + '/lib/dep.js'), member(npm + '/lib')))
  })

  it.each(['Link', 'SymbolicLink', 'BlockDevice', 'CharacterDevice', 'FIFO', 'ContiguousFile'])(
    'refuses %s entries without materializing them', async type => {
      await refused(archive(member(npm + '/bad', '', { type, linkpath: node })))
    },
  )

  it('rejects links even outside the subtree except for the exact skipped aliases', async () => {
    await refused(archive(alias(root + '/bin/npm', '../../elsewhere')))
    await refused(archive(alias(root + '/other', '../lib/node_modules/npm/bin/npm-cli.js')))
    await refused(archive(alias(node, '../lib/node_modules/npm/bin/npm-cli.js')))
  })

  it('fails on damaged gzip, truncated tar, bad headers and data after the end marker', async () => {
    const badHeader = tar(...required)
    badHeader[0] ^= 1
    await refused(gzipSync(badHeader))
    await refused(archive().subarray(0, -5))
    await refused(gzipSync(tar(...required).subarray(0, -1024)))
    await refused(gzipSync(Buffer.concat([...required, member(npm + '/partial', 'xx', { size: 1024 })])))
    await refused(Buffer.concat([archive(), archive()]))
  })

  it('limits depth, component size and declared bytes before writing large bodies', async () => {
    await refused(archive(member(npm + '/' + 'x/'.repeat(61) + 'y')), 'TOO_LARGE')
    await refused(archive(member(npm + '/' + 'x'.repeat(256))), 'TOO_LARGE')
    await refused(archive(member(npm + '/' + ('x'.repeat(200) + '/').repeat(5) + 'y')), 'TOO_LARGE')
    const MiB = 1024 * 1024
    await refused(archive(member(node, '', { size: 256 * MiB + 1 })), 'TOO_LARGE')
    await refused(archive(member(npm + '/a', '1'), member(npm + '/b', '', { size: 128 * MiB })), 'TOO_LARGE')
    await refused(archive(member(root + '/skipped', '', { size: 512 * MiB })), 'TOO_LARGE')
  })

  it('counts even skipped entries without creating any of them', async () => {
    const skipped = Buffer.alloc(40_000 * 512)
    for (let i = 0; i < 40_000; i++)
      new Header({ path: root + '/share/' + i, type: 'File', size: 0 }).encode(skipped, i * 512)
    await refused(archive(skipped), 'TOO_LARGE')
  })

  it('charges implicit npm directories against the same 20,000-entry budget as files', async () => {
    // Each entry needs 60 distinct directories. Avoid creating thousands on disk.
    const folders = Array.from({ length: 334 }, (_, i) => directoryEntry(npm + '/' + i + '/' + 'd/'.repeat(59)))
    const f = await fixture(archive(...folders))
    await mkdir(f.directory)
    mkdir.mockClear().mockResolvedValue(undefined)
    onTestFinished(() => mkdir.mockReset())
    await expect(unpackNodeTarGzip(f.input, signal)).rejects.toMatchObject({ code: 'TOO_LARGE' })
    expect(mkdir).toHaveBeenCalledTimes(20_001) // npm/ plus its allowed descendants
  })

  it('requires an existing empty physical destination and never reuses its contents', async () => {
    const f = await fixture(archive())
    await expect(unpackNodeTarGzip(f.input, signal)).rejects.toMatchObject({ code: 'UNPACK_FAILED' })
    await mkdir(f.directory)
    const alias = join(f.base, 'junction')
    await symlink(f.directory, alias, 'junction')
    await expect(unpackNodeTarGzip({ ...f.input, directory: alias }, signal)).rejects.toMatchObject({ code: 'UNPACK_FAILED' })
    expect(await readdir(f.directory)).toEqual([])
    await writeFile(join(f.directory, 'keep'), 'existing')
    await expect(unpackNodeTarGzip(f.input, signal)).rejects.toMatchObject({ code: 'INVALID_DESTINATION' })
    expect(await readdir(f.directory)).toEqual(['keep'])
  })

  it('uses exclusive creation when a target appears after the initial directory check', async () => {
    const f = await fixture(archive())
    await mkdir(f.directory)
    open.mockImplementationOnce(async (file, flags, mode) => {
      await writeFile(file, 'existing', { flag: 'wx' })
      return fs.open(file, flags, mode)
    })
    await expect(unpackNodeTarGzip(f.input, signal)).rejects.toMatchObject({ code: 'UNPACK_FAILED' })
    expect(await readFile(join(f.directory, 'bin/node'), 'utf8')).toBe('existing')
  })

  it('waits for a pending write and close before propagating cancellation and cleanup', async () => {
    const f = await fixture(archive())
    const stop = new AbortController()
    const reason = new Error('cancelled')
    const order = []
    open.mockImplementationOnce(async (...args) => {
      const file = await fs.open(...args)
      return {
        async writeFile(data) {
          stop.abort(reason)
          await setImmediate()
          await file.writeFile(data)
          order.push('write')
        },
        async close() {
          await setImmediate()
          await file.close()
          order.push('close')
        },
      }
    })
    await expect(f.install(stop.signal).finally(() => order.push('settled'))).rejects.toBe(reason)
    expect(order).toEqual(['write', 'close', 'settled'])
    expect(f.inspect).not.toHaveBeenCalled()
    expect(await readdir(f.base)).toEqual([])
    expect(getEventListeners(stop.signal, 'abort')).toHaveLength(0)
  })
})
