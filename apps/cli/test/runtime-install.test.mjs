import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtempDisposable, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'

const version = '24.22.3'
const npmVersion = '11.0.0'
const root = `node-v${version}-linux-x64`
const archiveName = root + '.tar.gz'
const dist = 'https://nodejs.org/dist/'
const index = dist + 'index.json'
const sums = dist + 'v' + version + '/SHASUMS256.txt'
const url = dist + 'v' + version + '/' + archiveName
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const dependency = 'node_modules/fixture/index.js'

// A static ELF64 header with no program segments.
const elf = Buffer.alloc(64)
elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])
elf.writeUInt16LE(3, 16)
elf.writeUInt16LE(62, 18)

// All fixture names fit in a single ustar header. Only regular files are needed.
function member(name, content, mode = 0o644) {
  const body = Buffer.from(content)
  const header = Buffer.alloc(512)
  header.write(name)
  const octal = (offset, width, value) => header.write(value.toString(8).padStart(width - 1, '0'), offset)
  octal(100, 8, mode)
  octal(108, 8, 0)
  octal(116, 8, 0)
  octal(124, 12, body.length)
  octal(136, 12, 0)
  header.fill(0x20, 148, 156)
  header.write('0', 156)
  header.write('ustar\0', 257)
  header.write('00', 263)
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148)
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)])
}

function archive(dependencyBytes) {
  const npm = root + '/lib/node_modules/npm/'
  const manifest = { name: 'npm', version: npmVersion, bin: { npm: 'bin/npm-cli.js' } }
  return gzipSync(Buffer.concat([
    member(root + '/bin/node', elf, 0o755),
    member(npm + 'package.json', JSON.stringify(manifest)),
    member(npm + 'bin/npm-cli.js', 'synthetic npm CLI'),
    member(npm + 'lib/cli.js', 'synthetic npm library'),
    member(npm + dependency, dependencyBytes),
    Buffer.alloc(1024),
  ]))
}

const bytes = archive('dependency A')
const release = { version, arch: 'x64', npmVersion, format: 'tar.gz', root, archiveName, url, sha256: hash(bytes) }
function responsesFor(artifact) {
  return new Map([
    [index, JSON.stringify([{ version: 'v' + version, npm: npmVersion, files: ['linux-x64'] }])],
    [sums, hash(artifact) + '  ' + archiveName + '\n'],
    [url, artifact],
  ])
}

const forbidden = vi.hoisted(() => vi.fn(() => { throw Error('Unexpected network or process launch') }))
vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal()
  const blocked = {
    exec: forbidden, execSync: forbidden, execFile: forbidden, execFileSync: forbidden,
    spawn: forbidden, spawnSync: forbidden, fork: forbidden,
  }
  return { ...original, ...blocked, default: { ...original.default, ...blocked } }
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  expect(forbidden.mock.calls.length).toBe(0)
})

async function fixture(kind = 'local') {
  const temp = await mkdtempDisposable(join(await realpath(tmpdir()), 'neo-cli-runtime-'))
  const workspace = join(temp.path, 'workspace')
  const directory = join(temp.path, 'selected node')
  const home = join(temp.path, 'state')
  const config = join(temp.path, 'config')
  const settings = join(config, 'settings.json')
  const file = join(temp.path, archiveName)
  onTestFinished(async () => {
    try {
      expect(await readdir(workspace)).toEqual([])
      expect(await readdir(config)).toEqual(['settings.json'])
      expect(await readFile(settings, 'utf8')).toBe('{}\n')
    } finally {
      await temp.remove()
    }
  })
  for (const dir of [workspace, home, config]) await mkdir(dir)
  await writeFile(settings, '{}\n')
  forbidden.mockClear()
  vi.stubGlobal('fetch', forbidden)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_CONFIG_DIR', config)
  const { manageRuntime } = await import('../src/runtime.mjs')
  const responses = responsesFor(bytes)
  const fetchOfficial = vi.fn(async (key, { signal, redirect }) => {
    signal.throwIfAborted()
    if (redirect !== 'error' || !responses.has(key)) throw Error('Unexpected release request')
    return new Response(responses.get(key))
  })
  const requests = () => fetchOfficial.mock.calls.map(([key]) => key)
  const selection = { workspace, version, arch: 'x64', directory }
  if (kind === 'local') {
    await writeFile(file, bytes)
    selection.file = file
  }
  function run(action, overrides, signal) {
    const args = Object.entries({ ...selection, ...overrides }).flatMap(([name, value]) => ['--' + name, value])
    return manageRuntime([action, ...args], { fetchOfficial, signal })
  }
  const verify = () => manageRuntime(['verify', '--workspace', workspace, '--directory', directory], {
    fetchOfficial: forbidden,
  })
  return { base: temp.path, workspace, directory, home, file, run, verify, requests, responses }
}

const absent = file => expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' })
const refused = (operation, code) => expect(operation).rejects.toMatchObject({ code })

