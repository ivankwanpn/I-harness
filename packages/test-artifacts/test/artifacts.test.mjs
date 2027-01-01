import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import { exportTestSource, importTestDependencies } from '@ih-neo/test-artifacts'

const inVitest = process.env.VITEST === 'true' && process.env.VITEST_WORKER_ID !== undefined
const { test: register } = inVitest ? await import('vitest') : await import('node:test')

function test(name, run) {
  register(name, async (context) => {
    const cleanups = []
    let skipReason
    try {
      await run({
        after: (cleanup) => cleanups.push(cleanup),
        skip: (reason) => {
          skipReason = reason
        },
      })
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
    // Vitest skips abort the test immediately, so report them after cleanup.
    if (skipReason !== undefined) context.skip(skipReason)
  })
}

const windows = process.platform === 'win32'
const inspector = fileURLToPath(new URL('./tar-inspect.py', import.meta.url))

// Don't let Windows search the current checkout first or activate a Store alias.
// Prefer the launcher, then a real installed Python on the operator's absolute PATH.
function* windowsPythonCandidates() {
  const checkout = realpathSync.native(fileURLToPath(new URL('../../../', import.meta.url)))
  const dirs = (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter)
  const excluded = /(?:^|[\\/])(?:WindowsApps|node_modules)(?:[\\/]|$)/i
  for (const name of ['py.exe', 'python3.exe', 'python.exe']) {
    for (const dir of dirs) {
      if (!/^[a-z]:[\\/]/i.test(dir) || excluded.test(dir)) continue
      let file
      try {
        file = realpathSync.native(path.join(dir, name))
      } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) continue
        throw error
      }
      const relative = path.relative(checkout, file)
      if (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep)) continue
      if (!excluded.test(file)) yield file
    }
  }
}

let selectedPython
function python3() {
  if (selectedPython) return selectedPython
  const override = process.env.TEST_ARTIFACTS_PYTHON
  const candidates = override !== undefined ? [override] : windows ? windowsPythonCandidates() : ['python3']
  for (const python of candidates) {
    const launcher = windows && /^py(?:\.exe)?$/i.test(path.basename(python))
    const pythonArgs = launcher ? ['-3', '-I', '-S'] : ['-I', '-S']
    const probe = spawnSync(python, [...pythonArgs, '-c', 'import sys; print(sys.version_info.major)'], {
      encoding: 'utf8', windowsHide: true, timeout: 5000,
    })
    if (probe.error && probe.error.code !== 'ENOENT') throw probe.error
    if (probe.status !== 0 || probe.stdout.trim() !== '3') continue
    selectedPython = { python, pythonArgs }
    return selectedPython
  }
  throw new Error('Python 3 is required. Set TEST_ARTIFACTS_PYTHON to a trusted Python 3 executable.')
}

const longPart = 'long-'.repeat(25)
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const gitHash = (bytes, algorithm = 'sha1') =>
  createHash(algorithm)
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex')

