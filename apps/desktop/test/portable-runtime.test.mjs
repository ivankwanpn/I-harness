import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, writeFile, access, cp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import {
  includeModuleFile,
  makePortable,
  nodeLicense,
  portableCliEntry,
  portableManifest,
  stageNodeModule,
  verifyStagedLock,
  workerExternalModules,
} from '../scripts/portable.mjs'

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const evidenceRoot = process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir()

it('omits local launchers and DPAPI tests from the desktop release while retaining module entries', () => {
  const keep = (name, file) => includeModuleFile(name, path.normalize(file))
  expect(keep('@primno/dpapi', 'test')).toBe(false)
  expect(keep('@primno/dpapi', 'test/dpapi.spec.ts')).toBe(false)
  expect(keep('@primno/dpapi', 'dist/index.js')).toBe(true)
  expect(keep('@primno/dpapi', 'prebuilds/win32-x64/@primno+dpapi.node')).toBe(true)
  expect(keep('node-gyp-build', 'build-test.js')).toBe(true)
  expect(keep('yaml', 'node_modules/.bin/yaml.CMD')).toBe(false)
  expect(keep('typescript', 'node_modules/.bin')).toBe(false)
  expect(keep('typescript', 'node_modules/.bin/tsc.CMD')).toBe(false)
  expect(keep('typescript', 'node_modules/.bin/tsserver.ps1')).toBe(false)
  expect(keep('typescript', 'bin/tsc')).toBe(true)
  expect(keep('typescript', 'lib/typescript.js')).toBe(true)
  expect(keep('typescript', 'lib/lib.d.ts')).toBe(true)
})

