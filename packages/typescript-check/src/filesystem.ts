import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import type { TypeScriptCheckIssue } from './index.ts'
import type { WorkerInput } from './worker.ts'

type Entries = { files: string[]; directories: string[] }
type MatchFiles = (
  path: string,
  extensions: readonly string[] | undefined,
  excludes: readonly string[] | undefined,
  includes: readonly string[] | undefined,
  caseSensitive: boolean,
  cwd: string,
  depth: number | undefined,
  entries: (path: string) => Entries,
  realpath: (path: string) => string,
) => string[]

// Use the pinned compiler's directory matcher and its table of named libraries.
const { matchFiles, libMap } = ts as typeof ts & {
  matchFiles: MatchFiles
  libMap: ReadonlyMap<string, string>
}
const slash = (path: string) => path.split(sep).join('/')
const sdkLib = slash(dirname(realpathSync.native(ts.sys.getExecutingFilePath())))
const builtinLibs = new Set(libMap.values())
for (const target of Object.values(ts.ScriptTarget)) {
  if (typeof target === 'number') builtinLibs.add(ts.getDefaultLibFileName({ target }))
}
const caseSensitive = ts.sys.useCaseSensitiveFileNames
const key = (path: string) => (caseSensitive ? path : path.toLowerCase())
const declaration = /\.d\.[cm]?ts$/i

