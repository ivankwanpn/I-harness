import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'
import {
  link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createNodeInstaller, NodeInstallError } from '@ih-neo/runtime-install'

const dist = 'https://nodejs.org/dist/'
const version = '24.24.0'
const npmVersion = '11.21.3'
const archive = Buffer.from('only the contents of a synthetic archive')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const controller = () => new AbortController()
const signal = controller().signal

async function fixture(arch = 'x64', format = 'tar.xz') {
  const parent = await realpath(tmpdir())
  const base = await mkdtemp(join(parent, 'runtime-install-'))
  onTestFinished(() => rm(base, { recursive: true, maxRetries: 2 }))
  const directory = join(base, 'selected node')
  const request = { directory, version, arch, format, source: { kind: 'official' } }
  const root = `node-v${version}-linux-${arch}`
  const name = root + '.' + format
  const index = dist + 'index.json'
  const sums = dist + 'v' + version + '/SHASUMS256.txt'
  const url = dist + 'v' + version + '/' + name
  const row = { version: 'v' + version, npm: npmVersion, files: ['linux-x64', 'linux-arm64'] }
  const responses = new Map([
    [index, JSON.stringify([{ ...row, version: 'v24.24.0-alpha.0' }, row])],
    [sums, [
      hash('musl') + '  node-v24.24.0-linux-x64-musl.tar.xz',
      hash('headers') + '  node-v24.24.0-headers.tar.gz',
      hash(archive) + '  ' + name,
      hash('win32') + '  win-x64/node.exe',
      '',
    ].join('\r\n')],
    [url, archive],
  ])

  // These fixtures never invoke fetch, a shell, a real runtime or an archive utility.
  const fetchOfficial = vi.fn(async (key, init) => {
    expect(init.redirect).toBe('error')
    init.signal.throwIfAborted()
    if (!responses.has(key)) throw Error('unexpected URL')
    return new Response(responses.get(key))
  })
  const node = join(directory, 'bin', 'node')
  const cli = join(directory, 'npm', 'bin', 'npm-cli.js')
  const pkg = join(directory, 'npm', 'package.json')
  const dep = join(directory, 'npm', 'lib', 'cli.js')
  const manifest = { name: 'npm', version: npmVersion, bin: { npm: 'bin/npm-cli.js' } }
  const unpack = vi.fn(async (input, stop) => {
    stop.throwIfAborted()
    expect(Buffer.from(input.archive)).toEqual(archive)
    expect(input.release.root).toBe(root)
    const output = input.directory
    await mkdir(join(output, 'bin'))
    await mkdir(join(output, 'npm', 'bin'), { recursive: true })
    await mkdir(join(output, 'npm', 'lib'))
    await writeFile(join(output, 'bin', 'node'), 'fake ' + arch, { mode: 0o700 })
    await writeFile(join(output, 'npm', 'bin', 'npm-cli.js'), 'fake CLI')
    await writeFile(join(output, 'npm', 'package.json'), JSON.stringify(manifest))
    await writeFile(join(output, 'npm', 'lib', 'cli.js'), 'fake module')
  })
  const inspect = vi.fn(async (file, stop, pin) => {
    stop.throwIfAborted()
    const bytes = await readFile(file)
    const sha256 = hash(bytes)
    if (pin !== undefined && pin !== sha256) throw Error('file changed')
    const machine = bytes.toString() === 'fake arm64' ? 183 : 62
    return { file, sha256, platform: 'linux', machine, arch: machine === 183 ? 'arm64' : 'x64' }
  })
  const host = { fetchOfficial, unpack, inspect }
  const installer = createNodeInstaller(host)
  const prepare = () => installer.prepare(request, signal)
  const install = async () => (await prepare()).install(version, signal)
  return {
    request, host, installer, prepare, install, base, directory, node, cli, pkg, dep, manifest,
    index, sums, url, responses, row, name, root,
  }
}

function refused(operation, code) {
  return expect(operation).rejects.toMatchObject({ name: 'NodeInstallError', code })
}

