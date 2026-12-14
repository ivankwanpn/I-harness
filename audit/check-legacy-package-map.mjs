// Validate reviewed coverage against committed source trees only. No runtime installation is used.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
const repo = fileURLToPath(new URL('..', import.meta.url)),
  [legacy, second] = process.argv.slice(2).filter((x) => x !== '--baseline')
if (!legacy)
  throw Error(
    'Usage: node audit/check-legacy-package-map.mjs LEGACY_SOURCE_CHECKOUT [LEGACY_A_SOURCE_CHECKOUT] [--baseline]',
  )
const d = JSON.parse(
  await fs.readFile(path.join(repo, 'docs/evidence/legacy-package-map-2026-12-05.json'), 'utf8'),
)
if (!process.argv.includes('--baseline')) {
  const updates = JSON.parse(
    await fs.readFile(path.join(repo, 'docs/evidence/legacy-package-updates.json'), 'utf8'),
  )
  for (const u of updates) {
    assert.equal(d.neo.commit, u.previousNeoCommit)
    if (u.labels) { for (const [key,value] of Object.entries(u.labels)) { assert(!Object.hasOwn(d.labels,key) && typeof value === 'string' && value.trim()); d.labels[key]=value } }
    for (const c of u.changes) {
      const row = d.rows.find((r) => r.id === c.id)
      assert.equal(row?.state, c.from)
      assert(d.labels[c.to])
      Object.assign(row, { state: c.to, neoFile: c.neoFile, note: c.note })
    }
    d.neo = { commit: u.neoCommit, packageDirectories: u.neoPackageDirectories }
  }
}
const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  }).trimEnd()
function source(cwd, commit) {
  return new Set(git(cwd, 'ls-tree', '-r', '--name-only', commit).split('\n'))
}
const manifests = (t) =>
  [...t].flatMap((f) => f.match(/^packages\/([^/]+)\/package\.json$/)?.slice(1) ?? []).sort()
assert.equal(git(legacy, 'rev-parse', d.legacy.tag + '^{commit}'), d.legacy.commit)
const old = source(legacy, d.legacy.commit),
  neo = source(repo, d.neo.commit),
  names = manifests(old),
  now = manifests(neo)
assert.equal(new Set(d.rows.map((r) => r.id)).size, d.rows.length)
assert.deepEqual(d.rows.map((r) => r.id).sort(), names)
assert.equal(now.length, d.neo.packageDirectories)
if (second) assert.deepEqual(manifests(source(second, d.legacy.alsoChecked.commit)), names)
const code = git(repo, 'show', d.neo.commit + ':packages/local-session/src/runtime-modules.mjs'),
  table = code.split('export const runtimeEntries')[0]
// Read the two declaration blocks without loading the implementation or its external packages.
const fixed = code.slice(
  code.indexOf('([', code.indexOf('export const runtimeEntries')),
  code.indexOf('...Object.values(protocolAdapters)'),
)
const direct = [
  ...new Set(
    [...fixed.matchAll(/^\s*'([^']+)',?$/gm), ...table.matchAll(/\bentry: '([^']+)'/g)].map(
      (m) => m[1].split('/')[0],
    ),
  ),
].sort()
assert.deepEqual(
  d.rows
    .filter((r) => r.state === 'D')
    .map((r) => r.id)
    .sort(),
  direct,
)
const tally = {}
for (const r of d.rows) {
  assert(d.labels[r.state])
  assert(r.note.trim())
  assert(r.oldFile.startsWith('packages/' + r.id + '/') && old.has(r.oldFile), r.oldFile)
  assert(/^(packages|apps|audit)\//.test(r.neoFile) && neo.has(r.neoFile), r.neoFile)
  if (r.state === 'T') {
    const f = d.indirectEvidence[r.id]
    assert(old.has(f))
    assert(git(legacy, 'show', d.legacy.commit + ':' + f).includes('@i-harness/' + r.id), f)
  }
  tally[r.state] = (tally[r.state] ?? 0) + 1
}
console.log(
  JSON.stringify({
    release: d.legacy.commit,
    neo: d.neo.commit,
    oldPackages: names.length,
    neoPackages: now.length,
    reviewed: d.rows.length,
    direct,
    counts: tally,
    missing: tally.M,
    missingOrPartial: tally.M + tally.P,
    secondTreeChecked: !!second,
  }),
)