it.each(['local', 'official'])('previews and confirms the %s archive, then verifies offline', async kind => {
  const f = await fixture(kind)
  const source = kind === 'local' ? { kind, file: f.file } : { kind }
  const preview = await f.run('preview')
  expect(preview).toMatchObject({ digest: expect.stringMatching(/\S/), directory: f.directory, release, source })
  expect(f.requests()).toEqual([index, sums])
  expect(await readdir(f.home)).toEqual([])
  await absent(f.directory)

  const result = await f.run('install', { confirm: preview.digest })
  expect(result).toMatchObject({ checked: 'files', executed: false })
  expect(f.requests()).toEqual([index, sums, index, sums, ...(kind === 'official' ? [url] : [])])
  const node = join(f.directory, 'bin/node')
  const cli = join(f.directory, 'npm/bin/npm-cli.js')
  expect(result.installation).toMatchObject({
    directory: f.directory, release,
    node: { file: node, platform: 'linux', arch: 'x64', machine: 62, sha256: hash(elf) },
    npm: { cli, treeSha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
  })
  expect(await readFile(node)).toEqual(elf)
  expect(await readFile(cli, 'utf8')).toBe('synthetic npm CLI')
  expect(await readFile(join(f.directory, 'npm', dependency), 'utf8')).toBe('dependency A')
  if (kind === 'local') await unlink(f.file)
  await expect(f.verify()).resolves.toMatchObject({
    installation: result.installation, checked: 'files', executed: false,
  })
})

it('only trusts a receipt in the current IH_NEO_HOME', async () => {
  const f = await fixture()
  const { digest } = await f.run('preview')
  await f.run('install', { confirm: digest })
  expect(await readdir(f.home)).not.toHaveLength(0)
  const other = join(f.base, 'other-home')
  await mkdir(other)
  vi.stubEnv('IH_NEO_HOME', other)
  await refused(f.verify(), 'RUNTIME_RECEIPT_REQUIRED')
  vi.stubEnv('IH_NEO_HOME', f.home)
  await f.verify()
})

it.each(['bin/node', 'npm/' + dependency])('rejects a same-size change to %s without repairing or repinning', async path => {
  const f = await fixture()
  const { digest } = await f.run('preview')
  await f.run('install', { confirm: digest })
  await f.verify()
  const file = join(f.directory, path)
  const original = await readFile(file)
  const changed = Buffer.from(original)
  changed[changed.length - 1] ^= 1
  await writeFile(file, changed)
  await refused(f.verify(), 'INVALID_INSTALLATION')
  expect(await readFile(file)).toEqual(changed)
  await writeFile(file, original)
  await f.verify()
})

it.each([
  [{ version: 'latest' }, 'INVALID_REQUEST'],
  [{ arch: 'ia32' }, 'INVALID_REQUEST'],
  [{ directory: 'relative' }, 'INVALID_ARGUMENT'],
  [{ file: 'relative.tar.gz' }, 'INVALID_LOCAL_FILE'],
])('rejects invalid selection %j before requesting metadata', async (invalid, code) => {
  const f = await fixture()
  await refused(f.run('preview', invalid), code)
  expect(f.requests()).toEqual([])
  await absent(f.directory)
})

it('rejects confirmation during preview and release selection during verification', async () => {
  const f = await fixture()
  await refused(f.run('preview', { confirm: '0'.repeat(64) }), 'INVALID_ARGUMENT')
  await refused(f.run('verify'), 'INVALID_ARGUMENT')
  expect(f.requests()).toEqual([])
  await absent(f.directory)
})

it('honors an already cancelled confirmation before any further requests or writes', async () => {
  const f = await fixture('official')
  const { digest } = await f.run('preview')
  const signal = AbortSignal.abort(new Error('cancelled'))
  await expect(f.run('install', { confirm: digest }, signal)).rejects.toBe(signal.reason)
  expect(f.requests()).toEqual([index, sums])
  expect(await readdir(f.home)).toEqual([])
  await absent(f.directory)
})

it('refuses the workspace and a new destination inside it', async () => {
  const f = await fixture()
  for (const directory of [f.workspace, join(f.workspace, 'node')]) {
    await refused(f.run('preview', { directory }), 'INVALID_DESTINATION')
  }
})

it('does not overwrite an empty or populated directory created after preview', async () => {
  const f = await fixture()
  const { digest } = await f.run('preview')
  await mkdir(f.directory)
  await refused(f.run('install', { confirm: digest }), 'DESTINATION_EXISTS')
  expect(await readdir(f.directory)).toEqual([])
  const marker = join(f.directory, 'keep')
  await writeFile(marker, 'existing')
  await refused(f.run('install', { confirm: digest }), 'DESTINATION_EXISTS')
  expect(await readdir(f.directory)).toEqual(['keep'])
  expect(await readFile(marker, 'utf8')).toBe('existing')
})

it('requires confirmation of the same digest, directory and source before downloading', async () => {
  const f = await fixture('official')
  const { digest } = await f.run('preview')
  const wrong = (digest[0] === '0' ? '1' : '0') + digest.slice(1)
  await refused(f.run('install'), 'INVALID_ARGUMENT')
  await refused(f.run('install', { confirm: wrong }), 'RUNTIME_PLAN_CHANGED')
  const directory = join(f.base, 'different')
  await refused(f.run('install', { directory, confirm: digest }), 'RUNTIME_PLAN_CHANGED')
  await writeFile(f.file, bytes)
  await refused(f.run('install', { file: f.file, confirm: digest }), 'RUNTIME_PLAN_CHANGED')
  expect(f.requests()).not.toContain(url)
  await absent(directory)
  await absent(f.directory)
})

it('requires fresh confirmation when the official checksum changes for the same version', async () => {
  const f = await fixture('official')
  const { digest } = await f.run('preview')
  for (const [key, value] of responsesFor(archive('dependency B'))) f.responses.set(key, value)
  await refused(f.run('install', { confirm: digest }), 'RUNTIME_PLAN_CHANGED')
  expect(f.requests()).not.toContain(url)
  await absent(f.directory)
})

it('refuses a replaced local archive without falling back to a download', async () => {
  const f = await fixture()
  const { digest } = await f.run('preview')
  await writeFile(f.file, archive('dependency B'))
  await refused(f.run('install', { confirm: digest }), 'CHECKSUM_MISMATCH')
  expect(f.requests()).not.toContain(url)
  await absent(f.directory)
})
