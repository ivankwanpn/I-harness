import fs from 'node:fs'
import path from 'node:path'
import { isBuiltin } from 'node:module'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { moduleImports } from './module-imports.mjs'

const ignored = new Set(['node_modules', 'test', 'tests', '__tests__', 'fixtures', 'dist', 'build', 'out', 'coverage'])
const hostIO = new Set(['fs', 'net', 'tls', 'http', 'https', 'http2', 'dgram', 'child_process', 'worker_threads'])

function sourceFiles(dir) {
  const result = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || ignored.has(entry.name)) continue
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) result.push(...sourceFiles(p))
    if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(p) && !/\.(?:test|spec|config)\.[cm]?[jt]sx?$/.test(p)) result.push(p)
  }
  return result
}

function workspacePackages(root) {
  const packages = new Map()
  for (const family of ['packages', 'apps']) {
    if (!fs.existsSync(path.join(root, family))) continue
    for (const entry of fs.readdirSync(path.join(root, family), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(root, family, entry.name), filename = path.join(dir, 'package.json')
      if (!fs.existsSync(filename)) throw Error('Missing package.json: ' + path.relative(root, dir))
      const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'))
      if (!manifest.name || packages.has(manifest.name)) throw Error('Missing or duplicate package name in ' + filename)
      const declared = new Set(Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies }))
      const role = family === 'apps' ? 'host' : entry.name === 'core' || entry.name === 'contracts' ? entry.name : 'feature'
      packages.set(manifest.name, { ...manifest, dir, declared, role })
    }
  }
  return packages
}

function boundaryReason(from, targetName, target) {
  if (targetName === from.name) return
  if (from.role === 'contracts') return 'Shared contracts must stand alone.'
  if (from.role === 'core' && target?.role !== 'contracts') return 'The core accepts an implementation through a port. Wire it in an app.'
  if (from.role !== 'host' && target?.role === 'host') return 'A package cannot depend on an application.'
}

function exportsSubpath(manifest, subpath) {
  if (!subpath) return true
  const exports = manifest.exports
  if (!exports || typeof exports !== 'object') return false
  const key = '.' + subpath
  if (Object.hasOwn(exports, key)) return exports[key] !== null
  const pattern = Object.keys(exports).filter(name => {
    const [start, end] = name.split('*')
    return end !== undefined && key.startsWith(start) && key.endsWith(end) && key.length >= start.length + end.length
  }).sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)[0]
  return pattern !== undefined && exports[pattern] !== null
}

function contains(dir, file) {
  const relative = path.relative(dir, file)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

function resolutionOptions(dir, root, cache) {
  const config = ts.findConfigFile(dir, name => contains(root, name) && ts.sys.fileExists(name))
  if (cache.has(config)) return cache.get(config)
  let options = { moduleResolution: ts.ModuleResolutionKind.Bundler }
  if (config) {
    const result = ts.readConfigFile(config, ts.sys.readFile)
    if (result.error) throw Error('Cannot read ' + config)
    // Only resolution options are needed. Package discovery already owns file traversal.
    const parsed = ts.parseJsonConfigFileContent(result.config, { ...ts.sys, readDirectory: () => [] }, path.dirname(config))
    options = { ...options, ...parsed.options }
  }
  cache.set(config, options)
  return options
}

export function checkBoundaries(root) {
  const packages = workspacePackages(root), issues = new Set(), graph = new Map(), settings = new Map()
  const location = p => path.relative(root, p).split(path.sep).join('/')
  for (const pkg of packages.values()) {
    const edges = new Set(), constrained = pkg.role === 'core' || pkg.role === 'contracts'
    graph.set(pkg.name, edges)
    const inspect = (spec, file, line, typeOnly) => {
      const site = location(file) + ':' + line
      if (spec === undefined) {
        if (constrained) issues.add(site + ': Choose runtime modules in the app, outside ' + pkg.name)
        return
      }
      if (spec.startsWith('.') || path.isAbsolute(spec)) {
        const target = path.resolve(path.dirname(file), spec)
        if (!contains(pkg.dir, target)) issues.add(site + ': Cross-package file path ' + spec)
        return
      }
      if (isBuiltin(spec)) {
        if (constrained && hostIO.has(spec.replace(/^node:/, '').split('/')[0])) issues.add(site + ': Host I/O must be supplied through a port: ' + spec)
        return
      }
      const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
      const target = packages.get(name)
      if (!target && !name.startsWith('@i-harness/')) {
        const resolved = ts.resolveModuleName(spec, file, resolutionOptions(pkg.dir, root, settings), ts.sys).resolvedModule
        if (resolved && !resolved.isExternalLibraryImport && contains(root, resolved.resolvedFileName)) {
          if (!contains(pkg.dir, resolved.resolvedFileName)) issues.add(site + ': Alias reaches another package by file path ' + spec)
          return
        }
      }
      const reason = boundaryReason(pkg, name, target)
      if (reason) issues.add(site + ': ' + name + '. ' + reason)
      if (target && name !== pkg.name && !typeOnly) edges.add(name)
      if ((target || name.startsWith('@i-harness/') || name.startsWith('@ih-neo/')) && name !== pkg.name) {
        if (!pkg.declared.has(name) && !(typeOnly && name in (pkg.devDependencies ?? {}))) issues.add(site + ': Undeclared workspace dependency ' + name)
        const subpath = spec.slice(name.length)
        if (/(?:^|\/)(?:src|internal|dist)(?:\/|$)/.test(subpath) || target && !exportsSubpath(target, subpath)) issues.add(site + ': Use the public package entry for ' + spec)
      }
    }
    for (const dependency of pkg.declared) {
      const target = packages.get(dependency), reason = boundaryReason(pkg, dependency, target)
      if (reason) issues.add(location(pkg.dir) + '/package.json: ' + dependency + '. ' + reason)
      if (target && dependency !== pkg.name) edges.add(dependency)
    }
    for (const file of sourceFiles(pkg.dir)) {
      for (const ref of moduleImports(file, fs.readFileSync(file, 'utf8'))) {
        inspect(ref.specifier, file, ref.line, ref.typeOnly)
      }
    }
  }

  const complete = new Set(), stack = []
  function visit(name) {
    if (complete.has(name)) return
    const start = stack.indexOf(name)
    if (start !== -1) {
      issues.add('Workspace dependency cycle: ' + [...stack.slice(start), name].join(' -> '))
      return
    }
    stack.push(name)
    for (const target of graph.get(name)) visit(target)
    stack.pop()
    complete.add(name)
  }
  for (const name of packages.keys()) visit(name)
  return { packages: packages.size, corePresent: [...packages.values()].some(p => p.role === 'core'), issues: [...issues].sort() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkBoundaries(path.resolve(process.argv[2] ?? '.'))
  for (const issue of result.issues) console.error(issue)
  console.log(`Neo workspace packages: ${result.packages}. Core present: ${result.corePresent}. Violations: ${result.issues.length}.`)
  process.exitCode = result.issues.length ? 1 : 0
}