async function scratch(t) {
  const base = process.env.TEST_ARTIFACTS_TMPDIR ?? os.tmpdir()
  const root = await mkdtemp(path.join(base, 'test-artifacts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function inspect(file) {
  const { python, pythonArgs } = python3()
  const rows = JSON.parse(
    execFileSync(python, [...pythonArgs, inspector, file], {
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    }),
  )
  assert.ok(rows.every(({ uid, gid, mtime, type }) => uid === 0 && gid === 0 && mtime === 0 && type !== '1'))
  return new Map(rows.map((row) => [row.name, row]))
}

async function checkArtifact(artifact, directory) {
  const bytes = await readFile(artifact.file)
  assert.equal(artifact.file, path.join(await realpath(directory), sha256(bytes) + '.tar'))
  assert.equal(artifact.bytes, bytes.length)
  assert.equal(artifact.sha256, sha256(bytes))
  assert.deepEqual(bytes.subarray(-1024), Buffer.alloc(1024))
  assert.equal((await lstat(artifact.file)).mode & 0o222, 0)
  const rows = inspect(artifact.file)
  assert.equal(rows.size, artifact.entries)
  return rows
}

function gitSource(files, options = {}) {
  const visit = async (paths, sink, signal) => {
    options.batch?.(paths)
    for (const name of paths) {
      assert.equal(sink.done(), false)
      signal.throwIfAborted()
      const { bytes, hash = gitHash(bytes), size = bytes.length } = files.get(name)
      sink.begin(name, hash, size)
      for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
        sink.data(bytes.subarray(offset, offset + 64 * 1024))
      }
      sink.end()
    }
    assert.equal(sink.done(), true)
  }
  return { revision: 'snapshot', files: new Set(files.keys()), unsupported: new Set(), visit }
}

test('does not publish an archive larger than its consumer accepts', async (t) => {
  const dir = await scratch(t),
    output = path.join(dir, 'images')
  const source = gitSource(new Map([['fees.ts', { bytes: Buffer.from('export const fee=2') }]]))
  await assert.rejects(exportTestSource({ source, directory: output, maxBytes: 1024 }), {
    code: 'TEST_ARCHIVE_TOO_LARGE',
  })
  assert.deepEqual(await readdir(output), [])
})
test('can refuse a runner before publishing an unusable dependency snapshot', async (t) => {
  const root = await scratch(t),
    installRoot = path.join(root, 'prepared'),
    directory = path.join(root, 'cache'),
    module = path.join(installRoot, 'node_modules', 'vitest')
  await mkdir(module, { recursive: true })
  const inputs = []
  for (const [name, text] of [
    ['package.json', '{"name":"fees"}'],
    ['package-lock.json', '{"lockfileVersion":3}'],
  ]) {
    await writeFile(path.join(installRoot, name), text)
    inputs.push({ path: name, oid: gitHash(Buffer.from(text)) })
  }
  await writeFile(
    path.join(module, 'package.json'),
    JSON.stringify({ name: 'vitest', version: '1.0.0', bin: { vitest: './vitest.mjs' } }),
  )
  await writeFile(path.join(module, 'vitest.mjs'), '// Fixture metadata only.\n')
  await assert.rejects(
    importTestDependencies({
      installRoot,
      directory,
      inputs,
      packageDir: '.',
      acceptRunner: (r) => {
        assert.equal(r.vitestVersion, '1.0.0')
        throw Error('unsupported test environment')
      },
    }),
    /unsupported test environment/,
  )
  assert.deepEqual(await readdir(directory), [])
})

test('exports exact source bytes, Git metadata, ustar prefixes and UTF-8 PAX in bounded batches', async (t) => {
  const root = await scratch(t)
  const directory = path.join(root, 'archives')
  const longName = longPart + '/' + longPart + '/入口.mjs'
  const prefixName = longPart + '/binary'
  const bytes = Buffer.from([0, 255, 10, 13, 0, 99])
  const large = Buffer.alloc(33 * 1024 * 1024 + 1, 0x7a)
  const files = new Map([
    ['executable', { bytes: Buffer.from('#!/bin/sh\n'), mode: '100755' }],
    [longName, { bytes, hash: gitHash(bytes, 'sha256') }],
    [prefixName, { bytes }],
    ['large', { bytes: large, hash: gitHash(large) }],
    ...Array.from({ length: 4100 }, (_, i) => ['small/' + i, { bytes: Buffer.alloc(0) }]),
  ])
  const batches = []
  const source = gitSource(files, { batch: (paths) => batches.push(paths.length) })
  source.metadata = (name) => {
    const { bytes, hash = gitHash(bytes), mode = '100644' } = files.get(name)
    return { oid: hash, size: bytes.length, mode }
  }
  const result = await exportTestSource({ source, directory })
  assert.equal(
    batches.reduce((total, count) => total + count, 0),
    files.size,
  )
  assert.ok(batches.every((length) => length <= 128))
  const rows = await checkArtifact(result, directory)
  assert.equal(rows.get('executable').mode, 0o755)
  assert.equal(rows.get(prefixName).mode, 0o644)
  assert.deepEqual(rows.get(prefixName).pax, {})
  assert.equal(rows.get(longName).pax.path, longName)
  assert.equal(rows.get(longName).sha256, sha256(bytes))
  assert.equal(rows.get('large').sha256, sha256(large))
})

test('publishes one deterministic hash path and verifies an existing file on reuse', async (t) => {
  const root = await scratch(t)
  const directory = path.join(root, 'archives')
  const source = gitSource(new Map([['name', { bytes: Buffer.from('value') }]]))
  const [first, second] = await Promise.all([
    exportTestSource({ source, directory }),
    exportTestSource({ source, directory }),
  ])
  assert.deepEqual(first, second)
  assert.equal((await checkArtifact(first, directory)).get('name').mode, 0o644)
  await chmod(first.file, 0o644)
  assert.deepEqual(await exportTestSource({ source, directory }), first)
  assert.equal((await lstat(first.file)).mode & 0o222, 0)
  await chmod(first.file, 0o644)
  const corrupted = await readFile(first.file)
  corrupted[512] ^= 0xff
  await writeFile(first.file, corrupted)
  await assert.rejects(exportTestSource({ source, directory }), /Invalid cached archive/)
  assert.deepEqual(await readdir(directory), [path.basename(first.file)])
  assert.deepEqual(await readFile(first.file), corrupted)
  await rm(first.file)
  await mkdir(first.file)
  await assert.rejects(exportTestSource({ source, directory }), /Invalid cached archive/)
  assert.deepEqual(await readdir(directory), [path.basename(first.file)])
})

test('rejects invalid, unsupported, conflicting and inconsistent Git content', async (t) => {
  const root = await scratch(t)
  const directory = path.join(root, 'archives')
  const bytes = Buffer.from('blob')
  const files = new Map([['a', { bytes }]])
  const source = gitSource(files)
  const bad = [
    [{ ...source, skippedNames: 1 }, /unsupported/],
    [{ ...source, unsupported: new Set(['link']) }, /unsupported/],
    [{ ...source, files: new Set(['../bad']) }, /Invalid archive path/],
    [{ ...source, files: new Set(['a', 'a-else', 'a/b']) }, /Conflicting source path/],
    [{ ...source, metadata: () => ({ oid: gitHash(bytes), size: 10, mode: '100644' }) }, /metadata mismatch/],
    [{ ...source, visit: async () => {} }, /Incomplete Git blob batch/],
    [gitSource(new Map([['a', { bytes, hash: gitHash(Buffer.from('else')) }]])), /OID mismatch/],
  ]
  for (const [source, error] of bad) await assert.rejects(exportTestSource({ source, directory }), error)
  assert.deepEqual(await readdir(directory), [])
})

test('cleans a partially streamed source on cancellation', async (t) => {
  const root = await scratch(t)
  const directory = path.join(root, 'archives')
  const controller = new AbortController()
  const bytes = Buffer.from('blob')
  const source = {
    ...gitSource(new Map([['partial', { bytes }]])),
    async visit([name], sink) {
      sink.begin(name, gitHash(bytes), bytes.length)
      sink.data(bytes.subarray(0, 2))
      controller.abort()
      assert.equal(sink.done(), true)
    },
  }
  await assert.rejects(exportTestSource({ source, directory, signal: controller.signal }), {
    name: 'AbortError',
  })
  assert.deepEqual(await readdir(directory), [])
})

async function fixture(t) {
  const root = await scratch(t)
  const installRoot = path.join(root, 'prepared')
  const directory = path.join(root, 'archives')
  const proofs = []
  const packageDir = 'packages/selected'
  const peer = 'packages/peer'
  await mkdir(installRoot)
  async function put(name, contents) {
    const dest = path.join(installRoot, name)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, contents)
    return dest
  }
  async function proof(name, contents, algorithm) {
    await put(name, contents)
    proofs.push({ path: name, oid: gitHash(Buffer.from(contents), algorithm) })
  }
  async function depsLink(name, target, type = 'dir') {
    const dest = path.join(installRoot, name)
    await mkdir(path.dirname(dest), { recursive: true })
    if (windows && type === 'dir') {
      await symlink(path.resolve(path.dirname(dest), target), dest, 'junction')
    } else {
      await symlink(target, dest, type)
    }
  }
  async function vitest(dir, version = '3.2.7', bin = { vitest: './vitest.mjs' }) {
    await put(dir + '/package.json', JSON.stringify({ name: 'vitest', version, bin }))
    await put(dir + '/vitest.mjs', '#!/usr/bin/env node\nthrow Error("This fixture must never execute")\n')
  }
  await proof('package.json', '{"private":true}\n')
  await proof('pnpm-lock.yaml', 'lockfileVersion: 9.0\n')
  await proof(packageDir + '/package.json', '{"name":"selected"}\n', 'sha256')
  await proof(peer + '/package.json', '{"name":"peer"}\n')
  return {
    root,
    installRoot,
    directory,
    packageDir,
    peer,
    put,
    proof,
    depsLink,
    vitest,
    proofs,
    run: (overrides) =>
      importTestDependencies({ installRoot, packageDir, directory, inputs: proofs, ...overrides }),
  }
}