describe('an explicit Linux release selection', () => {
  it.each([
    ['x64', 'tar.xz', 62],
    ['arm64', 'tar.gz', 183],
  ])('pins %s %s plus npm and reopens offline using only a saved result', async (arch, format, machine) => {
    const f = await fixture(arch, format)
    f.request.version = 'v' + version
    const plan = await f.prepare()
    const calls = () => f.host.fetchOfficial.mock.calls.map(([url]) => url)
    expect(calls()).toEqual([f.index, f.sums])
    expect(plan.release).toEqual({
      version, arch, format, npmVersion, root: f.root, archiveName: f.name, sha256: hash(archive), url: f.url,
    })
    expect(await readdir(f.base)).toEqual([])
    expect(Object.isFrozen(plan.source)).toBe(true)
    expect(() => { plan.release.url = 'https://example.invalid/other' }).toThrow()
    f.request.directory = join(f.base, 'different')
    f.request.source.kind = 'local'
    const result = await plan.install(version, signal)
    expect(calls()).toEqual([f.index, f.sums, f.url])
    expect(result.directory).toBe(f.directory)
    expect(result.node).toEqual({ file: f.node, sha256: hash('fake ' + arch), machine, arch, platform: 'linux' })
    expect(result.npm.cli).toBe(f.cli)
    expect(result.npm.treeSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(await readFile(result.npm.cli, 'utf8')).toBe('fake CLI')
    expect(Object.isFrozen(result.node)).toBe(true)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    await refused(plan.install(version, signal), 'CONFIRMATION_REQUIRED')

    const saved = JSON.parse(JSON.stringify(result))
    const next = createNodeInstaller({ ...f.host, probe: vi.fn() })
    expect(await next.reopen(saved, signal)).toEqual(result)
    expect(f.host.inspect).toHaveBeenLastCalledWith(f.node, signal, result.node.sha256)
    expect(f.host.unpack).toHaveBeenCalledTimes(1)
    expect(calls()).toHaveLength(3)
    expect(await readdir(f.base)).toEqual(['selected node'])
  })

  it('only unpacks a verified snapshot of the explicitly chosen local file', async () => {
    const f = await fixture()
    const file = join(f.base, 'chosen.tar.xz')
    await writeFile(file, archive)
    f.request.source = { kind: 'local', file }
    f.responses.delete(f.url)
    const plan = await f.prepare()
    f.request.source.file = join(f.base, 'other')
    const result = await plan.install(version, signal)
    expect(plan.source).toEqual({ kind: 'local', file })
    expect(result.node.file).toBe(f.node)
    expect(await readFile(file)).toEqual(archive)
    expect(f.host.fetchOfficial.mock.calls.map(([key]) => key)).toEqual([f.index, f.sums])
  })

  it('requires the exact numeric version, never boolean consent or a channel', async () => {
    const f = await fixture()
    const plan = await f.prepare()
    for (const approval of [undefined, null, true, '24', 'latest', '24.24.1', 'v24.24.0', '24.24.0 ']) {
      await refused(plan.install(approval, signal), 'CONFIRMATION_REQUIRED')
    }
    expect(f.host.fetchOfficial).toHaveBeenCalledTimes(2)
    expect(await readdir(f.base)).toEqual([])
    expect(f.host.unpack).not.toHaveBeenCalled()
  })

  it('rejects paths, URLs, alternate platforms and imprecise versions before any I/O', async () => {
    const f = await fixture()
    for (const invalid of [
      { version: 'latest' }, { version: '24.24' }, { version: '24.0.00' }, { version: '24.24.0/../other' },
      { version: '24.24.0-rc.0' }, { version: '24.24.0\n' }, { arch: 'x64-musl' }, { arch: 'ia32' },
      { format: 'zip' }, { directory: 'relative' }, { source: { kind: 'official', url: f.url } },
      { source: { kind: 'url', url: f.url } }, { platform: 'darwin' }, { url: 'https://example.invalid' },
    ]) {
      await refused(f.installer.prepare({ ...f.request, ...invalid }, signal), 'INVALID_REQUEST')
    }
    f.request.source = { kind: 'local', file: 'relative' }
    await refused(f.prepare(), 'INVALID_LOCAL_FILE')
    expect(f.host.fetchOfficial).not.toHaveBeenCalled()
  })

  it('needs one exact release, architecture, bundled npm and archive entry', async () => {
    const f = await fixture()
    for (const invalid of [
      [], [f.row, f.row], [{ ...f.row, version: 'v24.24.1' }],
      [{ ...f.row, files: ['linux-x64-musl'] }], [{ ...f.row, npm: null }],
    ]) {
      f.responses.set(f.index, JSON.stringify(invalid))
      await refused(f.prepare(), 'INVALID_RELEASE')
    }
    f.responses.set(f.index, JSON.stringify([f.row]))
    const good = hash(archive) + '  ' + f.name
    for (const manifest of [good + '.sig', good + '\n' + good, 'bad  ' + f.name, good.replace('x64', 'arm64')]) {
      f.responses.set(f.sums, manifest)
      await refused(f.prepare(), 'INVALID_RELEASE')
    }
    expect(f.host.unpack).not.toHaveBeenCalled()
  })

  it('refuses redirects, mismatched response URLs, HTTP errors and oversized data', async () => {
    const f = await fixture()
    const redirect = new Response('xx')
    Object.defineProperty(redirect, 'redirected', { value: true })
    const mirror = new Response('xx')
    Object.defineProperty(mirror, 'url', { value: 'https://example.invalid/dist/index.json' })
    for (const response of [redirect, mirror, new Response(null, { status: 404 })]) {
      f.host.fetchOfficial.mockResolvedValueOnce(response)
      await refused(f.prepare(), 'SOURCE_UNAVAILABLE')
    }
    f.host.fetchOfficial.mockResolvedValueOnce(new Response('.', { headers: { 'content-length': '9999999' } }))
    await refused(f.prepare(), 'TOO_LARGE')
    f.responses.set(f.sums, 'a'.repeat(65537))
    await refused(f.prepare(), 'TOO_LARGE')
    expect(f.host.unpack).not.toHaveBeenCalled()
  })

  it.each(['official', 'local'])('rejects changed %s bytes before any extraction', async kind => {
    const f = await fixture()
    const file = join(f.base, 'picked')
    if (kind === 'local') {
      f.request.source = { kind, file }
      await writeFile(file, archive)
    }
    const plan = await f.prepare()
    if (kind === 'local') await writeFile(file, 'changed after selection')
    else f.responses.set(f.url, 'changed')
    await refused(plan.install(version, signal), 'CHECKSUM_MISMATCH')
    expect(f.host.unpack).not.toHaveBeenCalled()
    await expect(lstat(f.directory)).rejects.toMatchObject({ code: 'ENOENT' })
    if (kind === 'local') expect(await readFile(file, 'utf8')).toBe('changed after selection')
  })
})

describe('exclusive destinations and repair', () => {
  it('accepts a trailing directory separator and uses one canonical destination throughout', async () => {
    const f = await fixture()
    f.request.directory = f.directory + '/'
    const plan = await f.prepare()
    expect(plan.directory).toBe(f.directory)
    const saved = await plan.install(version, signal)
    expect(saved.directory).toBe(f.directory)
    expect(saved.node.file).toBe(f.node)
    expect(await f.installer.reopen(saved, signal)).toEqual(saved)
    f.request.directory = f.directory + sep
    await refused(f.prepare(), 'DESTINATION_EXISTS')
    expect(f.host.unpack).toHaveBeenCalledTimes(1)
  })

  it('keeps relative and traversing destinations and file paths with trailing separators invalid', async () => {
    const f = await fixture()
    for (const directory of ['relative/', f.directory + '/../other/', f.directory + '\0/']) {
      await refused(f.installer.prepare({ ...f.request, directory }, signal), 'INVALID_REQUEST')
    }
    for (const file of ['relative.tar.xz/', join(f.base, 'picked.tar.xz') + sep]) {
      const source = { kind: 'local', file }
      await refused(f.installer.prepare({ ...f.request, source }, signal), 'INVALID_LOCAL_FILE')
    }
    expect(f.host.fetchOfficial).not.toHaveBeenCalled()
    expect(await readdir(f.base)).toEqual([])
  })

  it('keeps an existing damaged installation and places the repair elsewhere after fresh confirmation', async () => {
    const f = await fixture()
    const saved = await f.install()
    await writeFile(f.cli, 'damaged')
    await refused(f.installer.reopen(saved, signal), 'INVALID_INSTALLATION')
    await expect(f.prepare()).rejects.toMatchObject({
      code: 'DESTINATION_EXISTS', publicMessage: expect.stringContaining('另選'),
    })
    expect(f.host.fetchOfficial).toHaveBeenCalledTimes(3)
    f.request.directory = join(f.base, 'new location')
    const replacement = await f.install()
    expect(replacement.directory).toBe(f.request.directory)
    expect(await readFile(f.cli, 'utf8')).toBe('damaged')
    expect(await readFile(replacement.npm.cli, 'utf8')).toBe('fake CLI')
  })

  it('never replaces an empty directory, including one that appears during acquisition', async () => {
    const f = await fixture()
    const plan = await f.prepare()
    f.host.fetchOfficial.mockImplementationOnce(async () => {
      await mkdir(f.directory)
      return new Response(archive)
    })
    await refused(plan.install(version, signal), 'DESTINATION_EXISTS')
    await refused(f.prepare(), 'DESTINATION_EXISTS')
    expect(await readdir(f.directory)).toEqual([])
    expect(f.host.unpack).not.toHaveBeenCalled()
  })

  it('allows a single writer when two independent confirmed plans race', async () => {
    const f = await fixture()
    const plans = await Promise.all([f.prepare(), f.prepare()])
    const results = await Promise.allSettled(plans.map(plan => plan.install(version, signal)))
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find(r => r.status === 'rejected').reason.code).toBe('DESTINATION_EXISTS')
    expect(f.host.unpack).toHaveBeenCalledTimes(1)
    expect(await readFile(f.node, 'utf8')).toBe('fake x64')
  })

  it.each(['node', 'cli', 'dep', 'pkg'])('detects changed %s bytes after restart without writing', async field => {
    const f = await fixture()
    const saved = await f.install()
    await writeFile(f[field], 'changed')
    await refused(createNodeInstaller(f.host).reopen(saved, signal), 'INVALID_INSTALLATION')
    expect(await readFile(f[field], 'utf8')).toBe('changed')
    expect(f.host.fetchOfficial).toHaveBeenCalledTimes(3)
  })

  it('refuses an inconsistent saved destination, pin or release without reading redirected filenames', async () => {
    const f = await fixture()
    const saved = await f.install()
    for (const invalid of [
      { node: { ...saved.node, file: f.cli } },
      { npm: { ...saved.npm, cli: f.node } },
      { release: { ...saved.release, url: 'https://example.invalid' } },
      { node: { ...saved.node, sha256: '' } },
      { directory: 'relative' },
    ]) await refused(f.installer.reopen({ ...saved, ...invalid }, signal), 'INVALID_INSTALLATION')
    expect(f.host.inspect).toHaveBeenCalledTimes(1)
  })

  it('rejects an npm directory link and does not follow it during cleanup', async () => {
    const f = await fixture()
    const sibling = join(f.base, 'unrelated')
    await mkdir(sibling)
    await writeFile(join(sibling, 'keep'), 'untouched')
    const unpack = vi.fn(async (...args) => {
      await f.host.unpack(...args)
      await symlink(sibling, join(f.directory, 'npm', 'other'), 'junction')
    })
    const plan = await createNodeInstaller({ ...f.host, unpack }).prepare(f.request, signal)
    await refused(plan.install(version, signal), 'INVALID_INSTALLATION')
    expect(await readdir(f.base)).toEqual(['unrelated'])
    expect(await readFile(join(sibling, 'keep'), 'utf8')).toBe('untouched')
  })

  it('does not trust a hard-linked executable or a linked parent', async () => {
    const f = await fixture()
    await symlink(f.base, join(f.base, 'alias'), 'junction')
    await refused(f.installer.prepare({ ...f.request, directory: join(f.base, 'alias', 'new') }, signal), 'INVALID_DESTINATION')
    const saved = await f.install()
    await link(f.node, join(f.base, 'other'))
    await refused(f.installer.reopen(saved, signal), 'INVALID_INSTALLATION')
  })
})

