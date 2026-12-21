import { beforeAll, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { digest, legacyModule, qa, source } from '../scripts/legacy-test-digests.mjs'
import { moduleImports } from '../scripts/module-imports.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

const readSource = (file) => readFileSync(file, 'utf8')

function legacyIndex(paths, hashes) {
  const archived = new Map(hashes.map((hash) => [hash, '80618eeb:baseline/']))
  for (const name of paths.filter(legacyModule)) {
    archived.set(digest(readSource(path.join(root, name))), name)
  }
  return archived
}

function candidatesOf(paths) {
  return paths.filter(
    (f) =>
      source(f) &&
      !f.startsWith('baseline/') &&
      (qa(f) ||
        f.startsWith('audit/') ||
        f === 'scripts/test-env.mjs' ||
        f === 'scripts/legacy-test-digests.mjs'),
  )
}

function inspectModules(candidates, archived, read = readSource) {
  expect(candidates.length).toBeGreaterThan(0)
  const imported = [],
    duplicates = []
  for (const name of candidates) {
    const file = path.join(root, name),
      text = read(file),
      copy = archived.get(digest(text))
    if (copy) duplicates.push([name, copy])
    for (const { specifier } of moduleImports(name, text)) {
      if (!specifier) continue
      const dependency = specifier.startsWith('.')
        ? path
            .relative(root, path.resolve(path.dirname(file), specifier))
            .split(path.sep)
            .join('/')
        : specifier
      if (
        (dependency.startsWith('baseline/') || dependency.startsWith('@i-harness/')) &&
        (qa(dependency) || dependency.includes('/scripts/test-env.'))
      )
        imported.push([name, dependency])
    }
  }
  return { duplicates, imported }
}

let archived, groups
const areas = ['apps', 'packages', 'support']
beforeAll(() => {
  // Pin the complete 80618eeb:baseline/ set even in a checkout with no legacy sources.
  const fixture = new URL('./fixtures/legacy-module-digests.json', import.meta.url)
  const hashes = JSON.parse(readFileSync(fixture, 'utf8'))
  expect(hashes).toHaveLength(2317)
  expect(hashes.every((hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))).toBe(true)
  expect(hashes.every((hash, i) => i === 0 || hashes[i - 1] < hash)).toBe(true)
  expect(digest(hashes.join('\n'))).toBe('922b0904524699d76da78e0a3a0d0ce09ed151c662fe8815224d67e8a7573f52')

  const paths = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 12 * 1024 * 1024,
  }).split('\0')
  archived = legacyIndex(paths, hashes)
  // Parse each test module exactly once. Keep audit scripts and any future
  // top-level test directories in the support group.
  const all = candidatesOf(paths)
  groups = Map.groupBy(all, name =>
    name.startsWith('apps/') ? 'apps' : name.startsWith('packages/') ? 'packages' : 'support',
  )
  expect(areas.flatMap(area => groups.get(area)).sort()).toEqual([...all].sort())
})

it.each(areas)('Neo tests and helpers in %s have no copied or imported legacy tests', (area) => {
  const { duplicates, imported } = inspectModules(groups.get(area), archived)
  expect(duplicates).toEqual([])
  expect(imported).toEqual([])
})

it('detects normalized copies and legacy imports without a local baseline', () => {
  const name = 'test/example.mjs'
  const text = "import '../baseline/tests/example.mjs'\nimport '@i-harness/example/scripts/test-env.mjs'"
  const copy = '  ' + text.replaceAll('\n', '\r\n') + '\r\n'
  const legacy = legacyIndex([], [digest(text)])
  const { duplicates, imported } = inspectModules(candidatesOf([name]), legacy, () => copy)
  expect(duplicates).toEqual([[name, '80618eeb:baseline/']])
  expect(imported).toEqual([
    [name, 'baseline/tests/example.mjs'],
    [name, '@i-harness/example/scripts/test-env.mjs'],
  ])
})

it('allocates distinct run directories on the chosen volume and honors an explicit evidence path', () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'neo-test-environment-')),
    retained = path.join(parent, 'retained')
  const source = { IH_NEO_TEST_ROOT: parent, IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT: retained }
  const inspect = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          'scripts/test-env.mjs',
          process.execPath,
          '-p',
          'JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([key])=>["IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT","IH_LONG_GROWTH_EVIDENCE_DIR","IH_CONFIG_DIR","TEMP"].includes(key))))',
        ],
        {
          cwd: root,
          encoding: 'utf8',
          windowsHide: true,
          env: { ...process.env, ...source, IH_CONFIG_DIR: '', IH_LONG_GROWTH_EVIDENCE_DIR: '' },
        },
      ),
    )
  const first = inspect(),
    second = inspect()
  expect(first.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT).toBe(retained)
  expect(first.IH_CONFIG_DIR).not.toBe(second.IH_CONFIG_DIR)
  expect(first.IH_LONG_GROWTH_EVIDENCE_DIR).not.toBe(second.IH_LONG_GROWTH_EVIDENCE_DIR)
  for (const dir of [first.IH_CONFIG_DIR, first.IH_LONG_GROWTH_EVIDENCE_DIR, first.TEMP, second.TEMP]) {
    expect(path.relative(realpathSync.native(parent), realpathSync.native(dir))).toMatch(
      /^ih-neo-test-[^/\\]+[/\\]/,
    )
    expect(statSync(dir).isDirectory()).toBe(true)
  }
  expect(source).not.toHaveProperty('TEMP')
})
