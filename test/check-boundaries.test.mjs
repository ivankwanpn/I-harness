import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { checkBoundaries } from '../scripts/check-boundaries.mjs'

let root
const repoRoot = fileURLToPath(new URL('../', import.meta.url))
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-neo-boundaries-')) })
afterEach(() => {
  if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('ih-neo-boundaries-')) throw Error('Unexpected test directory')
  fs.rmSync(root, { recursive: true, force: true })
})

function pkg(dir, code, deps = {}, extra = {}) {
  const p = path.join(root, dir)
  fs.mkdirSync(path.join(p, 'src'), { recursive: true })
  const manifest = { name: '@ih-neo/' + path.basename(dir), exports: { '.': './src/index.ts' }, dependencies: deps, ...extra }
  fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify(manifest))
  fs.writeFileSync(path.join(p, 'src', 'index.ts'), code)
}

it('allows the host to connect public adapters to the same core port', () => {
  pkg('packages/contracts', 'export interface Model { answer(): Promise<string> }')
  pkg('packages/core', "import type { Model } from '@ih-neo/contracts'; export function turn(m: Model) { return m.answer() }", { '@ih-neo/contracts': 'workspace:*' })
  pkg('packages/local-model', "import type { Model } from '@ih-neo/contracts'; export const model: Model = { answer: async () => 'hello' }", { '@ih-neo/contracts': 'workspace:*' })
  pkg('apps/desktop', "import { turn } from '@ih-neo/core'; import { model } from '@ih-neo/local-model'; void turn(model)", { '@ih-neo/core': 'workspace:*', '@ih-neo/local-model': 'workspace:*' })
  expect(checkBoundaries(root)).toEqual({ packages: 4, corePresent: true, issues: [], legacyDebt: 0 })
})

it.each([
  ["import { vendor } from '@ih-neo/provider'", 'through a port'],
  ["import type { Service } from '@ih-neo/gateway'", 'through a port'],
  ["export * from '@i-harness/session-executor'", 'through a port'],
  ["export const load = () => import('../../adapter/src/index')", 'Cross-package file path'],
  ["export type Storage = import('@ih-neo/storage').Writer", 'through a port'],
  ["import disk from 'node:fs/promises'", 'Host I/O'],
  ["export const load = name => import(name)", 'Choose runtime modules'],
])('rejects a core implementation dependency in %s', (source, reason) => {
  pkg('packages/core', source)
  expect(checkBoundaries(root).issues.some(issue => issue.includes('packages/core/src/index.ts:1') && issue.includes(reason))).toBe(true)
})

it('checks runtime declarations even before a module is imported', () => {
  pkg('packages/core', 'export {}', {}, { optionalDependencies: { '@ih-neo/provider': 'workspace:*' } })
  expect(checkBoundaries(root).issues).toContainEqual(expect.stringContaining('packages/core/package.json: @ih-neo/provider'))
})

it('resolves TypeScript aliases before allowing a dependency across a package boundary', () => {
  pkg('packages/view', "import '#own'; import '#backend'")
  pkg('packages/gateway', 'export {}')
  fs.writeFileSync(path.join(root, 'packages/view/src/local.ts'), 'export {}')
  fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
    baseUrl: '.', paths: { '#own': ['packages/view/src/local.ts'], '#backend': ['packages/gateway/src/index.ts'] },
  } }))
  const result = checkBoundaries(root)
  expect(result.issues).toHaveLength(1)
  expect(result.issues[0]).toContain('Alias reaches another package by file path #backend')
})

it('keeps shared contracts independent of core types', () => {
  pkg('packages/core', 'export {}')
  pkg('packages/contracts', "export type { Run } from '@ih-neo/core'", { '@ih-neo/core': 'workspace:*' })
  expect(checkBoundaries(root).issues).toContainEqual(expect.stringContaining('Shared contracts must stand alone'))
})

it('allows exported subpaths and reports unexported or private subpaths', () => {
  pkg('packages/events', 'export {}', {}, { exports: { '.': './src/index.ts', './wire/*': './src/*.ts', './wire/hidden': null } })
  pkg('packages/view', "import '@ih-neo/events/wire/turn'", { '@ih-neo/events': 'workspace:*' })
  expect(checkBoundaries(root).issues).toEqual([])
  pkg('packages/view', "import '@ih-neo/events/wire/hidden'; export * from '@ih-neo/events/src/private'", { '@ih-neo/events': 'workspace:*' })
  expect(checkBoundaries(root).issues.filter(issue => issue.includes('public package entry'))).toHaveLength(2)
})

it('flags undeclared imports, package-to-host edges and runtime cycles', () => {
  pkg('apps/shell', "import '@ih-neo/view'", { '@ih-neo/view': 'workspace:*' })
  pkg('packages/view', "import '@ih-neo/shell'")
  const result = checkBoundaries(root)
  expect(result.issues).toContainEqual(expect.stringContaining('Undeclared workspace dependency'))
  expect(result.issues).toContainEqual(expect.stringContaining('cannot depend on an application'))
  expect(result.issues).toContainEqual(expect.stringContaining('Workspace dependency cycle'))
})

