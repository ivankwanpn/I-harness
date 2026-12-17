import fs from 'node:fs'
import path from 'node:path'
import { isBuiltin } from 'node:module'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { moduleCoupling, moduleImports } from './module-imports.mjs'
import legacyRuntimeDebt from '../packages/local-session/src/legacy-runtime-debt.json' with { type: 'json' }

const ignored = new Set(['node_modules', 'test', 'tests', '__tests__', 'fixtures', 'dist', 'build', 'out', 'coverage'])
const hostIO = new Set(['fs', 'net', 'tls', 'http', 'https', 'http2', 'dgram', 'child_process', 'worker_threads'])
const LEGACY_PREFIX = '@i-harness/'
const LEGACY_REGISTRY = 'packages/local-session/src/legacy-runtime-debt.json'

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

function loadLegacyDebt(root) {
  const filename = path.join(root, LEGACY_REGISTRY)
  const fromRoot = fs.existsSync(filename)
  let raw = legacyRuntimeDebt
  if (fromRoot) {
    try {
      raw = JSON.parse(fs.readFileSync(filename, 'utf8'))
    } catch (error) {
      throw Error('Cannot read legacy runtime debt registry ' + LEGACY_REGISTRY + ': ' + error.message)
    }
  }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries))
    throw Error('Invalid legacy runtime debt registry: entries must be an array')
  const entries = new Map()
  const adapterKeys = new Set()
  for (const entry of raw.entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim())
      throw Error('Invalid legacy runtime debt registry: every entry needs a non-empty id')
    if (entries.has(entry.id)) throw Error('Duplicate legacy runtime debt entry: ' + entry.id)
    if (entry.adapter !== undefined) {
      const { key, factory, protocol } = entry.adapter ?? {}
      if (
        typeof key !== 'string' ||
        typeof factory !== 'string' ||
        typeof protocol !== 'string' ||
        adapterKeys.has(key)
      )
        throw Error('Invalid legacy protocol adapter entry: ' + entry.id)
      adapterKeys.add(key)
    }
    entries.set(entry.id, entry)
  }
  const retiredIds = new Set()
  for (const id of raw.retiredEntryIds ?? []) {
    if (typeof id !== "string" || !id.trim()) throw Error("Invalid legacy runtime debt registry: retired ids must be non-empty strings")
    if (retiredIds.has(id)) throw Error("Duplicate retired legacy runtime debt entry: " + id)
    if (entries.has(id)) throw Error("Retired legacy runtime id is still registered: " + id)
    retiredIds.add(id)
  }
  const existingReferences = new Map()
  for (const ref of raw.existingReferences ?? []) {
    if (
      !ref ||
      typeof ref.file !== 'string' ||
      typeof ref.kind !== 'string' ||
      typeof ref.target !== 'string' ||
      !Number.isInteger(ref.count) ||
      ref.count < 1
    )
      throw Error('Invalid legacy runtime debt registry reference')
    const key = ref.file + '\0' + ref.kind + '\0' + ref.target
    existingReferences.set(key, (existingReferences.get(key) ?? 0) + ref.count)
  }
  const debtCeiling =
    Number.isInteger(raw.debtCeiling) && raw.debtCeiling >= 0 ? raw.debtCeiling : entries.size
  return {
    ids: new Set(entries.keys()),
    retiredIds,
    existingReferences,
    debtCeiling,
    fromRoot,
  }
}

function isPathLikeModuleExpression(expression) {
  if (/^(?:\.\.?\/|\/|`\.\.?\/)/.test(expression)) return true
  return /\b(?:pathToFileURL|fileURLToPath|createRequire)\b|new\s+URL\b|\bpath\.(?:join|resolve|dirname|normalize)\b|\.href\b/.test(
    expression,
  )
}

export function checkBoundaries(root) {
  const packages = workspacePackages(root), issues = new Set(), graph = new Map(), settings = new Map()
  const location = p => path.relative(root, p).split(path.sep).join('/')
  const legacy = loadLegacyDebt(root)
  // Retired ids stay in the detector vocabulary: a later literal load("settings")
  // (or any other retired entry) must be reported, not silently ignored.
  const knownLegacyIds = new Set([
    ...legacyRuntimeDebt.entries.map(entry => entry.id),
    ...(legacyRuntimeDebt.retiredEntryIds ?? []),
    ...legacy.ids,
    ...legacy.retiredIds,
  ])
  const legacyDebt = legacy.fromRoot ? legacy.ids.size : 0
  if (legacy.ids.size > legacy.debtCeiling)
    issues.add(
      LEGACY_REGISTRY +
        ': Legacy runtime debt increased from ' +
        legacy.debtCeiling +
        ' to ' +
        legacy.ids.size +
        '. Existing debt may only decrease; remove migrated entries instead of adding new ones.',
    )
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
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const dependency of Object.keys(pkg[field] ?? {})) {
        if (!dependency.startsWith(LEGACY_PREFIX)) continue
        issues.add(
          location(path.join(pkg.dir, 'package.json')) +
            ': ' +
            dependency +
            '. Legacy @i-harness manifest dependencies are forbidden; declare a Neo public contract or inject the service.',
        )
      }
    }
    for (const file of sourceFiles(pkg.dir)) {
      const text = fs.readFileSync(file, 'utf8')
      for (const ref of moduleImports(file, text)) {
        inspect(ref.specifier, file, ref.line, ref.typeOnly)
      }
      const site = location(file)
      const { legacyReferences, computedLoads } = moduleCoupling(file, text, knownLegacyIds)
      const observed = new Map()
      for (const ref of legacyReferences) {
        const key = site + '\0' + ref.kind + '\0' + ref.target
        const count = (observed.get(key) ?? 0) + 1
        observed.set(key, count)
        const retiredOrUnknown = ref.kind === 'runtime-load' && !legacy.ids.has(ref.target)
        const allowed = !retiredOrUnknown && legacy.fromRoot ? (legacy.existingReferences.get(key) ?? 0) : 0
        if (!retiredOrUnknown && count <= allowed) continue
        issues.add(
          site +
            ':' +
            ref.line +
            ': Unregistered legacy runtime reference (' +
            ref.kind +
            ' ' +
            ref.detail +
            '). Legacy @i-harness runtime debt may only decrease; use a Neo public contract or inject the service.',
        )
      }
      for (const ref of computedLoads) {
        if (ref.legacy || pkg.role !== 'feature') continue
        const expression = ref.expression.trim()
        if (isPathLikeModuleExpression(expression)) continue
        issues.add(
          site +
            ':' +
            ref.line +
            ': Computed module load (' +
            ref.kind +
            ' ' +
            expression +
            ') must be a statically declared public dependency; inject implementations at the app.',
        )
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
  return {
    packages: packages.size,
    corePresent: [...packages.values()].some(p => p.role === 'core'),
    issues: [...issues].sort(),
    legacyDebt,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkBoundaries(path.resolve(process.argv[2] ?? '.'))
  for (const issue of result.issues) console.error(issue)
  console.log(`Neo workspace packages: ${result.packages}. Core present: ${result.corePresent}. Violations: ${result.issues.length}. Legacy runtime debt: ${result.legacyDebt}.`)
  process.exitCode = result.issues.length ? 1 : 0
}
