import { isProxy } from 'node:util/types'

export interface PresetModel {
  readonly profile: string | null
  readonly model: string
  readonly reasoningEffort?: string
}

/** A normalized, exportable request. After selection, tools contains only the confirmed intersection. */
export interface AgentPreset {
  readonly version: 1
  readonly name: string
  readonly instructions: string
  readonly model?: PresetModel
  readonly tools: readonly string[]
}

export interface AgentPresetCatalog {
  readonly models: readonly {
    readonly profile: string | null
    readonly model: string
    readonly reasoningEfforts?: readonly string[]
  }[]
  /** Only names already authorized and selectable for this session. */
  readonly allowedTools: readonly string[]
}

type Rejection = 'MODEL_UNAVAILABLE' | 'REASONING_EFFORT_UNAVAILABLE'

export interface AgentPresetPreview {
  readonly preset: AgentPreset
  readonly allowedTools: readonly string[]
  readonly unavailableTools: readonly string[]
  readonly rejection: Rejection | null
}

type ErrorCode =
  | 'INVALID_PRESET'
  | 'DUPLICATE_FIELD'
  | 'UNEXPECTED_FIELD'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_NAME'
  | 'INVALID_INSTRUCTIONS'
  | 'INVALID_MODEL'
  | 'INVALID_TOOLS'
  | 'INVALID_CATALOG'
  | 'INVALID_PREVIEW'
  | 'INVALID_SIGNAL'
  | 'PREVIEW_CHANGED'
  | 'CANCELLED'
  | Rejection

export class AgentPresetError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode) {
    super(code)
    this.name = 'AgentPresetError'
    this.code = code
  }
}

function fail(code: ErrorCode): never {
  throw new AgentPresetError(code)
}

// Inspect descriptors before reading user data, including every array element.
function ownValue(value: object, key: string, code: ErrorCode): unknown {
  const field = Object.getOwnPropertyDescriptor(value, key)
  if (!field?.enumerable || !Object.hasOwn(field, 'value') || field.value === undefined) fail(code)
  return field.value
}

function fields(value: unknown, keys: string[], code: ErrorCode, ignoreMetadata = false) {
  if (!value || typeof value !== 'object' || isProxy(value) || Array.isArray(value)) fail(code)
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) fail(code)
  const result: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !keys.includes(key)) {
      if (ignoreMetadata) continue
      fail(code === 'INVALID_PRESET' || code === 'INVALID_MODEL' ? 'UNEXPECTED_FIELD' : code)
    }
    result[key] = ownValue(value, key, code)
  }
  return result
}

function list(value: unknown, code: ErrorCode): unknown[] {
  if (
    isProxy(value) ||
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    fail(code)
  const items: unknown[] = []
  for (let i = 0; i < value.length; i++) items.push(ownValue(value, String(i), code))
  return items
}

function label(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !!value &&
    value.trim() === value &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  )
}

function effort(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value)
}

function toolNames(value: unknown, code: ErrorCode) {
  const names = list(value, code)
  if (!names.every((name): name is string => label(name) && !/[\s*?]/u.test(name))) fail(code)
  return names
}

function parseModel(value: unknown): PresetModel {
  const { profile, model, reasoningEffort } = fields(
    value,
    ['profile', 'model', 'reasoningEffort'],
    'INVALID_MODEL',
  )
  if ((profile !== null && !label(profile)) || !label(model)) fail('INVALID_MODEL')
  if (reasoningEffort !== undefined && !effort(reasoningEffort)) fail('INVALID_MODEL')
  return Object.freeze({ profile, model, ...(reasoningEffort !== undefined && { reasoningEffort }) })
}

function decodeJson(text: string): unknown {
  let result: unknown
  let members = 0
  try {
    result = JSON.parse(text, (_key, value: unknown) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) members += Object.keys(value).length
      return value
    })
  } catch {
    fail('INVALID_PRESET')
  }

  // In valid JSON each unquoted colon denotes one field. JSON.parse collapses duplicate keys,
  // including escaped spellings, which could otherwise hide an entire disallowed record.
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '"') quoted = !quoted
    else if (!quoted && text[i] === ':') members--
  }
  if (members !== 0) fail('DUPLICATE_FIELD')
  return result
}

