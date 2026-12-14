import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'

// Keep real Git, storage, importer and verifier preflight. A regression must never reach WSL or systemd.
const guard = vi.hoisted(() => {
  const attempts = []
  function gitOnly(child, refused) {
    const check =
      (run) =>
      (file, ...args) => {
        if (!/(?:^|[\\/])git(?:\.exe)?$/i.test(file)) {
          refused.push(file)
          throw Error('Unexpected process in project test preflight')
        }
        return run(file, ...args)
      }
    const commands = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']
    return Object.fromEntries(commands.map((name) => [name, check(child[name])]))
  }
  return { attempts, gitOnly }
})
vi.mock('node:child_process', async (original) => {
  const child = await original()
  const guarded = guard.gitOnly(child, guard.attempts)
  return { ...child, ...guarded, default: { ...child.default, ...guarded } }
})
afterEach(() => expect(guard.attempts.splice(0)).toEqual([]))

const runtime = process.env.IH_AUDIT_GATEWAY
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const npm = { 'package-lock.json': '{"lockfileVersion":3,"packages":{}}\n' }
const manifest = {
  name: 'archive-fixture',
  scripts: { test: 'vitest run' },
  devDependencies: { vitest: '3.2.7' },
}

function inertNode(marker, machine = 62) {
  const bytes = Buffer.alloc(64)
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])
  bytes.writeUInt16LE(2, 16)
  bytes.writeUInt16LE(machine, 18)
  bytes[63] = marker
  return bytes
}

// An inert PE32+ DLL header, with no executable sections.
function windowsBinding() {
  const bytes = Buffer.alloc(512)
  bytes.write('MZ')
  bytes.writeUInt32LE(0x80, 0x3c)
  bytes.write('PE\0\0', 0x80)
  bytes.writeUInt16LE(0x8664, 0x84)
  bytes.writeUInt16LE(240, 0x94)
  bytes.writeUInt16LE(0x2022, 0x96)
  bytes.writeUInt16LE(0x20b, 0x98)
  return bytes
}

const addonName = 'fixture-native'
const win32 = { os: ['win32'], cpu: ['x64'], main: './binding.node' }

async function installAddon(work, fields, files) {
  const dir = path.join(work, 'node_modules', addonName)
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: addonName, version: '1.0.0', ...fields }),
  )
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(dir, name), content)
}