test('captures workspace modules, pnpm layouts, PAX link targets and executable files', async (t) => {
  const f = await fixture(t)
  const direct = f.packageDir + '/node_modules/vitest'
  const stored = 'node_modules/.pnpm/' + longPart + 'vitest/node_modules/vitest'
  await f.vitest('node_modules/vitest', '1.0.0')
  await f.vitest(stored, '3.2.7-beta.0', 'vitest.mjs')
  await f.depsLink(direct, posixRelative(f.packageDir + '/node_modules', stored))
  await f.depsLink(f.packageDir + '/node_modules/peer', '../../peer')
  await f.put(f.peer + '/dirty-source.js', 'working checkout bytes')
  await f.put(f.peer + '/node_modules/dep/index.js', 'package bytes')
  await f.put('packages/unproven/node_modules/never/index.js', 'unselected bytes')
  await f.put('node_modules/.git/config', 'git config')
  await f.put('node_modules/.npmrc', 'private config')
  await f.put('node_modules/vitest/.env.local', 'private data')
  await f.put('node_modules/.modules.yaml', 'storeDir: /home/operator/.pnpm-store')
  await f.put('node_modules/.pnpm/lock.yaml', 'prepared copy')
  await f.put('node_modules/.vite-temp/transpiled-project.mjs', 'working checkout bytes')
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1])
  const native = await f.put('node_modules/native/bin/tool', elf)
  await link(native, path.join(path.dirname(native), 'hardlinked'))
  await f.put('node_modules/.bin/shim', '#!/bin/sh\n')
  if (!windows) await f.depsLink('node_modules/.bin/vitest', '../vitest/vitest.mjs', 'file')

  const artifact = await f.run()
  assert.equal(artifact.packageDir, f.packageDir)
  assert.equal(artifact.vitestVersion, '3.2.7-beta.0')
  assert.equal(artifact.entry, stored + '/vitest.mjs')
  const rows = await checkArtifact(artifact, f.directory)
  assert.equal(rows.get(direct).type, '2')
  assert.equal(rows.get(direct).pax.linkpath, posixRelative(f.packageDir + '/node_modules', stored))
  assert.equal(rows.get(f.packageDir + '/node_modules/peer').link, '../../peer')
  assert.equal(rows.get(f.peer + '/node_modules/dep/index.js').type, '0')
  assert.equal(rows.get('node_modules/native/bin/tool').mode, 0o755)
  assert.equal(rows.get('node_modules/native/bin/tool').sha256, sha256(elf))
  assert.equal(rows.get('node_modules/native/bin/hardlinked').sha256, sha256(elf))
  for (const entry of [
    'node_modules/.modules.yaml',
    'node_modules/.pnpm/lock.yaml',
    'node_modules/.vite-temp',
  ]) {
    assert.ok(!rows.has(entry))
  }
  assert.equal(rows.get('node_modules/.bin/shim').mode, 0o755)
  assert.equal(rows.get(artifact.entry).mode, 0o755)
  assert.ok(
    [...rows.keys()].every(
      (name) => !/dirty-source|unproven|(?:^|\/)(?:\.git|\.npmrc|\.env\.local)(?:\/|$)/.test(name),
    ),
  )
  assert.deepEqual(await f.run(), artifact)

  const shared = path.join(f.root, 'copy.tar')
  await copyFile(artifact.file, shared)
  assert.deepEqual(inspect(shared), rows)
})

