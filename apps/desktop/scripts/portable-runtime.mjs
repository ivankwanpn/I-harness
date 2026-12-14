import path from 'node:path'
import { cp, copyFile, lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runtimeEntries } from '@ih-neo/local-session'

function inside(root, file) {
  const relative = path.relative(root, file)
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
  )
}
function packageName(name) {
  if (typeof name !== 'string' || !/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_][a-z0-9_.-]*$/i.test(name))
    throw Error('Invalid runtime package name')
  return name
}
async function locate(root, from, name) {
  const parts = packageName(name).split('/')
  for (let current = from; inside(root, current); current = path.dirname(current)) {
    if (path.basename(current) === 'node_modules') continue
    const directory = path.join(current, 'node_modules', ...parts)
    try {
      if (!(await lstat(path.join(directory, 'package.json'))).isFile())
        throw Error('Expected a regular package manifest')
      const actual = await realpath(directory)
      if (!inside(root, actual) || path.relative(actual, directory) !== '')
        throw Error('Runtime package is not physically contained: ' + name)
      return actual
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    }
    if (path.dirname(current) === current) break
  }
}
export async function copyRuntime(source, target, entries = runtimeEntries) {
  const root = await realpath(source),
    anchor = path.join(root, 'cli')
  const pending = entries.map((entry) => ({
    from: anchor,
    name: '@i-harness/' + entry.split('/')[0],
    optional: false,
  }))
  const packages = new Map()
  const typeFolders = new Set()
  for (let i = 0; i < pending.length; i++) {
    const { name, from, optional, version } = pending[i],
      directory = await locate(root, from, name)
    if (!directory) {
      if (optional) continue
      throw Error('Required runtime dependency is missing: ' + name + ' from ' + path.relative(root, from))
    }
    // Check each incoming edge even when an earlier parent selected the same directory.
    const prior = packages.get(directory)
    const manifest = prior ?? JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'))
    if (typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) && manifest.version !== version) {
      throw Error(
        name + ' requires ' + version + ' from ' + path.relative(root, from) + ', found ' + manifest.version,
      )
    }
    if (prior) continue
    if (typeof manifest.types === 'string' && /^(?:\.\/)?dist-types\//.test(manifest.types))
      typeFolders.add(directory)
    packages.set(directory, {
      name: manifest.name,
      version: manifest.version,
      path: path.relative(root, directory).split(path.sep).join('/'),
    })
    for (const dep of new Set(
      Object.keys({
        ...manifest.dependencies,
        ...manifest.peerDependencies,
        ...manifest.optionalDependencies,
      }),
    )) {
      pending.push({
        from: directory,
        name: dep,
        version:
          manifest.optionalDependencies?.[dep] ??
          manifest.dependencies?.[dep] ??
          manifest.peerDependencies?.[dep],
        optional:
          Object.hasOwn(manifest.optionalDependencies ?? {}, dep) ||
          (manifest.peerDependenciesMeta?.[dep]?.optional === true &&
            !Object.hasOwn(manifest.dependencies ?? {}, dep)),
      })
    }
  }
  await mkdir(path.join(target, 'cli'), { recursive: true })
  await copyFile(path.join(anchor, 'package.json'), path.join(target, 'cli', 'package.json'))
  for (const [sourceDir, info] of packages) {
    const dest = path.join(target, info.path)
    await mkdir(path.dirname(dest), { recursive: true })
    await cp(sourceDir, dest, {
      recursive: true,
      force: false,
      errorOnExist: true,
      async filter(file) {
        const relative = path.relative(sourceDir, file).split(path.sep)
        if (relative.includes('node_modules')) return false
        if (
          typeFolders.has(sourceDir) &&
          relative[0] === 'dist-types' &&
          /\.d\.[cm]?ts(?:\.map)?$/.test(file)
        )
          return false
        if (
          info.name.startsWith('@i-harness/') &&
          (relative.some((p) => ['test', 'tests', '__tests__', 'fixtures', 'e2e'].includes(p)) ||
            /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(relative.at(-1)))
        )
          return false
        if ((await lstat(file)).isSymbolicLink())
          throw Error('Unqualified symlink inside runtime package ' + info.name)
        return true
      },
    })
  }
  const from = createRequire(path.join(target, 'cli', 'package.json'))
  for (const entry of entries) {
    const resolved = await realpath(from.resolve('@i-harness/' + entry))
    if (!inside(target, resolved)) throw Error('Runtime entry resolved outside the portable: ' + entry)
  }
  return [...packages.values()].sort((a, b) => a.path.localeCompare(b.path))
}
