import { parseDshV1 } from './dsh.ts'
import {
  array,
  componentPath,
  digest,
  invalid,
  MarketParseError,
  nonblank,
  object,
  optionalText,
  readJson,
  sameSnapshot,
  url,
  webSchemes,
} from './input.ts'
import type { JsonObject } from './input.ts'
import { capabilities, codexInterface, parsePluginManifest, pluginName } from './manifest.ts'
import type {
  CodexPolicy,
  MarketplaceCatalog,
  MarketplaceFormat,
  PinnedDocument,
  PluginCatalog,
  PluginEntry,
  PluginManifest,
  PluginSource,
} from './types.ts'

const claudePath = '.claude-plugin/marketplace.json'
const codexPaths = new Set([
  '.agents/plugins/marketplace.json',
  '.agents/plugins/api_marketplace.json',
  claudePath,
])
const githubRepo = /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/iu

function gitLocator(value: unknown, path: string, shorthand: boolean): string {
  const locator = nonblank(value, path)
  if (shorthand && githubRepo.test(locator) && !locator.endsWith('/.') && !locator.endsWith('/..'))
    return locator
  if (/^git@[a-z0-9][a-z0-9.-]*:[a-z0-9_./-]+$/iu.test(locator)) return locator
  return url(locator, path, [...webSchemes, 'ssh:'])
}

function parseSource(
  value: unknown,
  path: string,
  format: PluginCatalog['format'],
  revision: string,
  pluginRoot: string | undefined,
): PluginSource {
  if (typeof value === 'string') {
    if (
      format === 'claude-code' &&
      pluginRoot !== undefined &&
      !value.startsWith('./') &&
      !value.includes('/')
    ) {
      const entryPath = componentPath(value, path, false)
      return { kind: 'local', path: pluginRoot === '.' ? entryPath : pluginRoot + '/' + entryPath, revision }
    }
    return { kind: 'local', path: componentPath(value, path, true, true), revision }
  }
  const data = object(value, path)
  const claude = format === 'claude-code'
  const kind = data.source
  if (!claude && kind === 'local') {
    return { kind: 'local', path: componentPath(data.path, path + '.path', true, true), revision }
  }
  if (kind === 'url' || kind === 'git-subdir' || (claude && kind === 'github')) {
    const locator =
      kind === 'github'
        ? nonblank(data.repo, path + '.repo')
        : gitLocator(data.url, path + '.url', kind === 'git-subdir' || !claude)
    if (
      kind === 'github' &&
      (!githubRepo.test(locator) || locator.endsWith('/.') || locator.endsWith('/..'))
    ) {
      invalid(path + '.repo', 'expected a GitHub owner/repository')
    }
    const directory =
      kind === 'git-subdir' || (!claude && Object.hasOwn(data, 'path'))
        ? componentPath(data.path, path + '.path', false)
        : undefined
    const ref = Object.hasOwn(data, 'ref') ? nonblank(data.ref, path + '.ref') : undefined
    const sha = Object.hasOwn(data, 'sha') ? digest(data.sha, path + '.sha', 40) : undefined
    return {
      kind: 'git',
      locator,
      ...(directory === undefined ? {} : { path: directory }),
      ...(ref === undefined ? {} : { ref }),
      ...(sha === undefined ? {} : { revision: 'git:' + sha }),
    }
  }
  if (kind === 'npm') {
    const packageSpec = nonblank(data.package, path + '.package')
    if (claude && packageSpec.startsWith('https://')) {
      url(packageSpec, path + '.package', ['https:'])
    } else if (
      !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-z0-9.+~^*<>= -]+)?$/iu.test(packageSpec)
    ) {
      invalid(path + '.package', 'expected a registry package specification')
    }
    const version = Object.hasOwn(data, 'version') ? nonblank(data.version, path + '.version') : undefined
    const registry = Object.hasOwn(data, 'registry')
      ? url(data.registry, path + '.registry', webSchemes)
      : undefined
    return {
      kind,
      package: packageSpec,
      ...(version === undefined ? {} : { version }),
      ...(registry === undefined ? {} : { registry }),
    }
  }
  if (claude && kind === 'archive') {
    const locator = url(data.url, path + '.url', ['https:'])
    const sha256 = Object.hasOwn(data, 'sha256') ? digest(data.sha256, path + '.sha256') : undefined
    return { kind, url: locator, ...(sha256 === undefined ? {} : { sha256 }) }
  }
  if (claude && kind === 'command') {
    const command = nonblank(data.command, path + '.command')
    if (!/^[ -~]{1,500}$/u.test(command) || / {4}/u.test(command))
      invalid(path + '.command', 'invalid command declaration')
    const timeout = data.timeout
    if (
      timeout !== undefined &&
      (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > 600)
    ) {
      invalid(path + '.timeout', 'expected an integer from 1 to 600')
    }
    if (data.mode !== undefined && data.mode !== 'copy' && data.mode !== 'link')
      invalid(path + '.mode', 'expected copy or link')
    return { kind }
  }
  return invalid(path + '.source', 'unsupported plugin source type')
}