async function fixture(t, locks, { addon, optional = false, files } = {}) {
  const parent = process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir()
  const root = await mkdtemp(path.join(parent, 'neo-project-tests-'))
  const work = path.join(root, 'project')
  const home = path.join(root, 'state')
  const node = path.join(root, 'inert-linux-node')
  let ws, jobs
  t.onTestFinished(async () => {
    try {
      await jobs?.close()
    } finally {
      try {
        await ws?.close()
      } finally {
        vi.unstubAllEnvs()
        await rm(root, { recursive: true, force: true, maxRetries: 3 })
      }
    }
  })
  vi.stubEnv('IH_NEO_TEST_CACHE_DIR', undefined)
  vi.stubEnv('IH_CONFIG_DIR', path.join(root, 'settings'))

  const installed = path.join(work, 'node_modules', 'vitest')
  await mkdir(installed, { recursive: true })
  await writeFile(
    path.join(installed, 'package.json'),
    JSON.stringify({ name: 'vitest', version: '3.2.7', bin: { vitest: './vitest.mjs' } }),
  )
  await writeFile(path.join(installed, 'vitest.mjs'), '// Inert fixture.\n')
  const project = { ...manifest }
  if (addon) {
    project[optional ? 'optionalDependencies' : 'dependencies'] = { [addonName]: '1.0.0' }
    await installAddon(work, addon, files ?? { 'binding.node': windowsBinding() })
  }
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=Neo QA', '-c', 'user.email=fixture@local.invalid', ...args], {
      cwd: work,
      windowsHide: true,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        GIT_CEILING_DIRECTORIES: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
    }).trim()
  git('init', '--quiet', '--template=')
  ws = await localWorkspace(work, { home, runtime })
  const events = []
  jobs = ws.backgroundJobs((job) => events.push(job))
  const tests = ws.projectTests
  await writeFile(node, inertNode(1))
  const selected = await tests.runtime.set(node, 0)

  // Each session pins the HEAD of this disposable fixture. The install stays in the same workspace.
  async function snapshot(id, edits) {
    for (const [name, bytes] of Object.entries(edits)) await writeFile(path.join(work, name), bytes)
    git('add', '--', ...Object.keys(edits))
    git('commit', '--quiet', '-m', id)
    const revision = await withResource(
      await ws.location(id, { propose: true }).writer(false),
      (log) => log.header().proposal.base,
    )
    const target = { revision, packageDir: '.' }
    async function submit(intent, options) {
      const job = await tests.start(id, { ...target, ...intent }, jobs, ws.load.signal, options)
      return jobs.join(id, job.id)
    }
    return {
      revision,
      list: () => tests.list(id, target),
      prepare: (operationId) => submit({ operationId, installRoot: work }, { prepare: true }),
      run: (dependencyId, operationId = 'verify', options) =>
        submit({ operationId, script: 'test', dependencyId }, options),
    }
  }

  const base = await snapshot('base', {
    'package.json': JSON.stringify(project),
    ...locks,
    'index.js': 'export default 1\n',
  })
  const imported = await base.prepare('first')
  expect(imported).toMatchObject({
    status: 'completed',
    result: { revision: base.revision, dependency: { vitestVersion: '3.2.7', packageDir: '.' } },
  })
  const { dependency, inputFingerprint } = imported.result
  const catalog = await base.list()
  expect(catalog.inputFingerprint).toBe(inputFingerprint)
  expect(catalog.dependencies.map((d) => d.id)).toEqual([dependency.id])
  expect(events.every((e) => e.kind === 'prepare_test_dependencies')).toBe(true)
  return { base, snapshot, dependency, inputFingerprint, node, selected, tests, jobs, work, home, events }
}

const platformFailure = {
  kind: 'verify_project_tests',
  status: 'incomplete',
  code: 'TEST_DEPENDENCY_PLATFORM_MISMATCH',
  result: { launched: false, stage: 'setup' },
}

function compatibility(catalog, ...records) {
  expect(catalog.dependencies).toHaveLength(records.length)
  expect(catalog.dependencies).toEqual(expect.arrayContaining(records))
  expect(catalog.compatibility).toBeInstanceOf(Array)
  expect(catalog.compatibility.map((c) => c.dependencyId).sort()).toEqual(records.map((r) => r.id).sort())
  return records.map((r) => catalog.compatibility.find((c) => c.dependencyId === r.id))
}

function conflict(field) {
  return {
    state: 'incompatible',
    conflicts: expect.arrayContaining([expect.objectContaining({ name: addonName, field })]),
  }
}

async function archivePath(f) {
  const entries = await readdir(f.home, { recursive: true })
  const files = entries.filter((name) => path.basename(name) === f.dependency.id + '.tar')
  expect(files).toHaveLength(1)
  return path.join(f.home, files[0])
}

