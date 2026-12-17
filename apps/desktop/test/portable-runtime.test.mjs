import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, writeFile, symlink, access, cp } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { copyRuntime } from '../scripts/portable-runtime.mjs'
import {
  includeModuleFile,
  makePortable,
  stageNodeModule,
  verifyStagedLock,
  workerExternalModules,
} from '../scripts/portable.mjs'

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))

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

it('stages installed optional dependencies beside their parent and skips only missing optional packages', async () => {
  const f = await fixture()
  const owner = path.join(f.root, 'owner')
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
  const modules = path.join(f.root, 'staged', 'node_modules')
  await stageNodeModule(owner, 'parent', modules)
  await access(path.join(modules, 'parent', 'package.json'))
  await access(path.join(modules, 'parent', 'node_modules', 'required', 'package.json'))
  await access(path.join(modules, 'native-opt', 'package.json'))
  await expect(access(path.join(modules, 'absent-opt'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(access(path.join(modules, 'parent', 'node_modules', 'native-opt'))).rejects.toMatchObject({
    code: 'ENOENT',
  })

  const blockedModules = path.join(f.root, 'blocked', 'node_modules')
  await mkdir(path.join(blockedModules, 'native-opt'), { recursive: true })
  await writeFile(path.join(blockedModules, 'native-opt', 'existing'), 'fixture')
  await expect(stageNodeModule(owner, 'parent', blockedModules)).rejects.toThrow()
})

it.skipIf(process.platform !== 'win32' || process.arch !== 'x64')(
  'stages koffi with its installed native package and acquires Neo fs-lock from staged application/src',
  async () => {
    const root = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-portable-fs-lock-'),
    )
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
async function fixture() {
  const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-bundle-'))
  const source = path.join(root, 'source'),
    target = path.join(root, 'out')
  await manifest(path.join(source, 'cli'), { name: '@i-harness/original-cli', version: '1.0.0' })
  return { root, source, target, pkg: (name) => path.join(source, 'node_modules', name) }
}
it('rejects a flattened dependency that conflicts with a second caller’s exact version', async () => {
  const f = await fixture()
  await manifest(f.pkg('@i-harness/entry'), {
    name: '@i-harness/entry',
    version: '1.0.0',
    dependencies: { first: '1', second: '1' },
  })
  await manifest(f.pkg('first'), { name: 'first', version: '1', dependencies: { shared: '3.1.0' } })
  await manifest(f.pkg('second'), { name: 'second', version: '1', dependencies: { shared: '3.2.0' } })
  await manifest(f.pkg('shared'), { name: 'shared', version: '3.1.0' })
  await expect(copyRuntime(f.source, f.target, ['entry'])).rejects.toThrow('shared requires 3.2.0')
  await manifest(path.join(f.pkg('second'), 'node_modules', 'shared'), { name: 'shared', version: '3.2.0' })
  const copied = await copyRuntime(f.source, f.target, ['entry'])
  expect(
    copied
      .filter((pkg) => pkg.name === 'shared')
      .map((pkg) => pkg.version)
      .sort(),
  ).toEqual(['3.1.0', '3.2.0'])
})

it('preserves the real dependency layout, subpaths and required peers while leaving unrelated packages outside the portable', async () => {
  const f = await fixture(),
    entry = f.pkg('@i-harness/entry')
  await manifest(
    entry,
    {
      name: '@i-harness/entry',
      version: '1',
      exports: { './select': './index.js' },
      dependencies: { x: '2', a: '1' },
      optionalDependencies: { absent: '1' },
      peerDependencies: { peer: '1' },
    },
    "import {value as nested} from 'x';import {value as other} from 'a';import {value as peer} from 'peer'; export const value=[nested,other,peer]",
  )
  await manifest(path.join(entry, 'node_modules', 'x'), { name: 'x', version: '2' }, 'export const value=2')
  await manifest(f.pkg('a'), { name: 'a', version: '1', dependencies: { x: '1' } }, "export {value} from 'x'")
  await manifest(f.pkg('x'), { name: 'x', version: '1' })
  await manifest(f.pkg('peer'), { name: 'peer', version: '3' }, 'export const value=3')
  await manifest(f.pkg('unused'), { name: 'unused', version: '1' })
  const closure = await copyRuntime(f.source, f.target, ['entry/select'])
  expect(closure.map((p) => p.name).sort()).toEqual(['@i-harness/entry', 'a', 'peer', 'x', 'x'])
  const req = createRequire(path.join(f.target, 'cli', 'package.json'))
  const selected = await import(/* @vite-ignore */ pathToFileURL(req.resolve('@i-harness/entry/select')).href)
  expect(selected.value).toEqual([2, 1, 3])
  await expect(access(path.join(f.target, 'node_modules', 'unused'))).rejects.toMatchObject({
    code: 'ENOENT',
  })
})
it('keeps the production entry and omits first-party QA material from a runtime package', async () => {
  const f = await fixture(),
    dir = f.pkg('@i-harness/entry')
  await manifest(dir, { name: '@i-harness/entry', version: '1' })
  await mkdir(path.join(dir, 'fixtures'))
  await writeFile(path.join(dir, 'fixtures', 'sample.txt'), 'Neo packaging control')
  await writeFile(path.join(dir, 'reader.test.js'), '// Neo packaging control')
  await copyRuntime(f.source, f.target, ['entry'])
  const target = path.join(f.target, 'node_modules', '@i-harness', 'entry')
  expect(await readFile(path.join(target, 'index.js'), 'utf8')).toContain('export')
  await expect(access(path.join(target, 'fixtures'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(access(path.join(target, 'reader.test.js'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('fails explicitly on a missing required package or an uncontained link', async () => {
  const f = await fixture(),
    entry = f.pkg('@i-harness/entry')
  await manifest(entry, { name: '@i-harness/entry', version: '1', dependencies: { missing: '1' } })
  await expect(copyRuntime(f.source, f.target, ['entry'])).rejects.toThrow(
    'Required runtime dependency is missing',
  )
  const outside = path.join(f.root, 'outside')
  await manifest(outside, { name: 'missing', version: '1' })
  await symlink(outside, f.pkg('missing'), process.platform === 'win32' ? 'junction' : 'dir')
  await expect(copyRuntime(f.source, f.target, ['entry'])).rejects.toThrow('not physically contained')
})
it.skipIf(process.platform !== 'win32' || !process.env.IH_AUDIT_GATEWAY)(
  'preserves an existing destination and refuses a build inside its input runtime',
  async () => {
    const dir = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-existing-portable-'),
    )
    const keep = path.join(dir, 'local.txt')
    await writeFile(keep, 'existing')
    await expect(makePortable({ out: dir, runtime: process.env.IH_AUDIT_GATEWAY })).rejects.toThrow(
      'already exists',
    )
    expect(await readFile(keep, 'utf8')).toBe('existing')
    await expect(
      makePortable({
        out: path.join(process.env.IH_AUDIT_GATEWAY, 'unused-output'),
        runtime: process.env.IH_AUDIT_GATEWAY,
      }),
    ).rejects.toThrow('outside the input')
  },
)
