import {
  array,
  componentPath,
  digest,
  invalid,
  isObject,
  nonblank,
  object,
  optionalText,
  readDocument,
  readJson,
  sameSnapshot,
} from './input.ts'
import type { JsonObject } from './input.ts'
import type {
  Capability,
  LocalSkillMetadata,
  ManifestFormat,
  PinnedDocument,
  PluginManifest,
  ReviewedSkill,
} from './types.ts'

const portableSchema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
const namePattern = /^[a-z0-9][a-z0-9._-]*$/iu
const skillPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

export function pluginName(value: unknown, path: string): string {
  const name = nonblank(value, path)
  if (!namePattern.test(name) || name.includes('..')) invalid(path, 'invalid plugin or marketplace name')
  return name
}

type DeclarationShape = 'paths' | 'path' | 'paths-or-object' | 'mixed-list' | 'object' | 'array'

const claudeFields: Readonly<Record<string, DeclarationShape>> = {
  skills: 'paths',
  commands: 'paths-or-object',
  agents: 'paths',
  hooks: 'mixed-list',
  mcpServers: 'mixed-list',
  lspServers: 'mixed-list',
  outputStyles: 'paths',
  workflows: 'paths',
  themes: 'paths',
  monitors: 'mixed-list',
  userConfig: 'object',
  channels: 'array',
  dependencies: 'array',
  network: 'object',
  settings: 'object',
  types: 'path',
}

const codexFields: Readonly<Record<string, DeclarationShape>> = {
  skills: 'paths',
  commands: 'paths',
  hooks: 'mixed-list',
  mcpServers: 'paths-or-object',
  apps: 'path',
  onboardingSkill: 'path',
}

const openAiFields: Readonly<Record<string, DeclarationShape>> = {
  hooks: 'mixed-list',
  apps: 'path',
  onboardingSkill: 'path',
}

function validateDeclaration(
  value: unknown,
  shape: DeclarationShape,
  path: string,
  allowRoot: boolean,
): void {
  if (shape === 'object' || shape === 'array') {
    if (shape === 'object' ? !isObject(value) : !Array.isArray(value)) {
      invalid(path, 'expected an ' + shape)
    }
    return
  }
  const inline = shape === 'paths-or-object' || shape === 'mixed-list'
  if (inline && isObject(value)) return
  const acceptsList =
    shape === 'paths' || shape === 'mixed-list' || (shape === 'paths-or-object' && path.endsWith('.commands'))
  const values = acceptsList && Array.isArray(value) ? value : [value]
  values.forEach((item, index) => {
    if (shape === 'mixed-list' && isObject(item)) return
    componentPath(item, values === value ? path + '[' + index + ']' : path, true, allowRoot)
  })
}

export function capabilities(
  data: JsonObject,
  format: ManifestFormat,
  declaredIn: Capability['declaredIn'],
  path: string,
): Capability[] {
  const result: Capability[] = []
  function collect(
    values: JsonObject,
    fields: Readonly<Record<string, DeclarationShape>>,
    prefix = '',
  ): void {
    for (const [key, shape] of Object.entries(fields)) {
      if (!Object.hasOwn(values, key)) continue
      const field = prefix + key
      const fieldPath = path + '.' + field
      if (format === 'claude-code' && declaredIn === 'catalog' && field === 'hooks') {
        object(values[key], fieldPath)
      } else {
        validateDeclaration(values[key], shape, fieldPath, key === 'skills')
      }
      result.push({ field, declaredIn, neo: key === 'skills' ? 'skill-review-required' : 'unsupported' })
    }
  }

  if (format === 'claude-code') {
    collect(data, claudeFields)
    if (Object.hasOwn(data, 'experimental')) {
      collect(
        object(data.experimental, path + '.experimental'),
        {
          themes: 'paths',
          monitors: 'mixed-list',
          evals: 'paths',
        },
        'experimental.',
      )
    }
    if (declaredIn === 'catalog' && Object.hasOwn(data, 'headersHelper')) {
      nonblank(data.headersHelper, path + '.headersHelper')
      result.push({ field: 'headersHelper', declaredIn, neo: 'unsupported' })
    }
  }
  function collectLabels(values: JsonObject, prefix = ''): void {
    if (!Object.hasOwn(values, 'interface')) return
    const field = prefix + 'interface.capabilities'
    const card = object(values.interface, path + '.' + prefix + 'interface')
    if (!Object.hasOwn(card, 'capabilities')) return
    array(card.capabilities, path + '.' + field).forEach((value, index) => {
      const label = nonblank(value, path + '.' + field + '[' + index + ']')
      result.push({ field, label, declaredIn, neo: 'unknown' })
    })
  }

  if (format === 'codex') {
    collect(data, codexFields)
    collectLabels(data)
  }

  if (Object.hasOwn(data, 'extensions')) {
    const extensions = object(data.extensions, path + '.extensions')
    for (const [key, value] of Object.entries(extensions)) {
      if (format === 'agent-plugins' && key === 'com.openai') {
        const settings = object(value, path + '.extensions.com.openai')
        collect(settings, openAiFields, 'extensions.com.openai.')
        collectLabels(settings, 'extensions.com.openai.')
      } else {
        if (format === 'agent-plugins') object(value, path + '.extensions')
        // Extension names are display hints; nested extension data stays private.
        const namespace = /^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(key) ? '.' + key : ''
        const field = 'extensions' + namespace
        if (!result.some((capability) => capability.field === field)) {
          result.push({ field, declaredIn, neo: 'unknown' })
        }
      }
    }
  }
  return result
}