async function projectCli(f, command, ...args) {
  const { spawnSync } = await vi.importActual('node:child_process')
  // The CLI is a fresh Node process, so apply the same Git-only guard before it imports the verifier.
  const preload = [
    "import child from 'node:child_process'",
    "import { syncBuiltinESMExports } from 'node:module'",
    'const refused = []',
    'Object.assign(child, (' + guard.gitOnly.toString() + ')(child, refused))',
    'syncBuiltinESMExports()',
    "process.on('exit', () => {",
    '  if (refused.length) {',
    "    console.error('Blocked an unexpected process during CLI preflight', refused)",
    '    process.exitCode = 99',
    '  }',
    '})',
  ].join('\n')
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'data:text/javascript,' + encodeURIComponent(preload),
      fileURLToPath(new URL('../../apps/cli/src/cli.mjs', import.meta.url)),
      'test',
      command,
      '--json',
      '--workspace',
      f.work,
      '--session',
      'base',
      ...args,
    ],
    {
      cwd: f.work,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        HOME: f.home,
        IH_CONFIG_DIR: process.env.IH_CONFIG_DIR,
        IH_NEO_RUNTIME: runtime,
        IH_NEO_HOME: f.home,
      },
      windowsHide: true,
      encoding: 'utf8',
      timeout: 20000,
    },
  )
  if (result.error) throw result.error
  return result
}

async function runCli(f) {
  const result = await projectCli(
    f,
    'run',
    '--revision',
    f.base.revision,
    '--package',
    '.',
    '--script',
    'test',
    '--dependencies',
    f.dependency.id,
    '--operation-id',
    'cli-platform',
  )
  expect(result.status, result.stderr).toBe(1)
  expect(result.stdout, result.stderr).not.toBe('')
  return JSON.parse(result.stdout)
}

