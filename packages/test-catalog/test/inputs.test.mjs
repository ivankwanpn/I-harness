import { expect, test } from 'vitest'
import { identifyTestInputs, testInputFingerprint } from '@ih-neo/test-catalog'

const sha1 = 'a'.repeat(40)
const sha256 = 'b'.repeat(64)

test('selects exact tracked install metadata across workspaces and package managers', () => {
  const metadata = [
    '.npmrc',
    '.pnpmfile.cjs',
    '.yarn/cache/pkg-npm-1.2.3-abcd.zip',
    '.yarn/patches/pkg.patch',
    '.yarn/plugins/@yarnpkg/plugin.cjs',
    '.yarn/releases/yarn.cjs',
    '.yarnrc',
    '.yarnrc.yml',
    '.pnp.cjs',
    'apps/Client UI/package.json',
    'examples/npm/npm-shrinkwrap.json',
    'examples/npm/package-lock.json',
    'examples/yarn/yarn.lock',
    'packages/pkg/.npmrc',
    'package.json',
    'packages/pkg/patches/@scope/pkg.patch',
    'patches/node-pty@1.1.0.patch',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'vendor/dep-1.0.0.tgz',
  ]
  const ignored = [
    './package.json',
    '/package.json',
    '//host/package.json',
    'C:/work/package.json',
    'packages\\example\\package.json',
    'packages//package.json',
    'foo/../package.json',
    'foo/./package.json',
    'packages/trailing./package.json',
    'NUL/package.json',
    'x/pa\0ckage.json',
    '.git/package.json',
    'a/.GIT/package.json',
    'git~1/package.json',
    'node_modules/a/package.json',
    'apps/example/NODE_MODULES/pnpm-lock.yaml',
    '.pnpm-store/x/package.json',
    'node_modules/.pnpm/node_modules/a/package.json',
    '.yarn/unplugged/pkg/node_modules/pkg/package.json',
    '.yarn/install-state.gz',
    '.yarn/cache/pkg/package.json',
    '.yarn/patches/README.md',
    '.yarn/cache/README.md',
    'docs/example.patch',
    'package.json.bak',
    'packages/pkg/vitest.config.ts',
    'packages/pkg/src/index.ts',
  ]
  function* inventory() {
    yield* metadata.toReversed()
    yield* ignored
    yield 'package.json'
  }
  expect(identifyTestInputs(inventory())).toEqual(metadata.toSorted())
})

test('fingerprints the same set of path and OID pairs in any order or hex case', () => {
  const items = [
    { path: 'pnpm-lock.yaml', oid: sha1 },
    { path: 'apps/Client UI/package.json', oid: sha256 },
  ]
  const before = testInputFingerprint(items)
  expect(before).toBe('cd730c80d6ccb4e38295b7215260fcbcb0d6e0bd745a2fb632927e2ea5a7b9b8')
  expect(
    testInputFingerprint(
      items.toReversed().map(({ path, oid }) => ({
        path,
        oid: oid.toUpperCase(),
      })),
    ),
  ).toBe(before)
  expect(items[0].path).toBe('pnpm-lock.yaml')
  expect(testInputFingerprint([])).toMatch(/^[a-f0-9]{64}$/)
})

test('changes the hash for lockfile, patch, config, archive and workspace metadata changes', () => {
  const paths = [
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'pnpm-workspace.yaml',
    '.npmrc',
    '.yarn/patches/dep.patch',
    'patches/dep.patch',
    'vendor/dep.tgz',
    'packages/ui/package.json',
  ]
  const items = identifyTestInputs(paths).map((path) => ({ path, oid: sha1 }))
  const before = testInputFingerprint(items)
  for (const { path } of items) {
    expect(
      testInputFingerprint(items.map((input) => (input.path === path ? { path, oid: sha256 } : input))),
    ).not.toBe(before)
    expect(testInputFingerprint(items.filter((input) => input.path !== path))).not.toBe(before)
  }
  expect(testInputFingerprint([{ path: 'pkg-a/package.json', oid: sha1 }])).not.toBe(
    testInputFingerprint([{ path: 'pkg-b/package.json', oid: sha1 }]),
  )
})

test.each([
  './package.json',
  '../package.json',
  '/package.json',
  'C:/package.json',
  'a\\package.json',
  'a//package.json',
  '.git/package.json',
  'node_modules/dep/package.json',
  'src/file.ts',
])('rejects fingerprint input path %j', (path) => {
  expect(() => testInputFingerprint([{ path, oid: sha1 }])).toThrow(/input path/)
})

test.each(['', 'abc1234', 'a'.repeat(41), 'a'.repeat(63), 'z'.repeat(64), sha1 + '\n'])(
  'rejects an invalid or abbreviated Git OID %j',
  (oid) => expect(() => testInputFingerprint([{ path: 'package.json', oid }])).toThrow(/full Git object ID/),
)

test('rejects duplicate paths even if the object IDs differ', () => {
  expect(() =>
    testInputFingerprint([
      { path: 'package.json', oid: sha1 },
      { path: 'package.json', oid: sha256 },
    ]),
  ).toThrow(/Duplicate dependency input path/)
})