export function codexInterface(
  data: JsonObject,
  path: string,
): {
  title?: string
  description?: string
} {
  if (!Object.hasOwn(data, 'interface')) return {}
  const card = object(data.interface, path + '.interface')
  const title = optionalText(card.displayName, path + '.interface.displayName')
  const short = optionalText(card.shortDescription, path + '.interface.shortDescription')
  const long = optionalText(card.longDescription, path + '.interface.longDescription')
  const description = short ?? long
  return { ...(title === undefined ? {} : { title }), ...(description === undefined ? {} : { description }) }
}

function manifestLocation(path: string): { format: ManifestFormat; packageRoot: string } {
  const parts = path.split('/')
  if (parts.pop() !== 'plugin.json') invalid('$input.path', 'expected a documented plugin.json')
  const directory = parts.at(-1)
  if (directory === '.claude-plugin' || directory === '.codex-plugin') {
    parts.pop()
    return {
      format: directory === '.claude-plugin' ? 'claude-code' : 'codex',
      packageRoot: parts.join('/') || '.',
    }
  }
  return { format: 'agent-plugins', packageRoot: parts.join('/') || '.' }
}

export function parsePluginManifest(input: PinnedDocument): PluginManifest {
  const { data, provenance } = readJson(input)
  const { format, packageRoot } = manifestLocation(provenance.path)
  const name = pluginName(data.name, '$.name')
  let title: string | undefined
  let cardDescription: string | undefined
  if (format === 'claude-code') {
    title = optionalText(data.displayName, '$.displayName')
  } else {
    let card = data
    let cardPath = '$'
    if (format === 'agent-plugins') {
      if (data.$schema !== portableSchema) invalid('$.$schema', 'expected the Agent Plugins 1.0.0 schema')
      if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(name) || name.length > 64 || name.includes('--')) {
        invalid('$.name', 'invalid Agent Plugins name')
      }
      const extensions = Object.hasOwn(data, 'extensions') ? object(data.extensions, '$.extensions') : {}
      card = Object.hasOwn(extensions, 'com.openai')
        ? object(extensions['com.openai'], '$.extensions.com.openai')
        : {}
      cardPath = '$.extensions.com.openai'
    }
    const display = codexInterface(card, cardPath)
    title = display.title
    cardDescription = display.description
  }
  const description = optionalText(data.description, '$.description') ?? cardDescription
  const version = optionalText(data.version, '$.version')
  return {
    format,
    packageRoot,
    name,
    title: title ?? name,
    provenance,
    ...(description === undefined ? {} : { description }),
    ...(version === undefined ? {} : { version }),
    capabilities: capabilities(data, format, 'manifest', '$'),
    neoRuntime: 'unsupported',
  }
}

export function materializeReviewedLocalSkill(
  plugin: PluginManifest,
  input: PinnedDocument,
  review: ReviewedSkill,
): LocalSkillMetadata {
  const { provenance, text } = readDocument(input)
  if (!sameSnapshot(plugin.provenance, provenance))
    invalid('$input.revision', 'skill and manifest must share a pinned snapshot')
  if (digest(review.sha256, '$review.sha256') !== provenance.sha256) {
    invalid('$review.sha256', 'review digest does not match skill bytes')
  }
  const name = nonblank(review.name, '$review.name')
  if (!skillPattern.test(name) || name.length > 64) invalid('$review.name', 'invalid skill name')
  const relativePath = 'skills/' + name + '/SKILL.md'
  const expectedPath = plugin.packageRoot === '.' ? relativePath : plugin.packageRoot + '/' + relativePath
  if (provenance.path !== expectedPath)
    invalid('$input.path', "expected the reviewed SKILL.md under the plugin's standard skills directory")
  if (!text.trim()) invalid('$input.bytes', 'expected a nonblank skill document')
  return {
    kind: 'reviewed-local-skill',
    name,
    description: nonblank(review.description, '$review.description'),
    pluginName: plugin.name,
    packageRoot: plugin.packageRoot,
    relativePath,
    provenance,
    neo: 'metadata-only',
  }
}