it('keeps the preserved source outside the guard and makes a violation fail the command', () => {
  pkg('baseline/packages/core', "import 'node:fs'")
  expect(checkBoundaries(root)).toEqual({ packages: 0, corePresent: false, issues: [], legacyDebt: 0 })
  pkg('packages/core', "import 'node:fs'")
  const script = fileURLToPath(new URL('../scripts/check-boundaries.mjs', import.meta.url))
  const run = spawnSync(process.execPath, [script, root], { encoding: 'utf8', windowsHide: true })
  expect(run.status).toBe(1)
  expect(run.stderr).toContain('packages/core/src/index.ts:1')
})

it('reports the current repository as zero violations with zero registered legacy runtime debt', () => {
  const result = checkBoundaries(repoRoot)
  expect(result.issues).toEqual([])
  expect(result.legacyDebt).toBe(0)
  const workspacePackageCount = ['packages', 'apps'].reduce((count, family) => {
    const familyDir = path.join(repoRoot, family)
    return count + fs.readdirSync(familyDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && fs.existsSync(path.join(familyDir, entry.name, 'package.json')))
      .length
  }, 0)
  expect(workspacePackageCount).toBeGreaterThan(0)
  expect(result.packages).toBe(workspacePackageCount)
}, 30000)

it('derives runtimeEntries and protocolAdapters from the shared legacy debt registry', async () => {
  const registry = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'packages/local-session/src/legacy-runtime-debt.json'), 'utf8'),
  )
  expect(registry.entries).toHaveLength(0)
  expect(new Set(registry.entries.map(entry => entry.id)).size).toBe(0)
  expect(registry.debtCeiling).toBe(0)
  expect(registry.existingReferences).toEqual([])
  expect(registry.retiredEntryIds).toContain('provider-runtime/file')
  expect(registry.retiredEntryIds).toContain('llm-openai-compatible')
  expect(registry.retiredEntryIds).toContain('llm-anthropic')
  expect(registry.retiredEntryIds).toContain('llm-gemini')
  expect(registry.retiredEntryIds).toContain('llm-bedrock')
  expect(registry.retiredEntryIds).toContain('llm-openai')
  for (const entry of registry.entries) {
    expect(entry.owner).toMatch(/^@ih-neo\//)
    expect(entry.reason.length).toBeGreaterThan(0)
    expect(entry.phase).toMatch(/^P[1-5]$/)
    expect(entry.consumers.length).toBeGreaterThan(0)
  }
  const { protocolAdapters, runtimeEntries } = await import('../packages/local-session/src/runtime-modules.mjs')
  expect(runtimeEntries).toEqual(registry.entries.map(entry => entry.id))
  expect(runtimeEntries).toEqual([])
  expect(protocolAdapters).toEqual({})
  expect(protocolAdapters).not.toHaveProperty('responses')
  expect(protocolAdapters).not.toHaveProperty('chat')
  expect(protocolAdapters).not.toHaveProperty('messages')
  expect(protocolAdapters).not.toHaveProperty('gemini')
  expect(protocolAdapters).not.toHaveProperty('bedrock')
  expect(Object.isFrozen(runtimeEntries)).toBe(true)
  expect(Object.isFrozen(protocolAdapters)).toBe(true)
})

it.each([
  ['dynamic import concatenation', "export const load = (id) => import('@i-harness/' + id)"],
  ['template literal', 'export const load = (id) => import(`@i-harness/${id}`)'],
  ['computed require', "export const load = (id) => require('@i-harness/' + id)"],
  [
    'createRequire resolve',
    "import { createRequire } from 'node:module'\nconst from = createRequire(import.meta.url)\nexport const load = (id) => from.resolve('@i-harness/' + id)",
  ],
])('rejects a new %s of a legacy package in production code', (_name, code) => {
  pkg('packages/feature', code)
  const result = checkBoundaries(root)
  expect(result.issues).toContainEqual(
    expect.stringContaining('packages/feature/src/index.ts:'),
  )
  expect(result.issues).toContainEqual(expect.stringContaining('Unregistered legacy runtime reference (legacy-prefix'))
})

it.each(['packages/local-session', 'packages/feature'])(
  'rejects a new dynamic load of a registered legacy entry in %s',
  dir => {
    pkg(dir, "export async function read(load) { return load('llm-bedrock') }")
    const result = checkBoundaries(root)
    expect(result.issues).toContainEqual(expect.stringContaining('Unregistered legacy runtime reference (runtime-load llm-bedrock)'))
  },
)

it('rejects a new .load("llm-bedrock") call on a runtime service object', () => {
  pkg('packages/feature', "export const read = (ws) => ws.load('llm-bedrock')")
  const result = checkBoundaries(root)
  expect(result.issues).toContainEqual(expect.stringContaining('Unregistered legacy runtime reference (runtime-load llm-bedrock)'))
})