function missing(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function decode(bytes: Uint8Array) {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : 'utf-8'
  return new TextDecoder(encoding, { fatal: true }).decode(bytes)
}

export function snapshotSystem(
  input: WorkerInput,
  readSnapshot: (paths: string[]) => Map<string, Uint8Array<ArrayBuffer>>,
  report: (issue: TypeScriptCheckIssue) => void,
) {
  const root = slash(realpathSync.native(input.workspace))
  const absolute = (path: string) => slash(resolve(root, path))
  // Git reserves .git. Give compiler fallbacks their own paths, even when the
  // project imports declarations from the very same physical SDK installation.
  const compilerPackage = absolute('.git/node_modules/typescript')
  const compilerLib = compilerPackage + '/lib'
  const compilerAssets = new Map<string, string>()
  for (const name of builtinLibs) compilerAssets.set(key(compilerLib + '/' + name), sdkLib + '/' + name)
  compilerAssets.set(key(compilerPackage + '/package.json'), slash(resolve(sdkLib, '../package.json')))
  const inside = (path: string) => {
    const fromRoot = relative(root, path)
    return (
      !isAbsolute(fromRoot) &&
      fromRoot !== '..' &&
      !fromRoot.startsWith('..' + sep) &&
      !/^\.git(?:[\\/]|$)/i.test(fromRoot)
    )
  }
  const installed = (path: string) =>
    inside(path) &&
    slash(relative(root, path))
      .split('/')
      .some((part) => key(part) === 'node_modules')
  function display(path: string) {
    if (compilerAssets.has(key(path))) return 'typescript/' + slash(relative(compilerPackage, path))
    return inside(path) ? slash(relative(root, path)) || '.' : path
  }
  const unsupported = (path: string, message: string) =>
    report({ code: 'unsupported', file: display(path), message })
  const dependencyIssue = (path: string, message: string) =>
    report({ code: 'dependency', file: display(path), message })
  const tree = new Map<string, { path: string; entries: Entries }>()
  const listed = new Map<string, string>()
  const special = new Set(input.unsupported.map((path) => key(absolute(path))))
  const emitted = new Map<string, string>()
  const texts = new Map<string, string | undefined>()
  const buffered = new Map<string, Uint8Array>()
  const dependencyFiles = new Map<string, string>()
  const directoryReads = new Map<string, string>()
  const resolutions = new Map<string, string | undefined>()

  function directory(path: string): Entries {
    const existing = tree.get(key(path))
    if (existing) {
      if (existing.path !== path) unsupported(path, 'Snapshot directory names collide on this filesystem.')
      return existing.entries
    }
    const entries: Entries = { files: [], directories: [] }
    tree.set(key(path), { path, entries })
    if (path !== root) directory(slash(dirname(path))).directories.push(basename(path))
    return entries
  }

  directory(root)
  for (const name of [...input.files, ...input.unsupported]) {
    const path = absolute(name)
    if (listed.has(key(path))) unsupported(path, 'Snapshot file names collide on this filesystem.')
    listed.set(key(path), name)
    const entries = directory(slash(dirname(path)))
    entries.files.push(basename(path))
    if (special.has(key(path))) entries.directories.push(basename(path))
    if (/(?:^|\/)\.pnp\.(?:c?js)$/i.test(name))
      unsupported(path, 'Yarn Plug-and-Play requires a project-supplied resolver.')
  }
  for (const { path } of tree.values()) {
    if (listed.has(key(path))) unsupported(path, 'A snapshot file and directory have the same compiler path.')
  }

  function checkSpecial(path: string): boolean {
    if (!special.size) return false
    for (let current = path; inside(current) && current !== root; current = slash(dirname(current))) {
      if (special.has(key(current))) {
        unsupported(current, 'A Git symlink or submodule is required by the compiler.')
        return true
      }
    }
    return false
  }

  function physicalPath(path: string) {
    try {
      return slash(realpathSync.native(path))
    } catch (error) {
      if (!missing(error)) throw error
      return undefined
    }
  }

  function changed(path: string) {
    dependencyIssue(path, 'An installed dependency or its resolution changed during the check.')
  }

  function observeResolution(path: string) {
    const target = physicalPath(path)
    if (resolutions.has(path) && resolutions.get(path) !== target) changed(path)
    else resolutions.set(path, target)
    return target
  }

  const diskPaths = new Map<string, string | undefined>()
  function installedPath(path: string): string | undefined {
    if (diskPaths.has(path)) return diskPaths.get(path)
    const parent = slash(dirname(path))
    const resolvedParent = installed(parent) ? installedPath(parent) : parent
    if (!resolvedParent) {
      diskPaths.set(path, undefined)
      return undefined
    }

    // Once a package link reaches project source, resolve the rest against the
    // snapshot. Dirty links below that point must have no effect on resolution.
    const candidate = absolute(resolvedParent + '/' + basename(path))
    let target: string | undefined = candidate
    if (installed(candidate)) {
      try {
        target = observeResolution(candidate) ?? candidate
      } catch (error) {
        if (!missing(error)) {
          dependencyIssue(path, 'An installed dependency path could not be resolved.')
          target = undefined
        }
      }
    }
    if (target && !inside(target)) {
      dependencyIssue(path, 'An installed dependency link leaves the workspace.')
      target = undefined
    }
    diskPaths.set(path, target)
    return target
  }

  function stat(path: string) {
    try {
      return statSync(path, { bigint: true })
    } catch (error) {
      if (!missing(error)) throw error
      return undefined
    }
  }

  function fingerprint(entry: BigIntStats | undefined) {
    return entry && [entry.dev, entry.ino, entry.mode, entry.size, entry.mtimeNs, entry.ctimeNs].join(':')
  }

  const stats = new Map<string, BigIntStats | undefined>()
  function diskStat(path: string) {
    if (!stats.has(path)) {
      try {
        stats.set(path, stat(path))
      } catch {
        dependencyIssue(path, 'Installed compiler input could not be inspected.')
        stats.set(path, undefined)
      }
    }
    return stats.get(path)
  }

  function digest(bytes: string | Uint8Array) {
    return createHash('sha256').update(bytes).digest('hex')
  }

  function stableDependencyBytes(path: string) {
    const expected = fingerprint(diskStat(path))
    const actual = physicalPath(path)
    if (!actual || key(actual) !== key(path) || !expected || fingerprint(stat(path)) !== expected) {
      changed(path)
      return undefined
    }
    const bytes = readFileSync(path)
    if (physicalPath(path) !== actual || fingerprint(stat(path)) !== expected) {
      changed(path)
      return undefined
    }
    return bytes
  }

  function readDependency(path: string) {
    const bytes = stableDependencyBytes(path)
    if (!bytes) return undefined
    dependencyFiles.set(path, digest(bytes))
    return decode(bytes)
  }

  function readDependencyDirectory(path: string) {
    const entries = readdirSync(path, { withFileTypes: true })
    const fingerprint = JSON.stringify(
      entries
        .map((entry) => JSON.stringify([entry.name, entry.isDirectory(), entry.isSymbolicLink()]))
        .sort(),
    )
    return { entries, fingerprint }
  }

  function dependencyInventory() {
    for (const [path, original] of resolutions) {
      try {
        if (physicalPath(path) !== original) changed(path)
      } catch {
        changed(path)
      }
    }
    for (const [path, original] of stats) {
      if (!installed(path)) continue
      try {
        const actual = physicalPath(path)
        if ((actual && key(actual) !== key(path)) || fingerprint(stat(path)) !== fingerprint(original))
          changed(path)
      } catch {
        changed(path)
      }
    }
    for (const [path, original] of directoryReads) {
      try {
        const actual = physicalPath(path)
        if (!actual || key(actual) !== key(path) || readDependencyDirectory(path).fingerprint !== original)
          changed(path)
      } catch {
        changed(path)
      }
    }
    const files: Array<[string, string]> = []
    for (const [path, original] of dependencyFiles) {
      files.push([display(path), original])
      try {
        const bytes = stableDependencyBytes(path)
        if (!bytes || digest(bytes) !== original) changed(path)
      } catch {
        changed(path)
      }
    }
    files.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return { fileCount: files.length, sha256: digest(JSON.stringify(files)) }
  }

  function effective(path: string) {
    const normalized = absolute(path)
    if (checkSpecial(normalized)) return undefined
    if (listed.has(key(normalized)) || emitted.has(key(normalized))) return normalized
    const target = installed(normalized) ? installedPath(normalized) : normalized
    return target && !checkSpecial(target) ? target : undefined
  }

  function fileExists(path: string): boolean {
    const target = effective(path)
    if (!target) return false
    if (compilerAssets.has(key(target))) return readFile(target) !== undefined
    if (listed.has(key(target)) || emitted.has(key(target))) return true
    return installed(target) && diskStat(target)?.isFile() === true
  }

  function directoryExists(path: string): boolean {
    const target = effective(path)
    if (!target) return false
    if (key(target) === key(compilerPackage) || key(target) === key(compilerLib)) return true
    return tree.has(key(target)) || (installed(target) && diskStat(target)?.isDirectory() === true)
  }

  function readFile(path: string): string | undefined {
    const target = effective(path)
    if (!target) return undefined
    const id = key(target)
    const output = emitted.get(id)
    if (output !== undefined) return output
    if (texts.has(id)) return texts.get(id)
    const name = listed.get(id)
    const asset = compilerAssets.get(id)
    let text: string | undefined
    if (asset !== undefined) {
      try {
        if (key(physicalPath(asset) ?? '') !== key(asset))
          throw new Error('Missing or redirected compiler asset')
        text = decode(readFileSync(asset))
      } catch {
        report({
          code: 'worker',
          file: display(target),
          message:
            'A required file of the pinned TypeScript compiler could not be read from its installation.',
        })
      }
    } else if (name !== undefined) {
      const bytes = buffered.get(name) ?? readSnapshot([name]).get(name)
      buffered.delete(name)
      if (!bytes) throw new Error('The snapshot channel did not return ' + name + '.')
      try {
        text = decode(bytes)
      } catch {
        report({
          code: 'snapshot',
          file: name,
          message: 'A required snapshot blob could not be decoded as TypeScript text.',
        })
      }
    } else {
      try {
        if (installed(target) && diskStat(target)?.isFile()) {
          text = readDependency(target)
        } else if (!inside(target) && basename(target) !== 'package.json') {
          unsupported(target, 'A compiler input is outside the snapshot and installed dependency roots.')
        }
      } catch {
        dependencyIssue(target, 'An installed compiler input could not be read as TypeScript text.')
      }
    }
    texts.set(id, text)
    return text
  }

  function getDirectories(path: string): string[] {
    const target = effective(path)
    if (!target) return []
    const entries = tree.get(key(target))?.entries.directories ?? []
    if (!installed(target) || !diskStat(target)?.isDirectory()) return entries
    const names = new Set(entries)
    try {
      const actual = physicalPath(target)
      if (!actual || key(actual) !== key(target)) {
        changed(target)
        return entries
      }
      const observed = readDependencyDirectory(target)
      const { fingerprint } = observed
      if (directoryReads.has(target) && directoryReads.get(target) !== fingerprint) changed(target)
      else directoryReads.set(target, fingerprint)
      for (const entry of observed.entries) {
        if (
          entry.isDirectory() ||
          (entry.isSymbolicLink() && directoryExists(absolute(target + '/' + entry.name)))
        ) {
          names.add(entry.name)
        }
      }
    } catch {
      dependencyIssue(target, 'An installed dependency directory could not be listed.')
    }
    return [...names]
  }

  const system: ts.System = {
    args: [],
    newLine: '\n',
    useCaseSensitiveFileNames: caseSensitive,
    getCurrentDirectory: () => root,
    getExecutingFilePath: () => compilerLib + '/typescript.js',
    resolvePath: absolute,
    realpath: (path) => effective(path) ?? absolute(path),
    fileExists,
    directoryExists,
    readFile,
    getDirectories,
    readDirectory(path, extensions, excludes, includes, depth) {
      // An exact directory exclude can prune its children without pruning the
      // directory itself in matchFiles. Its unsupported contents are out of scope.
      const base = absolute(path)
      const exactExcludes = new Set(
        excludes
          ?.filter((pattern) => !/[*?]/.test(pattern))
          .map((pattern) => key(slash(resolve(base, pattern)))),
      )
      return matchFiles(
        base,
        extensions,
        excludes,
        includes,
        caseSensitive,
        root,
        depth,
        (candidate) => {
          const normalized = absolute(candidate)
          if (!inside(normalized))
            unsupported(normalized, 'A config include reaches outside the captured workspace.')
          if (exactExcludes.has(key(normalized)) || checkSpecial(normalized))
            return { files: [], directories: [] }
          return tree.get(key(normalized))?.entries ?? { files: [], directories: [] }
        },
        absolute,
      )
    },
    writeFile(path, text) {
      const target = absolute(path)
      if (!inside(target) || installed(target)) {
        unsupported(target, 'A referenced project would emit outside the snapshot source tree.')
      } else if (declaration.test(target) && !checkSpecial(target)) {
        const id = key(target)
        if (emitted.has(id) && emitted.get(id) !== text) {
          unsupported(target, 'Referenced projects produce different declarations at the same path.')
        }
        emitted.set(id, text)
        directory(slash(dirname(target)))
      }
    },
    createDirectory() {},
    write() {},
    exit(code) {
      throw new Error('Unexpected compiler exit (' + code + ').')
    },
  }

  function prefetch(paths: readonly string[]) {
    const pending = new Set<string>()
    for (const path of paths) {
      const target = effective(path)
      if (!target || emitted.has(key(target)) || texts.has(key(target))) continue
      const name = listed.get(key(target))
      if (name !== undefined && !buffered.has(name)) pending.add(name)
    }
    const names = [...pending]
    for (let first = 0; first < names.length; first += 32) {
      for (const [name, bytes] of readSnapshot(names.slice(first, first + 32))) buffered.set(name, bytes)
    }
  }

  return {
    absolute,
    canonical: (path: string) => key(absolute(path)),
    inside,
    display,
    system,
    prefetch,
    dependencyInventory,
    isSnapshotFile: (path: string) => listed.has(key(absolute(path))) && !special.has(key(absolute(path))),
    snapshotSourceName(path: string) {
      const target = effective(path)
      return target && !emitted.has(key(target)) ? listed.get(key(target)) : undefined
    },
  }
}
