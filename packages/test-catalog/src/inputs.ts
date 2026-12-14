import { createHash } from 'node:crypto'
import { relativePathParts } from './paths.ts'

export interface TestInput {
  path: string
  oid: string
}

const metadataNames = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'pnpm-workspace.yaml',
  '.npmrc',
  '.pnpmrc',
  '.pnpmfile.cjs',
  '.pnpmfile.mjs',
  '.yarnrc',
  '.yarnrc.yml',
  '.yarnrc.yaml',
  'yarn.config.cjs',
  'constraints.pro',
  '.pnp.cjs',
  '.pnp.js',
  '.pnp.loader.mjs',
  '.pnp.data.json',
])
const dependencyDirs = new Set(['.git', 'git~1', 'node_modules', '.pnpm', '.pnpm-store'])
const yarnGeneratedDirs = new Set(['unplugged', 'sdks', '__virtual__'])

function isTestInput(path: string): boolean {
  const parts = relativePathParts(path)
  if (!parts) return false

  const name = parts[parts.length - 1]!
  const dirs = parts.slice(0, -1)
  if (
    dirs.some((dir, i) => {
      const lower = dir.toLowerCase()
      return (
        dependencyDirs.has(lower) ||
        (lower === '.yarn' && yarnGeneratedDirs.has(dirs[i + 1]?.toLowerCase() ?? ''))
      )
    })
  )
    return false

  const yarn = dirs.lastIndexOf('.yarn')
  const folder = yarn < 0 ? undefined : dirs[yarn + 1]
  if (folder === 'cache') return dirs.length === yarn + 2 && name.endsWith('.zip')

  if (metadataNames.has(name) || /\.(?:tgz|tar\.gz)$/.test(name)) return true
  if (/\.(?:patch|diff)$/.test(name) && dirs.includes('patches')) return true
  return (folder === 'plugins' || folder === 'releases') && /\.[cm]?js$/.test(name)
}

export function identifyTestInputs(files: Iterable<string>): string[] {
  const inputs = new Set<string>()
  for (const path of files) {
    if (isTestInput(path)) inputs.add(path)
  }
  return [...inputs].sort()
}

export function testInputFingerprint(inputs: readonly TestInput[]): string {
  const entries = new Map<string, string>()
  for (const { path, oid } of inputs) {
    if (typeof path !== 'string' || !isTestInput(path)) {
      throw new TypeError('Invalid dependency input path ' + JSON.stringify(path) + '.')
    }
    if (entries.has(path))
      throw new TypeError('Duplicate dependency input path ' + JSON.stringify(path) + '.')
    if (typeof oid !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(oid)) {
      throw new TypeError('Expected a full Git object ID for ' + JSON.stringify(path) + '.')
    }
    entries.set(path, oid.toLowerCase())
  }
  const canonical = [...entries.keys()].sort().map((path) => [path, entries.get(path)])
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}