it.each(['settings', 'credentials', 'coding-plans', 'provider-runtime/file', 'session-commit-log', 'fs-lock', 'image-validation', 'http-transport', 'llm-openai-compatible', 'llm-anthropic', 'llm-gemini', 'llm-bedrock', 'llm-openai'])(
  'keeps rejecting a new literal runtime load of retired entry %s',
  id => {
    pkg('packages/local-session', 'export async function read(load) { return load(' + JSON.stringify(id) + ') }')
    const result = checkBoundaries(root)
    expect(result.issues).toContainEqual(
      expect.stringContaining('Unregistered legacy runtime reference (runtime-load ' + id + ')'),
    )
  },
)

it('rejects a new protocolAdapters entry lookup used to load an adapter', () => {
  pkg(
    'packages/local-session',
    "import { protocolAdapters } from './runtime-modules.mjs'\nexport async function adapter(load, protocol) { return load(protocolAdapters[protocol].entry) }",
  )
  const result = checkBoundaries(root)
  expect(result.issues).toContainEqual(expect.stringContaining('protocol-adapter-load'))
  expect(result.issues).toContainEqual(expect.stringContaining('adapter-surface protocolAdapters'))
})

it('rejects loading a retired legacy protocol adapter by literal name', () => {
  pkg('packages/feature', "export async function adapter(load) { return load('llm-openai') }")
  const result = checkBoundaries(root)
  expect(result.issues).toContainEqual(expect.stringContaining('Unregistered legacy runtime reference (runtime-load llm-openai)'))
})

it('rejects a literal @i-harness import and a new manifest dependency', () => {
  pkg('packages/feature', "import '@i-harness/foo'", { '@i-harness/foo': '1.0.0' })
  const result = checkBoundaries(root)
  expect(result.issues).toContainEqual(expect.stringContaining('Unregistered legacy runtime reference (legacy-prefix'))
  expect(result.issues).toContainEqual(
    expect.stringContaining('Legacy @i-harness manifest dependencies are forbidden'),
  )
})

it('rejects a new @i-harness manifest dependency even without a source import', () => {
  pkg('packages/feature', 'export {}', {}, { devDependencies: { '@i-harness/foo': '1.0.0' } })
  expect(checkBoundaries(root).issues).toContainEqual(
    expect.stringContaining('Legacy @i-harness manifest dependencies are forbidden'),
  )
})

it('rejects legacy lookup patterns in core and computed non-legacy module loads in features', () => {
  pkg('packages/core', "export async function read(load) { return load('llm-bedrock') }")
  pkg('packages/feature', 'export const load = name => import(name)')
  const result = checkBoundaries(root)
  expect(result.issues).toContainEqual(
    expect.stringContaining('packages/core/src/index.ts:1: Unregistered legacy runtime reference (runtime-load llm-bedrock)'),
  )
  expect(result.issues).toContainEqual(
    expect.stringContaining('packages/feature/src/index.ts:1: Computed module load (dynamic-import name)'),
  )
})

it('rejects a fake protocol adapter entry added to the legacy registry', () => {
  pkg('packages/local-session', 'export {}')
  const registry = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'packages/local-session/src/legacy-runtime-debt.json'), 'utf8'),
  )
  registry.entries.push({
    id: 'llm-fake',
    owner: '@ih-neo/model-fake',
    reason: 'fixture',
    consumers: ['packages/local-session/src/index.ts'],
    phase: 'P5',
    adapter: { key: 'fake', factory: 'createFakeClient', protocol: 'fake' },
  })
  fs.writeFileSync(
    path.join(root, 'packages/local-session/src/legacy-runtime-debt.json'),
    JSON.stringify(registry),
  )
  const result = checkBoundaries(root)
  expect(result.legacyDebt).toBe(1)
  expect(result.issues).toContainEqual(expect.stringContaining('Legacy runtime debt increased from 0 to 1'))
})

it('allows registered legacy runtime debt to decrease without new violations', () => {
  fs.mkdirSync(path.join(root, 'packages/local-session/src'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'packages/local-session/package.json'),
    JSON.stringify({
      name: '@ih-neo/local-session',
      exports: { '.': './src/index.mjs' },
      dependencies: { '@ih-neo/package-host': 'workspace:*' },
    }),
  )
  fs.copyFileSync(
    path.join(repoRoot, 'packages/local-session/src/runtime-modules.mjs'),
    path.join(root, 'packages/local-session/src/runtime-modules.mjs'),
  )
  const registry = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'packages/local-session/src/legacy-runtime-debt.json'), 'utf8'),
  )
  registry.entries = registry.entries.filter(entry => entry.id !== 'llm-openai')
  fs.writeFileSync(
    path.join(root, 'packages/local-session/src/legacy-runtime-debt.json'),
    JSON.stringify(registry),
  )
  const result = checkBoundaries(root)
  expect(result.legacyDebt).toBe(0)
  expect(result.issues).toEqual([])
})

it('keeps the CLI summary explicit about violations and legacy debt', () => {
  pkg('packages/feature', 'export {}')
  const script = fileURLToPath(new URL('../scripts/check-boundaries.mjs', import.meta.url))
  const run = spawnSync(process.execPath, [script, root], { encoding: 'utf8', windowsHide: true })
  expect(run.status).toBe(0)
  expect(run.stdout).toContain('Violations: 0. Legacy runtime debt: 0.')
})