describe.skipIf(!runtime)('project test dependency compatibility', () => {
  for (const [file, initial, changed] of [
    ['bun.lock', '{"lockfileVersion":1,"packages":{}}\n', '{"lockfileVersion":2,"packages":{}}\n'],
    ['bun.lockb', Buffer.from([0x62, 0, 1, 0xff]), Buffer.from([0x62, 0, 2, 0xff])],
  ]) {
    for (const mixed of [false, true]) {
      it(
        'rejects stale dependencies when only ' + file + ' changes ' + (mixed ? 'beside npm' : 'alone'),
        async (t) => {
          const f = await fixture(t, { ...(mixed && npm), [file]: initial })
          const next = await f.snapshot('changed', { [file]: changed })
          expect(next.revision).not.toBe(f.base.revision)
          // Leave the physical install at the old lock while querying the new Git snapshot.
          await writeFile(path.join(f.work, file), initial)
          const catalog = await next.list()
          expect(catalog.inputFingerprint).not.toBe(f.inputFingerprint)
          expect(catalog.dependencies).toEqual([])
          expect(await next.run(f.dependency.id)).toMatchObject({
            status: 'incomplete',
            code: 'TEST_DEPENDENCIES_REQUIRED',
            result: { launched: false, stage: 'setup' },
          })
          expect(await next.prepare('wrong-lock')).toMatchObject({
            status: 'failed',
            result: { launched: false, message: expect.stringContaining(file) },
          })
          expect((await next.list()).dependencies).toEqual([])
          expect((await f.base.list()).dependencies.map((d) => d.id)).toEqual([f.dependency.id])
        },
        30000,
      )
    }
  }

  it('reuses one content-addressed archive on reimport and after a code-only change', async (t) => {
    const f = await fixture(t, npm)
    const again = await f.base.prepare('second')
    expect(again).toMatchObject({
      status: 'completed',
      result: { inputFingerprint: f.inputFingerprint, dependency: { id: f.dependency.id } },
    })
    const code = await f.snapshot('code', { 'index.js': 'export default 2\n' })
    expect(code.revision).not.toBe(f.base.revision)
    const catalog = await code.list()
    expect(catalog.inputFingerprint).toBe(f.inputFingerprint)
    expect(catalog.dependencies.map((d) => d.id)).toEqual([f.dependency.id])
    const archives = (await readdir(f.home, { recursive: true })).filter((name) => name.endsWith('.tar'))
    expect(archives).toHaveLength(1)
    const bytes = await readFile(path.join(f.home, archives[0]))
    expect(bytes.length).toBe(f.dependency.bytes)
    expect(sha256(bytes)).toBe(f.dependency.id)
  }, 30000)

  it('pins the selected bytes and prevents replay of an operation under a different runtime', async (t) => {
    const f = await fixture(t, npm)
    expect(f.selected.sha256).toBe(sha256(inertNode(1)))
    await writeFile(f.node, inertNode(2))
    const original = await f.base.run(f.dependency.id)
    expect(original).toMatchObject({
      status: 'incomplete',
      code: 'VERIFY_RUNTIME_CHANGED',
      result: { launched: false, stage: 'setup' },
    })
    expect((await f.base.run(f.dependency.id)).receipt).toEqual(original.receipt)
    const current = await f.tests.runtime.set(f.node, f.selected.revision)
    expect(current.sha256).toBe(sha256(inertNode(2)))
    await expect(f.base.run(f.dependency.id)).rejects.toMatchObject({ code: 'JOB_IDENTITY_MISMATCH' })
    expect((await f.jobs.get('base', original.id, true)).receipt).toEqual(original.receipt)
  }, 30000)

  it('keeps the required win32 addon evidence on its own archive after a multi-platform import', async (t) => {
    const f = await fixture(t, npm, { addon: win32 })
    const file = await archivePath(f)
    const original = await readFile(file)
    expect(original.includes(windowsBinding())).toBe(true)
    expect(sha256(original)).toBe(f.dependency.id)

    // This JS loader can choose from multiple builds. The old PE is still present off the entry path.
    await installAddon(
      f.work,
      { os: ['win32', 'linux'], cpu: ['x64', 'arm64'], main: './loader.js' },
      { 'loader.js': 'module.exports = {}\n', 'linux.node': inertNode(3) },
    )
    const other = await f.base.prepare('multi')
    expect(other).toMatchObject({ status: 'completed', result: { inputFingerprint: f.inputFingerprint } })
    const second = other.result.dependency
    expect(second.id).not.toBe(f.dependency.id)
    const [required, multi] = compatibility(await f.base.list(), f.dependency, second)
    expect(required).toMatchObject(conflict('os'))
    expect(['unverified', 'no-known-conflict']).toContain(multi.state)
    expect(multi.conflicts).toEqual([])

    expect(await f.base.run(f.dependency.id)).toMatchObject(platformFailure)
    expect(await readFile(file)).toEqual(original)
    expect(compatibility(await f.base.list(), f.dependency, second)).toEqual([required, multi])
  }, 30000)

  it('returns the setup rejection through the CLI and keeps its receipt readable by the host', async (t) => {
    const f = await fixture(t, npm, { addon: win32 })
    const job = await runCli(f)
    expect(job).toMatchObject({
      ...platformFailure,
      operationId: 'cli-platform',
      dependencyId: f.dependency.id,
    })
    expect(await f.jobs.get('base', job.id, true)).toMatchObject({ ...platformFailure, receipt: job.receipt })
    expect(compatibility(await f.base.list(), f.dependency)[0]).toMatchObject(conflict('os'))
  }, 30000)

  it('rejects an OS exclusion on a required JS package without running its install script', async (t) => {
    const f = await fixture(t, npm, {
      addon: { os: ['!linux'], main: './index.js', scripts: { install: 'node index.js' } },
      files: { 'index.js': "throw Error('fixture must not run')\n" },
    })
    expect(await f.base.run(f.dependency.id)).toMatchObject(platformFailure)
    expect(compatibility(await f.base.list(), f.dependency)[0]).toMatchObject(conflict('os'))
  }, 30000)

  it('refuses a sole required PE entry even without a declared OS restriction', async (t) => {
    const f = await fixture(t, npm, { addon: { main: './binding.node' } })
    expect(compatibility(await f.base.list(), f.dependency)[0]).toMatchObject(conflict('binary'))
    expect(await f.base.run(f.dependency.id)).toMatchObject(platformFailure)
  }, 30000)

  it('does not treat an optional win32 addon as a required binary or a verified pass', async (t) => {
    const f = await fixture(t, npm, { addon: win32, optional: true })
    expect((await readFile(await archivePath(f))).includes(windowsBinding())).toBe(true)
    const [optional] = compatibility(await f.base.list(), f.dependency)
    expect(['unverified', 'no-known-conflict']).toContain(optional.state)
    expect(optional.conflicts).toEqual([])
  }, 30000)

  it('leaves an unrecognized native entry unverified without a spurious platform conflict', async (t) => {
    const f = await fixture(t, npm, {
      addon: { main: './binding.node' },
      files: { 'binding.node': Buffer.alloc(128, 0x41) },
    })
    expect(compatibility(await f.base.list(), f.dependency)[0]).toMatchObject({
      state: 'unverified',
      conflicts: [],
    })
  }, 30000)

  it('rechecks CPU on the same commit and replays only the original runtime and distribution', async (t) => {
    const f = await fixture(t, npm, {
      addon: { os: ['linux'], cpu: ['x64'], main: './index.js' },
      files: { 'index.js': 'module.exports = {}\n' },
    })
    const current = async () => {
      const catalog = await f.base.list()
      expect(catalog.revision).toBe(f.base.revision)
      expect(catalog.inputFingerprint).toBe(f.inputFingerprint)
      return compatibility(catalog, f.dependency)[0]
    }
    const x64 = await current()
    expect(x64).toMatchObject({ state: 'no-known-conflict', conflicts: [] })
    await writeFile(f.node, inertNode(1, 183))
    const arm = await f.tests.runtime.set(f.node, f.selected.revision)
    expect(arm.sha256).not.toBe(f.selected.sha256)
    expect(await current()).toMatchObject(conflict('cpu'))

    const run = (distribution = 'Ubuntu') => f.base.run(f.dependency.id, 'same-operation', { distribution })
    const first = await run()
    expect(first).toMatchObject(platformFailure)
    expect(first.receipt.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(f.events.some((event) => event.id === first.id)).toBe(true)
    const count = f.events.length
    expect(await run()).toMatchObject({ id: first.id, receipt: first.receipt, ...platformFailure })
    await expect(run('Debian')).rejects.toMatchObject({ code: 'JOB_IDENTITY_MISMATCH' })

    await writeFile(f.node, inertNode(1))
    const restored = await f.tests.runtime.set(f.node, arm.revision)
    expect(restored.sha256).toBe(f.selected.sha256)
    expect(await current()).toMatchObject({ state: 'no-known-conflict', conflicts: [] })
    await expect(run()).rejects.toMatchObject({ code: 'JOB_IDENTITY_MISMATCH' })
    expect(f.events).toHaveLength(count)
    expect(await f.jobs.get('base', first.id, true)).toMatchObject({
      receipt: first.receipt,
      ...platformFailure,
    })
  }, 30000)

  it('rejects a stale runtimeKey before creating a job after a CLI runtime switch', async (t) => {
    const f = await fixture(t, npm, { addon: win32 })
    vi.stubEnv('IH_NEO_WSL_DISTRO', 'Ubuntu')
    const first = await f.base.list()
    expect(first.runtimeKey).toMatch(/\S/)
    const intent = {
      operationId: 'catalog-selection',
      revision: first.revision,
      packageDir: first.packageDir,
      script: 'test',
      dependencyId: f.dependency.id,
    }
    const submit = (runtimeKey, distribution = 'Ubuntu') =>
      f.tests.start('base', { ...intent, runtimeKey }, f.jobs, undefined, { distribution })
    const before = await f.jobs.list('base')
    const count = f.events.length
    const alternate = path.join(path.dirname(f.node), 'other-linux-node')
    await writeFile(alternate, inertNode(2))
    const cli = await projectCli(f, 'runtime', '--set', alternate)
    expect(cli.status, cli.stderr).toBe(0)
    const selected = JSON.parse(cli.stdout)
    expect(selected.sha256).toBe(sha256(inertNode(2)))
    expect(selected.sha256).not.toBe(f.selected.sha256)

    await expect(submit(first.runtimeKey)).rejects.toMatchObject({ code: 'TEST_RUNTIME_REVISION_CHANGED' })
    const current = await f.base.list()
    expect(current.dependencies).toEqual(first.dependencies)
    expect(current.runtimeKey).toMatch(/\S/)
    expect(current.runtimeKey).not.toBe(first.runtimeKey)
    await expect(submit(current.runtimeKey, 'Debian')).rejects.toMatchObject({
      code: 'TEST_RUNTIME_REVISION_CHANGED',
    })
    expect(f.events).toHaveLength(count)
    expect(await f.jobs.list('base')).toEqual(before)

    // The same operation remains available. A known OS conflict stops the accepted job before launch.
    const accepted = await submit(current.runtimeKey)
    expect(await f.jobs.join('base', accepted.id)).toMatchObject({
      ...platformFailure,
      runtimeSha256: selected.sha256,
      requestDigest: sha256(
        JSON.stringify(['run', first.revision, '.', 'test', f.dependency.id, null, null, 'Ubuntu']),
      ),
    })
  }, 30000)

  it('rejects a stale runtimeKey when only the launch override bytes change', async (t) => {
    const f = await fixture(t, npm, { addon: win32 })
    const target = { revision: f.base.revision, packageDir: '.' }
    const list = () => f.tests.list('base', target, undefined, f.node)
    const { runtimeKey } = await list()
    expect(runtimeKey).toMatch(/\S/)
    const before = await f.jobs.list('base')
    const count = f.events.length
    await writeFile(f.node, inertNode(2))
    const intent = {
      ...target,
      runtimeKey,
      operationId: 'override',
      script: 'test',
      dependencyId: f.dependency.id,
    }
    await expect(f.tests.start('base', intent, f.jobs, undefined, { node: f.node })).rejects.toMatchObject({
      code: 'TEST_RUNTIME_REVISION_CHANGED',
    })
    expect(f.events).toHaveLength(count)
    expect(await f.jobs.list('base')).toEqual(before)
    expect((await f.tests.runtime.status()).revision).toBe(f.selected.revision)
    const fresh = await list()
    expect(fresh.runtimeKey).toMatch(/\S/)
    expect(fresh.runtimeKey).not.toBe(runtimeKey)
    expect(fresh.dependencies).toEqual([f.dependency])
  }, 30000)

  it('reports a changed pinned runtime before the known win32 conflict', async (t) => {
    const f = await fixture(t, npm, { addon: win32 })
    await writeFile(f.node, inertNode(2))
    expect(await f.base.run(f.dependency.id)).toMatchObject({
      status: 'incomplete',
      code: 'VERIFY_RUNTIME_CHANGED',
      result: { launched: false, stage: 'setup' },
    })
  }, 30000)

  it('rejects a same-size archive edit before trusting its win32 evidence', async (t) => {
    const f = await fixture(t, npm, { addon: win32 })
    const file = await archivePath(f)
    const bytes = await readFile(file)
    expect(sha256(bytes)).toBe(f.dependency.id)
    const offset = bytes.indexOf('Inert fixture')
    expect(offset).toBeGreaterThan(0)
    bytes[offset] ^= 1
    await chmod(file, 0o600)
    await writeFile(file, bytes)
    await chmod(file, 0o444)
    expect(bytes.length).toBe(f.dependency.bytes)
    expect(sha256(bytes)).not.toBe(f.dependency.id)
    expect(await f.base.run(f.dependency.id)).toMatchObject({
      status: 'incomplete',
      code: expect.stringMatching(/^(?:VERIFY_ARCHIVE|TEST_DEPENDENCY)_(?:CHANGED|UNAVAILABLE)$/),
      result: { launched: false, stage: 'setup' },
    })
  }, 30000)
})