function posixRelative(from, to) {
  return path.posix.relative('/snapshot/' + from, '/snapshot/' + to)
}

test('publishes and reuses a dependency archive in a long output directory', async (t) => {
  const f = await fixture(t)
  const directory = path.join(f.root, 'evidence', 'p'.repeat(128), 'a'.repeat(64), 'b'.repeat(64), 'images')
  await mkdir(directory, { recursive: true })
  await f.vitest('node_modules/vitest')
  const result = await f.run({ directory })
  assert.equal(result.file, path.join(await realpath(directory), result.sha256 + '.tar'))
  const archive = await readFile(result.file)
  assert.equal(archive.length, result.bytes)
  assert.equal(sha256(archive), result.sha256)
  assert.deepEqual(await f.run({ directory: path.toNamespacedPath(directory) }), result)
  assert.deepEqual(await readdir(directory), [path.basename(result.file)])
})

test('refuses absent, changed, missing or linked dependency proofs, including a nested lock', async (t) => {
  const f = await fixture(t)
  await f.vitest('node_modules/vitest')
  await f.proof(f.packageDir + '/pnpm-lock.yaml', 'nested lock\n')
  const noLocks = f.proofs.filter((item) => !item.path.endsWith('lock.yaml'))
  await assert.rejects(f.run({ inputs: noLocks }), /missing a lockfile/)
  await f.put(f.packageDir + '/pnpm-lock.yaml', 'changed lock\n')
  await assert.rejects(f.run(), /OID mismatch.*pnpm-lock/)
  await rm(path.join(f.installRoot, f.packageDir, 'pnpm-lock.yaml'))
  await assert.rejects(f.run(), { code: 'ENOENT' })
  await f.put(f.packageDir + '/pnpm-lock.yaml', 'nested lock\n')
  await f.put(f.packageDir + '/package.json', '{"name":"elsewhere"}\n')
  await assert.rejects(f.run(), /OID mismatch.*package.json/)
  assert.deepEqual(await readdir(f.directory), [])
})

