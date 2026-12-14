import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { moduleImports } from './module-imports.mjs'
import { fileURLToPath } from 'node:url'

const baseline = fileURLToPath(new URL('../baseline/', import.meta.url))
const root = path.resolve(process.argv[2] ?? baseline)
const files = execFileSync('git', ['ls-files', '-z', '--', 'packages', 'apps'], {
  cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
}).split('\0').filter(Boolean)
const packages = new Map()
const names = new Map()
for (const file of files.filter(file => /^(packages|apps)\/[^/]+\/package\.json$/.test(file))) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))
  const dir = path.posix.dirname(file)
  packages.set(dir, { dir, name: manifest.name, manifest, sourceFiles: 0, testFiles: 0, edges: [] })
  names.set(manifest.name, dir)
}

function record(pkg, file, { specifier, typeOnly, line }) {
  if (specifier === undefined) return
  const relative = specifier.startsWith('.')
  const bareName = specifier.split('/').slice(0, 2).join('/')
  const target = relative ? path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)).split('/').slice(0, 2).join('/') : names.get(bareName)
  if (target === pkg.dir || !packages.has(target)) return
  pkg.edges.push({ file, line, target, typeOnly,
    access: relative ? 'relative' : specifier.startsWith(bareName + '/src/') ? 'src' : specifier.includes('/internal/') ? 'internal' : 'package' })
}

for (const file of files) {
  const pkg = packages.get(file.split('/').slice(0, 2).join('/'))
  if (!pkg) continue
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(file)) { pkg.testFiles++; continue }
  if (!file.startsWith(pkg.dir + '/src/') || !/\.[cm]?[jt]sx?$/.test(file) || /\.d\.[cm]?ts$/.test(file)) continue
  pkg.sourceFiles++
  for (const item of moduleImports(file, fs.readFileSync(path.join(root, file), 'utf8'))) record(pkg, file, item)
}

const rows = [...packages.values()].map(({ dir, name, manifest, sourceFiles, testFiles, edges }) => ({
  dir, name, sourceFiles, testFiles,
  declared: Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies }).filter(key => names.has(key)).map(key => names.get(key)).sort(),
  runtime: [...new Set(edges.filter(edge => !edge.typeOnly).map(edge => edge.target))].sort(),
  types: [...new Set(edges.filter(edge => edge.typeOnly).map(edge => edge.target))].sort(),
  edges,
}))
const byDir = new Map(rows.map(row => [row.dir, row]))
function reachable(root) {
  const found = new Set(), pending = [...byDir.get(root).runtime]
  while (pending.length) {
    const next = pending.pop()
    if (found.has(next)) continue
    found.add(next)
    pending.push(...byDir.get(next).runtime)
  }
  return found
}
const reached = new Map(rows.map(row => [row.dir, reachable(row.dir)]))
const cycles = new Set()
for (const row of rows) {
  if (!reached.get(row.dir).has(row.dir)) continue
  const group = rows.filter(peer => reached.get(row.dir).has(peer.dir) && reached.get(peer.dir).has(row.dir)).map(peer => peer.dir).sort()
  cycles.add(group.join(','))
}
process.stdout.write(JSON.stringify({ scope: 'Workspace imports in tracked production src modules', packages: rows, cycles: [...cycles].map(group => group.split(',')) }, null, 2) + '\n')
