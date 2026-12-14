import { array, componentPath, digest, invalid, nonblank, object, url, webSchemes } from './input.ts'
import type { JsonObject } from './input.ts'
import type { DocumentProvenance, DshCatalog, DshEntry, DshVersion } from './types.ts'

const packagePattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
const semverPattern =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/u

function localized(value: unknown, path: string): string {
  if (typeof value === 'string') return nonblank(value, path)
  const texts = object(value, path)
  for (const [locale, text] of Object.entries(texts)) {
    if (!/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/u.test(locale)) invalid(path, 'invalid language identifier')
    nonblank(text, path + '.' + locale)
  }
  return nonblank(texts.en, path + '.en')
}

function parseVersion(value: unknown, path: string, name: string): DshVersion {
  const data = object(value, path)
  const version = nonblank(data.version, path + '.version')
  const match = semverPattern.exec(version)
  if (!match || match[1]?.split('.').some((part) => /^0[0-9]+$/u.test(part))) {
    invalid(path + '.version', 'expected an exact SemVer version')
  }
  const publishTimestamp = data.publishTimestamp
  if (
    typeof publishTimestamp !== 'number' ||
    !Number.isInteger(publishTimestamp) ||
    publishTimestamp < 0 ||
    publishTimestamp >= 1e11
  ) {
    invalid(path + '.publishTimestamp', 'expected a Unix timestamp in seconds')
  }
  const engines = Object.hasOwn(data, 'engines') ? object(data.engines, path + '.engines') : {}
  const dshEngine = Object.hasOwn(engines, 'dsh') ? nonblank(engines.dsh, path + '.engines.dsh') : undefined
  const sourcePath = path + '.source'
  const source = object(data.source, sourcePath)
  const metadata = { version, publishTimestamp, ...(dshEngine === undefined ? {} : { dshEngine }) }
  if (source.type === 'npm') {
    const registry = Object.hasOwn(source, 'registry')
      ? url(source.registry, sourcePath + '.registry', webSchemes)
      : undefined
    return {
      ...metadata,
      source: { kind: 'npm', package: name, version, ...(registry === undefined ? {} : { registry }) },
    }
  }
  if (source.type === 'git') {
    const locator = url(source.url, sourcePath + '.url', ['https:'])
    const parsed = new URL(locator)
    if (
      parsed.href !== locator ||
      parsed.pathname.split('/').slice(1).length < 2 ||
      parsed.pathname
        .split('/')
        .slice(1)
        .some((segment) => !segment) ||
      /\.(?:tgz|tar\.gz)$/u.test(parsed.pathname)
    ) {
      invalid(sourcePath + '.url', 'expected a canonical HTTPS repository URL')
    }
    const commit = digest(source.commit, sourcePath + '.commit', 40)
    if (source.commit !== commit) invalid(sourcePath + '.commit', 'expected a lowercase Git commit')
    const directory = Object.hasOwn(source, 'path') ? nonblank(source.path, sourcePath + '.path') : undefined
    if (
      directory !== undefined &&
      (!/^[a-z0-9._@+-]+(?:\/[a-z0-9._@+-]+)*$/iu.test(directory) ||
        componentPath(directory, sourcePath + '.path', false) !== directory)
    ) {
      invalid(sourcePath + '.path', 'expected a contained package directory')
    }
    return {
      ...metadata,
      source: {
        kind: 'git',
        locator,
        revision: 'git:' + commit,
        ...(directory === undefined ? {} : { path: directory }),
      },
    }
  }
  return invalid(sourcePath + '.type', 'expected npm or git')
}

export function parseDshV1(data: JsonObject, provenance: DocumentProvenance): DshCatalog {
  if (!provenance.path.endsWith('.json')) invalid('$input.path', 'expected a DSH JSON index path')
  if (data.format !== 1) invalid('$.format', 'expected DSH index format 1')
  const title = localized(data.title, '$.title')
  const description = Object.hasOwn(data, 'description')
    ? localized(data.description, '$.description')
    : undefined
  const names = new Set<string>()
  const entries = array(data.plugins, '$.plugins').map((value, index): DshEntry => {
    const path = '$.plugins[' + index + ']'
    const plugin = object(value, path)
    const name = nonblank(plugin.name, path + '.name')
    if (
      name.length > 214 ||
      !packagePattern.test(name) ||
      name === 'node_modules' ||
      name === 'favicon.ico'
    ) {
      invalid(path + '.name', 'invalid npm package name')
    }
    if (names.has(name)) invalid(path + '.name', 'duplicate package name')
    names.add(name)
    const title = Object.hasOwn(plugin, 'title') ? localized(plugin.title, path + '.title') : name
    const description = Object.hasOwn(plugin, 'description')
      ? localized(plugin.description, path + '.description')
      : undefined
    const versionValues = array(plugin.versions, path + '.versions')
    if (!versionValues.length) invalid(path + '.versions', 'expected at least one version')
    const seen = new Set<string>()
    const versions = versionValues.map((item, versionIndex) => {
      const versionPath = path + '.versions[' + versionIndex + ']'
      const parsed = parseVersion(item, versionPath, name)
      if (seen.has(parsed.version)) invalid(versionPath + '.version', 'duplicate version')
      seen.add(parsed.version)
      return parsed
    })
    return {
      name,
      title,
      ...(description === undefined ? {} : { description }),
      versions,
      capabilities: [{ field: 'dsh.bundle', declaredIn: 'catalog', neo: 'unsupported' }],
      neoRuntime: 'incompatible-dsh-bundle',
    }
  })
  return {
    format: 'dsh-v1',
    name: provenance.sourceId,
    title,
    ...(description === undefined ? {} : { description }),
    provenance,
    entries,
  }
}