test('refuses links outside captured paths and Vitest manifest/bin substitutions', async (t) => {
  const f = await fixture(t)
  await f.vitest('node_modules/vitest', '3.2.7', { vitest: '../another.mjs' })
  await assert.rejects(f.run(), /Invalid Vitest/)
  await f.vitest('node_modules/vitest', 'not-semver')
  await assert.rejects(f.run(), /Invalid Vitest/)
  await f.vitest('node_modules/vitest')
  await mkdir(path.join(f.root, 'outside'))
  const outLink = path.join(f.installRoot, 'node_modules/outside')
  await f.depsLink('node_modules/outside', '../../outside')
  await assert.rejects(f.run(), /escapes/)
  await rm(outLink)
  const localLink = path.join(f.installRoot, 'node_modules/not-a-workspace')
  await f.depsLink('node_modules/not-a-workspace', '../packages')
  await assert.rejects(f.run(), /outside installed modules/)
  await rm(localLink)
  await f.put('node_modules/.pnpm/present/file', 'unchanged content')
  await f.depsLink('node_modules/optional', './.pnpm/absent/node_modules/optional')
  await assert.rejects(f.run(), (error) => {
    assert.equal(
      error.message,
      'Dependency link target is missing or outside captured paths: node_modules/optional -> node_modules/.pnpm/absent',
    )
    assert.ok(!error.message.includes(f.installRoot))
    return true
  })
  await rm(path.join(f.installRoot, 'node_modules/optional'))
  await f.depsLink('node_modules/linked-dir', '../packages/peer')
  await assert.rejects(
    f.run({
      inputs: [
        ...f.proofs,
        {
          path: 'node_modules/linked-dir/package.json',
          oid: f.proofs.at(-1).oid,
        },
      ],
    }),
    /Invalid dependency proof/,
  )
  const redirected = path.join(f.installRoot, 'packages/redirected')
  await f.depsLink('packages/redirected', 'peer')
  await assert.rejects(
    f.run({
      inputs: [
        ...f.proofs,
        {
          path: 'packages/redirected/package.json',
          oid: f.proofs.at(-1).oid,
        },
      ],
    }),
    /Expected a real prepared directory/,
  )
  await rm(redirected)
  if (!windows) {
    await rm(path.join(f.installRoot, 'node_modules/vitest/vitest.mjs'))
    await f.depsLink('node_modules/vitest/vitest.mjs', '../another.mjs', 'file')
    await f.put('node_modules/another.mjs', 'package bytes')
    await assert.rejects(f.run(), /must own regular/)
  }
  assert.deepEqual(await readdir(f.directory), [])
})