describe('verification and cancellation', () => {
  it('compares the isolated observation with the archive, executable and npm pins only on install', async () => {
    const f = await fixture()
    const probe = vi.fn(async candidate => ({
      platform: 'linux', arch: 'x64', version, npmVersion, runtimeSha256: candidate.node.sha256,
    }))
    const installer = createNodeInstaller({ ...f.host, probe })
    const plan = await installer.prepare(f.request, signal)
    expect(probe).not.toHaveBeenCalled()
    const result = await plan.install(version, signal)
    expect(await installer.reopen(result, signal)).toEqual(result)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(probe).toHaveBeenCalledWith(result, signal)
  })

  it('cleans only its new destination on failed extraction and hides host details', async () => {
    const f = await fixture()
    await writeFile(join(f.base, 'keep'), 'present')
    f.host.unpack.mockImplementationOnce(async ({ directory }) => {
      await writeFile(join(directory, 'partial'), 'partial')
      throw Error('sensitive host error')
    })
    const error = await f.install().catch(error => error)
    expect(error).toBeInstanceOf(NodeInstallError)
    expect(error.code).toBe('UNPACK_FAILED')
    expect(error.message).not.toContain('sensitive')
    expect(await readdir(f.base)).toEqual(['keep'])
  })

  it('does not clean an unrelated replacement of a newly claimed directory', async () => {
    const f = await fixture()
    f.host.unpack.mockImplementationOnce(async ({ directory }) => {
      await rename(directory, join(f.base, 'moved'))
      await mkdir(directory)
      await writeFile(join(directory, 'keep'), 'present')
      throw Error('changed')
    })
    await refused(f.install(), 'CLEANUP_FAILED')
    expect(await readFile(join(f.directory, 'keep'), 'utf8')).toBe('present')
  })

  it('requires the measured architecture, machine, file, digest and exact npm metadata', async () => {
    const f = await fixture()
    const measured = { file: f.node, sha256: hash('fake x64'), platform: 'linux', arch: 'x64', machine: 62 }
    for (const mismatch of [
      { file: f.cli }, { sha256: 'x' }, { platform: 'win32' }, { arch: 'arm64' }, { machine: 183 },
    ]) {
      f.host.inspect.mockResolvedValueOnce({ ...measured, ...mismatch })
      await refused(f.install(), 'INVALID_INSTALLATION')
      expect(await readdir(f.base)).toEqual([])
    }
    f.manifest.version = '11.0.0'
    await refused(f.install(), 'INVALID_INSTALLATION')
    expect(await readdir(f.base)).toEqual([])
  })

  it.each(['missing library', 'extra link', 'node changed during inspection'])('refuses %s before probing', async problem => {
    const f = await fixture()
    const probe = vi.fn()
    const installer = createNodeInstaller({
      ...f.host,
      probe,
      async unpack(...args) {
        await f.host.unpack(...args)
        if (problem === 'missing library') await rm(f.dep)
        if (problem === 'extra link') await symlink(f.base, join(f.directory, 'extra'), 'junction')
      },
      async inspect(...args) {
        const original = await f.host.inspect(...args)
        if (problem === 'node changed during inspection') await writeFile(f.node, 'swapped image')
        return original
      },
    })
    const plan = await installer.prepare(f.request, signal)
    await refused(plan.install(version, signal), 'INVALID_INSTALLATION')
    expect(probe).not.toHaveBeenCalled()
    expect(await readdir(f.base)).toEqual([])
  })

  it('rejects execution mismatches and changes during a successful probe', async () => {
    const f = await fixture()
    const observed = { version, arch: 'x64', platform: 'linux', npmVersion, runtimeSha256: hash('fake x64') }
    const probe = vi.fn()
    const installer = createNodeInstaller({ ...f.host, probe })
    for (const mismatch of [
      { version: '24.22.3' }, { platform: 'win32' }, { arch: 'arm64' },
      { npmVersion: '10.0.0' }, { runtimeSha256: hash('other') },
    ]) {
      probe.mockResolvedValueOnce({ ...observed, ...mismatch })
      const plan = await installer.prepare(f.request, signal)
      await refused(plan.install(version, signal), 'PROBE_FAILED')
      expect(await readdir(f.base)).toEqual([])
    }
    probe.mockImplementationOnce(async () => {
      await writeFile(f.node, 'modified')
      return observed
    })
    const plan = await installer.prepare(f.request, signal)
    await refused(plan.install(version, signal), 'INVALID_INSTALLATION')
    expect(await readdir(f.base)).toEqual([])
  })

  it('cancels before lookup and cancels an in-flight response without falling back', async () => {
    const f = await fixture()
    const stop = controller()
    const stopped = AbortSignal.abort()
    await expect(f.installer.prepare(f.request, stopped)).rejects.toBe(stopped.reason)
    expect(f.host.fetchOfficial).not.toHaveBeenCalled()
    const plan = await f.prepare()
    const cancel = vi.fn()
    f.host.fetchOfficial.mockResolvedValueOnce(new Response(new ReadableStream({
      pull() { stop.abort() },
      cancel,
    }, { highWaterMark: 0 })))
    await expect(plan.install(version, stop.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancel).toHaveBeenCalledOnce()
    expect(f.host.unpack).not.toHaveBeenCalled()
    expect(await readdir(f.base)).toEqual([])
  })

  it('waits for a cancelled unpacker, cleans partial files and leaves completed installs alone', async () => {
    const f = await fixture()
    const stop = controller()
    f.host.unpack.mockImplementationOnce(async ({ directory }, received) => {
      expect(received).toBe(stop.signal)
      stop.abort()
      await writeFile(join(directory, 'late'), 'late')
    })
    const plan = await f.prepare()
    await expect(plan.install(version, stop.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(f.host.inspect).not.toHaveBeenCalled()
    expect(await readdir(f.base)).toEqual([])
    const saved = await f.install()
    await expect(f.installer.reopen(saved, stop.signal)).rejects.toBe(stop.signal.reason)
    expect(await f.installer.reopen(saved, signal)).toEqual(saved)
  })
})