it('keeps the Neo worker externals staged and generates a plain CLI launcher without legacy runtime env', async () => {
  expect([...workerExternalModules]).toEqual([
    'node-pty',
    '@primno/dpapi',
    '@ih-neo/typescript-check',
    'yaml',
    'vscode-languageserver-protocol',
    'koffi',
  ])
  expect(portableCliEntry).toBe("await import('./src/cli-engine.mjs')\n")
  expect(portableCliEntry).not.toMatch(/IH_NEO_RUNTIME|gateway|@i-harness\//i)
  const script = await readFile(new URL('../scripts/portable.mjs', import.meta.url), 'utf8')
  expect(script).not.toMatch(/copyRuntime|@i-harness\/|portable-runtime\.mjs/)
  expect(script).not.toMatch(/process\.env\.IH_NEO_RUNTIME|IH_NEO_RUNTIME\s*=/)
  expect(script).not.toContain("new URL('../gateway/'")
  await expect(access(new URL('../scripts/portable-runtime.mjs', import.meta.url))).rejects.toMatchObject({
    code: 'ENOENT',
  })
})

it('records a Neo portable receipt with no runtime entries, dependencies or gateway bytes', () => {
  const files = [
    { path: 'I-Harness.exe', bytes: 120, sha256: 'a'.repeat(64) },
    { path: 'resources/app/cli.mjs', bytes: 44, sha256: 'b'.repeat(64) },
  ]
  const input = {
    version: '0.2.0',
    source: { commit: 'abc', dirty: false, version: '0.2.0' },
    node: { version: '24.22.3', platform: 'win32', arch: 'x64' },
    electron: '44.11.5',
    rendererPackages: 2,
    workerPackages: 3,
    payloadSha256: 'c'.repeat(64),
    files,
  }
  const manifest = portableManifest(input)
  expect(manifest).toEqual({
    format: 1,
    version: '0.2.0',
    source: input.source,
    node: input.node,
    electron: '44.11.5',
    runtimeEntries: [],
    dependencies: [],
    rendererPackages: 2,
    workerPackages: 3,
    payloadSha256: 'c'.repeat(64),
    bytes: 164,
    runtimeBytes: 0,
    files,
  })
  expect(manifest.files.some((file) => file.path.startsWith('resources/gateway/'))).toBe(false)
  expect(manifest.runtimeBytes).toBe(0)
  expect(manifest.dependencies).toEqual([])
})

it('finds Node LICENSE beside node.exe or in the parent of the bundled bin directory', async () => {
  const root = await mkdtemp(path.join(evidenceRoot, 'neo-node-license-'))
  const flat = path.join(root, 'flat')
  await mkdir(flat, { recursive: true })
  await writeFile(path.join(flat, 'node.exe'), '')
  await writeFile(path.join(flat, 'LICENSE'), 'flat license')
  expect(await nodeLicense(path.join(flat, 'node.exe'))).toBe(path.join(flat, 'LICENSE'))

  const bundled = path.join(root, 'node')
  await mkdir(path.join(bundled, 'bin'), { recursive: true })
  await writeFile(path.join(bundled, 'bin', 'node.exe'), '')
  await writeFile(path.join(bundled, 'LICENSE'), 'bundled license')
  expect(await nodeLicense(path.join(bundled, 'bin', 'node.exe'))).toBe(path.join(bundled, 'LICENSE'))

  const missing = path.join(root, 'missing', 'node.exe')
  await mkdir(path.dirname(missing), { recursive: true })
  await writeFile(missing, '')
  await expect(nodeLicense(missing)).rejects.toThrow('needs its LICENSE')
  expect(await readFile(new URL('../scripts/portable.mjs', import.meta.url), 'utf8')).toContain(
    "path.join(repo, 'packages/computer-use/LICENSE-DSH')",
  )
})

it('stages installed optional dependencies beside their parent and skips only missing optional packages', async () => {
  const root = await mkdtemp(path.join(evidenceRoot, 'neo-portable-optional-'))
  const owner = path.join(root, 'owner')
  await mkdir(owner, { recursive: true })
  await writeFile(path.join(owner, 'package.json'), JSON.stringify({ name: 'owner', version: '1.0.0' }))
  const pkg = (name) => path.join(owner, 'node_modules', name)
  await manifest(pkg('parent'), {
    name: 'parent',
    version: '1.0.0',
    dependencies: { required: '1' },
    optionalDependencies: { 'native-opt': '1', 'absent-opt': '1' },
  })
  await manifest(pkg('parent/node_modules/required'), { name: 'required', version: '1.0.0' })
  await manifest(pkg('native-opt'), { name: 'native-opt', version: '1.0.0' })
  const modules = path.join(root, 'staged', 'node_modules')
  await stageNodeModule(owner, 'parent', modules)
  await access(path.join(modules, 'parent', 'package.json'))
  await access(path.join(modules, 'parent', 'node_modules', 'required', 'package.json'))
  await access(path.join(modules, 'native-opt', 'package.json'))
  await expect(access(path.join(modules, 'absent-opt'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(access(path.join(modules, 'parent', 'node_modules', 'native-opt'))).rejects.toMatchObject({
    code: 'ENOENT',
  })

  const blockedModules = path.join(root, 'blocked', 'node_modules')
  await mkdir(path.join(blockedModules, 'native-opt'), { recursive: true })
  await writeFile(path.join(blockedModules, 'native-opt', 'existing'), 'fixture')
  await expect(stageNodeModule(owner, 'parent', blockedModules)).rejects.toThrow()
})

it.skipIf(process.platform !== 'win32' || process.arch !== 'x64')(
  'stages koffi with its installed native package and acquires Neo fs-lock from staged application/src',
  async () => {
    const root = await mkdtemp(path.join(evidenceRoot, 'neo-portable-fs-lock-'))
    const application = path.join(root, 'resources', 'app')
    const src = path.join(application, 'src')
    const modules = path.join(application, 'node_modules')
    await mkdir(src, { recursive: true })
    await stageNodeModule(path.join(repoRoot, 'packages/fs-lock'), 'koffi', modules)
    await access(path.join(modules, 'koffi', 'package.json'))
    await access(path.join(modules, '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node'))
    expect(await readdir(path.join(modules, '@koromix'))).toEqual(['koffi-win32-x64'])
    await expect(access(path.join(modules, 'koffi', 'node_modules'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(workerExternalModules).toContain('koffi')

    await writeFile(path.join(src, 'worker.mjs'), 'export {}\n')
    const staged = await verifyStagedLock(process.execPath, application)
    expect(staged.version).toBe('3.1.6')
    expect(staged.nativePackage).toContain(path.join('@koromix', 'koffi-win32-x64'))

    await cp(path.join(repoRoot, 'packages/fs-lock/src'), path.join(src, 'neo-fs-lock'), {
      recursive: true,
    })
    const check = path.join(src, 'lock-check.mjs')
    await writeFile(
      check,
      [
        "import { createRequire } from 'node:module'",
        "import { acquireSessionLock, lockPathFor, SessionLockConflictError } from './neo-fs-lock/index.ts'",
        'const require = createRequire(import.meta.url)',
        "const koffi = require('koffi')",
        "if (typeof koffi.load !== 'function') throw new Error('staged koffi unavailable')",
        "const lockPath = lockPathFor(process.cwd(), 'portable-regression')",
        'const owner = await acquireSessionLock({ lockPath })',
        "if (!owner.held) throw new Error('staged lock not held')",
        'const conflict = await acquireSessionLock({ lockPath, deadlineMs: 30, retryMs: 5, retryMaxMs: 10 }).then(() => null, (error) => error)',
        "if (!(conflict instanceof SessionLockConflictError)) throw new Error('staged lock did not conflict')",
        'await owner.release()',
        "if (owner.held) throw new Error('staged lock stayed held')",
        "console.log(JSON.stringify({ ok: true, lockPath, koffi: require.resolve('koffi') }))",
        '',
      ].join('\n'),
    )
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--no-experimental-sqlite', check],
      { cwd: src, windowsHide: true, timeout: 30000 },
    )
    expect(JSON.parse(stdout.trim())).toMatchObject({ ok: true })
  },
  30000,
)

async function manifest(where, data, content = 'export const value=1') {
  await mkdir(where, { recursive: true })
  await writeFile(
    path.join(where, 'package.json'),
    JSON.stringify({ type: 'module', main: 'index.js', ...data }),
  )
  await writeFile(path.join(where, 'index.js'), content)
}

it.skipIf(process.platform !== 'win32' || process.arch !== 'x64')(
  'preserves an existing destination and refuses output inside the bundled Electron or notices',
  async () => {
    const dir = await mkdtemp(path.join(evidenceRoot, 'neo-existing-portable-'))
    const keep = path.join(dir, 'local.txt')
    await writeFile(keep, 'existing')
    await expect(makePortable({ out: dir })).rejects.toThrow('already exists')
    await expect(
      makePortable({ out: dir, runtime: path.join(dir, 'absent-legacy-gateway') }),
    ).rejects.toThrow('already exists')
    expect(await readFile(keep, 'utf8')).toBe('existing')
    const electron = await realpath(createRequire(import.meta.url)('electron'))
    await expect(
      makePortable({ out: path.join(path.dirname(electron), 'ih-neo-unused-output') }),
    ).rejects.toThrow('outside the input')
    await expect(
      makePortable({
        out: path.join(repoRoot, 'baseline/packages/desktop/licenses/unused-output'),
        node: process.execPath,
      }),
    ).rejects.toThrow('outside the input')
  },
)