test('cleans dependency staging on cancellation and never captures its own output directory', async (t) => {
  const f = await fixture(t)
  await f.vitest('node_modules/vitest')
  for (let i = 0; i < 20; i++) await f.put('node_modules/pkg/' + i, 'bytes')
  await assert.rejects(
    f.run({ directory: path.join(f.installRoot, 'node_modules/cache') }),
    /outside installed/,
  )
  const controller = new AbortController()
  const running = f.run({ signal: controller.signal })
  const rejected = assert.rejects(running, { name: 'AbortError' })
  await whileStaging(f.directory, running, () => controller.abort())
  await rejected
  assert.deepEqual(await readdir(f.directory), [])
})

async function whileStaging(directory, running, action, written = false) {
  let finished = false
  void running.then(
    () => {
      finished = true
    },
    () => {
      finished = true
    },
  )
  while (!finished) {
    const names = await readdir(directory).catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    const stage = names.find((name) => name.startsWith('.test-artifact-'))
    if (
      stage &&
      (!written ||
        (
          await lstat(path.join(directory, stage, 'archive')).catch((error) => {
            if (error.code !== 'ENOENT') throw error
            return { size: 0 }
          })
        ).size > 0)
    ) {
      await action()
      return
    }
    await setImmediate()
  }
  assert.fail('The dependency import finished before the staging operation could be observed')
}

test('refuses a proof file changed after dependency streaming starts', async (t) => {
  const f = await fixture(t)
  await f.vitest('node_modules/vitest')
  await f.put('node_modules/chunk/index.js', Buffer.alloc(12 * 1024 * 1024))
  const running = f.run()
  const rejected = assert.rejects(running, /Prepared dependency path changed: package.json/)
  await whileStaging(f.directory, running, () => f.put('package.json', '{"private":false}\n'), true)
  await rejected
  assert.deepEqual(await readdir(f.directory), [])
})

test('refuses a FIFO without reading it', async (t) => {
  if (windows) {
    t.skip('The Windows fixture cannot create POSIX FIFOs')
    return
  }
  const f = await fixture(t)
  await f.vitest('node_modules/vitest')
  const createFifo = [
    'import errno, os, sys',
    'try:',
    '    os.mkfifo(sys.argv[1])',
    'except OSError as error:',
    '    if error.errno != errno.ENOTSUP:',
    '        raise',
    '    sys.exit(77)',
  ].join('\n')
  const { python, pythonArgs } = python3()
  const result = spawnSync(
    python,
    [...pythonArgs, '-c', createFifo, path.join(f.installRoot, 'node_modules/fifo')],
    { encoding: 'utf8' },
  )
  if (result.status === 77) {
    t.skip('Scratch filesystem does not support FIFOs')
    return
  }
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  await assert.rejects(f.run(), /Unsupported installed entry/)
  assert.deepEqual(await readdir(f.directory), [])
})