/** Decode one explicit JSON document or plain data record. Never expand the instructions. */
export function parseAgentPreset(input: unknown): AgentPreset {
  const {
    version = 1,
    name,
    instructions,
    model,
    tools = [],
  } = fields(
    typeof input === 'string' ? decodeJson(input) : input,
    ['version', 'name', 'instructions', 'model', 'tools'],
    'INVALID_PRESET',
  )
  if (version !== 1) fail('UNSUPPORTED_VERSION')
  if (!label(name)) fail('INVALID_NAME')
  if (
    typeof instructions !== 'string' ||
    !instructions.isWellFormed() ||
    !instructions.trim() ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(instructions)
  )
    fail('INVALID_INSTRUCTIONS')
  return Object.freeze({
    version,
    name,
    instructions,
    ...(model !== undefined && { model: parseModel(model) }),
    tools: Object.freeze([...new Set(toolNames(tools, 'INVALID_TOOLS'))].sort()),
  })
}

function modelRejection(request: PresetModel | undefined, models: unknown): Rejection | null {
  let matched: string[] | undefined
  for (const row of list(models, 'INVALID_CATALOG')) {
    // A host directory may also carry display labels. None of those fields enter the preset.
    const {
      profile,
      model,
      reasoningEfforts = [],
    } = fields(row, ['profile', 'model', 'reasoningEfforts'], 'INVALID_CATALOG', true)
    if ((profile !== null && !label(profile)) || !label(model)) fail('INVALID_CATALOG')
    if (!request || profile !== request.profile || model !== request.model) continue
    const levels = list(reasoningEfforts, 'INVALID_CATALOG')
    if (matched || !levels.every(effort)) fail('INVALID_CATALOG')
    matched = levels
  }
  if (!request) return null
  if (!matched) return 'MODEL_UNAVAILABLE'
  if (request.reasoningEffort !== undefined && !matched.includes(request.reasoningEffort))
    return 'REASONING_EFFORT_UNAVAILABLE'
  return null
}

/** Preview the entire request, including tools that would be dropped even on a model rejection. */
export function previewAgentPreset(input: unknown, catalog: AgentPresetCatalog): AgentPresetPreview {
  const preset = parseAgentPreset(input)
  const { models, allowedTools } = fields(catalog, ['models', 'allowedTools'], 'INVALID_CATALOG')
  const allowed = new Set(toolNames(allowedTools, 'INVALID_CATALOG'))
  return Object.freeze({
    preset,
    allowedTools: Object.freeze(preset.tools.filter((name) => allowed.has(name))),
    unavailableTools: Object.freeze(preset.tools.filter((name) => !allowed.has(name))),
    rejection: modelRejection(preset.model, models),
  })
}

function sameTools(value: unknown, expected: readonly string[]) {
  const names = toolNames(value, 'INVALID_PREVIEW')
  return names.length === expected.length && names.every((name, i) => name === expected[i])
}

/** Recheck the confirmed preview against the live catalog and return one complete session preset. */
export function selectAgentPreset(
  preview: AgentPresetPreview,
  catalog: AgentPresetCatalog,
  signal?: AbortSignal,
): AgentPreset {
  if (signal !== undefined) {
    if (isProxy(signal) || !(signal instanceof AbortSignal)) fail('INVALID_SIGNAL')
    try {
      AbortSignal.prototype.throwIfAborted.call(signal)
    } catch {
      fail('CANCELLED')
    }
  }
  const { preset, allowedTools, unavailableTools, rejection } = fields(
    preview,
    ['preset', 'allowedTools', 'unavailableTools', 'rejection'],
    'INVALID_PREVIEW',
  )
  const current = previewAgentPreset(preset, catalog)
  if (current.rejection) fail(current.rejection)
  if (
    rejection !== null ||
    !sameTools(allowedTools, current.allowedTools) ||
    !sameTools(unavailableTools, current.unavailableTools)
  )
    fail('PREVIEW_CHANGED')
  return Object.freeze({ ...current.preset, tools: current.allowedTools })
}