function parsePolicy(value: unknown, path: string): CodexPolicy {
  const { installation, authentication, products } = object(value, path)
  if (
    installation !== undefined &&
    installation !== 'AVAILABLE' &&
    installation !== 'INSTALLED_BY_DEFAULT' &&
    installation !== 'NOT_AVAILABLE'
  ) {
    invalid(path + '.installation', 'unknown Codex installation policy')
  }
  if (authentication !== undefined && authentication !== 'ON_INSTALL' && authentication !== 'ON_USE') {
    invalid(path + '.authentication', 'unknown Codex authentication policy')
  }
  return {
    ...(installation === undefined ? {} : { installation }),
    ...(authentication === undefined ? {} : { authentication }),
    ...(products === undefined
      ? {}
      : {
          products: array(products, path + '.products').map((value, index) =>
            nonblank(value, path + '.products[' + index + ']'),
          ),
        }),
  }
}

function parseEntry(
  raw: unknown,
  path: string,
  format: PluginCatalog['format'],
  revision: string,
  pluginRoot: string | undefined,
): PluginEntry {
  const data = object(raw, path)
  const name = pluginName(data.name, path + '.name')
  const source = parseSource(data.source, path + '.source', format, revision, pluginRoot)
  const display = format === 'codex' ? codexInterface(data, path) : {}
  const title =
    (format === 'claude-code' ? optionalText(data.displayName, path + '.displayName') : display.title) ?? name
  const description = optionalText(data.description, path + '.description') ?? display.description
  const version = optionalText(data.version, path + '.version')
  const category = optionalText(data.category, path + '.category')
  const policy =
    format === 'codex' && Object.hasOwn(data, 'policy')
      ? parsePolicy(data.policy, path + '.policy')
      : undefined
  const declarations = capabilities(data, format, 'catalog', path)
  if (source.kind === 'command')
    declarations.push({ field: 'source.command', declaredIn: 'catalog', neo: 'unsupported' })
  return {
    name,
    title,
    source,
    capabilities: declarations,
    neoRuntime: 'unsupported',
    ...(description === undefined ? {} : { description }),
    ...(version === undefined ? {} : { version }),
    ...(category === undefined ? {} : { category }),
    ...(policy === undefined ? {} : { policy }),
  }
}

export function parseMarketplace(
  format: 'dsh-v1',
  input: PinnedDocument,
): Extract<MarketplaceCatalog, { format: 'dsh-v1' }>
export function parseMarketplace(format: PluginCatalog['format'], input: PinnedDocument): PluginCatalog
export function parseMarketplace(format: MarketplaceFormat, input: PinnedDocument): MarketplaceCatalog
export function parseMarketplace(format: MarketplaceFormat, input: PinnedDocument): MarketplaceCatalog {
  const { data, provenance } = readJson(input)
  if (format === 'dsh-v1') return parseDshV1(data, provenance)
  if (format === 'claude-code') {
    if (provenance.path !== claudePath) invalid('$input.path', 'expected .claude-plugin/marketplace.json')
    nonblank(object(data.owner, '$.owner').name, '$.owner.name')
  } else if (format !== 'codex' || !codexPaths.has(provenance.path)) {
    invalid('$input.path', 'expected a documented Codex marketplace path')
  }
  const metadata =
    format === 'claude-code' && Object.hasOwn(data, 'metadata') ? object(data.metadata, '$.metadata') : {}
  const pluginRoot = Object.hasOwn(metadata, 'pluginRoot')
    ? componentPath(metadata.pluginRoot, '$.metadata.pluginRoot', false, true)
    : undefined
  const name = pluginName(data.name, '$.name')
  const display = format === 'codex' ? codexInterface(data, '$') : {}
  const description =
    optionalText(data.description, '$.description') ??
    optionalText(metadata.description, '$.metadata.description') ??
    display.description
  const version =
    optionalText(data.version, '$.version') ?? optionalText(metadata.version, '$.metadata.version')

  const entries: PluginEntry[] = []
  const rejectedEntries: { index: number; path: string; message: string }[] = []
  const names = new Set<string>()
  for (const [index, raw] of array(data.plugins, '$.plugins').entries()) {
    const path = '$.plugins[' + index + ']'
    try {
      const entry = parseEntry(raw, path, format, provenance.revision, pluginRoot)
      if (names.has(entry.name)) invalid(path + '.name', 'duplicate plugin name')
      names.add(entry.name)
      entries.push(entry)
    } catch (error) {
      if (!(error instanceof MarketParseError)) throw error
      rejectedEntries.push({ index, path: error.path, message: error.detail })
    }
  }
  return {
    format,
    name,
    title: display.title ?? name,
    provenance,
    entries,
    rejectedEntries,
    ...(description === undefined ? {} : { description }),
    ...(version === undefined ? {} : { version }),
  }
}

export function parseLocalPluginManifest(
  catalog: PluginCatalog,
  entryName: string,
  input: PinnedDocument,
): PluginManifest {
  const entry = catalog.entries.find((item) => item.name === entryName)
  if (entry?.source.kind !== 'local') invalid('$entry', 'expected a catalog entry with a local source')
  const manifest = parsePluginManifest(input)
  if (!sameSnapshot(catalog.provenance, manifest.provenance)) {
    invalid('$input.revision', 'manifest and catalog must share a pinned snapshot')
  }
  if (manifest.packageRoot !== entry.source.path)
    invalid('$input.path', "manifest is outside the catalog entry's package root")
  if (catalog.format === 'claude-code' && manifest.format !== 'claude-code') {
    invalid('$input.path', 'expected a Claude Code manifest for this catalog')
  }
  if (catalog.format === 'codex' && manifest.name !== entry.name) {
    invalid('$.name', 'manifest name does not match the Codex catalog entry')
  }
  return manifest
}
