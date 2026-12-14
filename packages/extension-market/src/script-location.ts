import { invalid, nonblank, relativePath } from './input.ts'

export interface PluginScriptLocation {
  readonly packageRoot: string
  readonly manifestPath: string
  readonly skillPath: string
  readonly entry: string
}

// Fold only for collision checks, as in plugin-registry. Lookups use the exact Git names.
function collisionKey(name: string): string {
  return name.normalize('NFKC').toLowerCase().toUpperCase().normalize('NFKC')
}

// Preserve each separator in the spelling so a backslash or a file in place of a directory conflicts.
function* prefixes(path: string) {
  for (const { index } of path.matchAll(/[/\\]/gu)) {
    yield [collisionKey(path.slice(0, index)), path.slice(0, index + 1)] as const
  }
  yield [collisionKey(path), path] as const
}

function checkConflicts(
  files: ReadonlySet<string>,
  candidates: readonly string[],
  absentManifests: readonly string[] = [],
): void {
  const expected = new Map<string, string>()
  for (const candidate of candidates) {
    for (const [key, name] of prefixes(candidate)) expected.set(key, name)
  }
  const manifestKeys = absentManifests.map(collisionKey)
  for (const file of files) {
    const path = nonblank(file, '$files')
    // An absent manifest reserves only its full path, never the parent directory name.
    if (manifestKeys.length) {
      const key = collisionKey(path).replaceAll('\\', '/')
      if (manifestKeys.some((manifest) => key === manifest || key.startsWith(manifest + '/'))) {
        invalid('$files', 'conflicting plugin manifest path')
      }
    }
    for (const [key, name] of prefixes(path)) {
      const wanted = expected.get(key)
      if (wanted === undefined) break
      if (wanted !== name) invalid('$files', 'conflicting file or directory in the script path')
    }
  }
}

/** Identify a standard skill script in a host-supplied snapshot. This grants no permissions. */
export function pluginScriptLocation(entry: string, files: ReadonlySet<string>): PluginScriptLocation | null {
  // Git uses literal paths. A filename such as summary#1.mjs has no URL
  // fragment. Apply the component rules without changing the lookup spelling.
  if (typeof entry === 'string' && entry.includes('#')) relativePath(entry.replaceAll('#', '_'), '$entry')
  else relativePath(entry, '$entry')
  const parts = entry.split('/')
  if (!files || typeof files.has !== 'function' || typeof files[Symbol.iterator] !== 'function') {
    invalid('$files', 'expected a set of regular file paths')
  }
  if (!files.has(entry)) invalid('$entry', 'script is missing from the snapshot')

  const filename = parts.at(-1)!
  if (
    parts.at(-4) !== 'skills' ||
    parts.at(-2) !== 'scripts' ||
    !filename.endsWith('.mjs') ||
    filename === '.mjs'
  ) {
    checkConflicts(files, [entry])
    return null
  }

  const root = parts.slice(0, -4).join('/')
  const prefix = root ? root + '/' : ''
  const manifests = [prefix + '.claude-plugin/plugin.json', prefix + '.codex-plugin/plugin.json']
  const skillPath = parts.slice(0, -2).join('/') + '/SKILL.md'
  const matches = manifests.filter((path) => files.has(path))
  if (matches.length > 1) invalid('$files', 'multiple plugin manifests at the script package root')
  const manifestPath = matches[0]
  if (!manifestPath) {
    checkConflicts(files, [entry], manifests)
    return null
  }
  checkConflicts(files, [entry, ...manifests, skillPath])
  if (!files.has(skillPath)) invalid('$files', 'missing SKILL.md for the plugin script')
  return { packageRoot: root || '.', manifestPath, skillPath, entry }
}
