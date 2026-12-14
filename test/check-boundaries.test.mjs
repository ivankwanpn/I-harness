import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { checkBoundaries } from '../scripts/check-boundaries.mjs'

let root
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
  expect(checkBoundaries(root)).toEqual({ packages: 4, corePresent: true, issues: [] })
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
  expect(checkBoundaries(root)).toEqual({ packages: 0, corePresent: false, issues: [] })
  pkg('packages/core', "import 'node:fs'")
  const script = fileURLToPath(new URL('../scripts/check-boundaries.mjs', import.meta.url))
  const run = spawnSync(process.execPath, [script, root], { encoding: 'utf8', windowsHide: true })
  expect(run.status).toBe(1)
  expect(run.stderr).toContain('packages/core/src/index.ts:1')
})
