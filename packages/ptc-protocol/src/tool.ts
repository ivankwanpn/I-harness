/**
 * Trusted host-side tool descriptors and the deliberately small JSON Schema
 * subset used for arguments and results. Objects are closed by default.
 */
import {
  PtcValidationError,
  cloneJsonValue,
  isPlainJsonRecord,
  isWellFormedUnicode,
  mergeDataLimits,
  type PtcDataLimits,
  type PtcJsonObject,
  type PtcJsonValue,
} from './json.ts'
import {
  isCanonicalToolName,
  isForbiddenName,
  type PtcLimitsOverrides,
} from './protocol.ts'

export type PtcToolEffect = 'read' | 'write' | 'execute' | 'unclassified'
export const PTC_TOOL_EFFECTS: readonly PtcToolEffect[] = Object.freeze([
  'read',
  'write',
  'execute',
  'unclassified',
])

export interface PtcObjectSchema {
  readonly type: 'object'
  readonly properties?: Readonly<Record<string, PtcJsonSchema>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
}
export interface PtcArraySchema {
  readonly type: 'array'
  readonly items: PtcJsonSchema
  readonly minItems?: number
  readonly maxItems?: number
}
export interface PtcStringSchema {
  readonly type: 'string'
  readonly enum?: readonly string[]
  readonly pattern?: string
  readonly minLength?: number
  readonly maxLength?: number
}
export interface PtcNumberSchema {
  readonly type: 'number' | 'integer'
  readonly minimum?: number
  readonly maximum?: number
}
export interface PtcBooleanSchema {
  readonly type: 'boolean'
}
export interface PtcNullSchema {
  readonly type: 'null'
}
export interface PtcUnionSchema {
  readonly type?: never
  readonly anyOf: readonly PtcJsonSchema[]
}
export type PtcJsonSchema =
  | PtcUnionSchema
  | PtcObjectSchema
  | PtcArraySchema
  | PtcStringSchema
  | PtcNumberSchema
  | PtcBooleanSchema
  | PtcNullSchema

/** Host-only trusted metadata. Never derive authority from guest input. */
export interface PtcToolDescriptor {
  readonly name: string
  /** Optional additional spelling in the generated SDK. Wire identity stays canonical. */
  readonly guestAlias?: string
  readonly description: string
  readonly effect: PtcToolEffect
  /** Explicit host metadata; not inferred from `effect`. SDKs do not expose it. */
  readonly concurrencySafe: boolean
  /** Host opt-in for reads whose optional arguments use null to signal omission. */
  readonly omitNullOptionals?: true
  readonly inputSchema: PtcObjectSchema
  readonly outputSchema?: PtcJsonSchema
}

// Allow the built-in identifier and nonblank formats. Do not evaluate arbitrary
// regular expressions from a discovered tool schema.
const supportedPatterns = new Map([
  ['\\S', /\S/],
  ['^[A-Za-z0-9_-]+$', /^[A-Za-z0-9_-]+$/],
  ['^[A-Za-z_][A-Za-z0-9_-]{0,63}$', /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/],
])
const PARAMETER_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const MAX_SCHEMA_DEPTH = 64
const MAX_DESCRIPTION_LENGTH = 4096
const SCHEMA_TYPES: ReadonlySet<string> = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
])

export function isCanonicalParameterName(value: unknown): value is string {
  return typeof value === 'string' && PARAMETER_NAME.test(value) && !isForbiddenName(value)
}

function schemaFail(message: string, path: string): never {
  throw new PtcValidationError('INVALID_SCHEMA', message, path)
}

function schemaKeys(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainJsonRecord(value)) schemaFail('schema must be a plain object', path)
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') schemaFail('schema must not have symbol keys', path)
  }
  return value
}

function onlyKeywords(record: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) schemaFail(`unsupported schema keyword: ${key}`, `${path}.${key}`)
  }
}

function optionalNonNegativeInteger(record: Record<string, unknown>, key: string, path: string): number | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    schemaFail(`${key} must be a non-negative safe integer`, `${path}.${key}`)
  }
  return value
}

function optionalFiniteNumber(record: Record<string, unknown>, key: string, path: string): number | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    schemaFail(`${key} must be a finite number`, `${path}.${key}`)
  }
  return value
}

function parseSchemaAt(
  input: unknown,
  path: string,
  depth: number,
  ancestors: WeakSet<object>,
): PtcJsonSchema {
  if (depth > MAX_SCHEMA_DEPTH) schemaFail('schema is nested too deeply', path)
  const record = schemaKeys(input, path)
  if (ancestors.has(record)) schemaFail('schema is cyclic', path)
  ancestors.add(record)
  try {
    const type = record.type
    if (type === undefined && Object.hasOwn(record, 'anyOf')) {
      onlyKeywords(record, ['anyOf'], path)
      const options = record.anyOf
      if (!Array.isArray(options) || !options.length || options.length > 32)
        schemaFail('anyOf must be a non-empty bounded array', path)
      const anyOf = Array.from(options, (schema, i) =>
        parseSchemaAt(schema, path + '.anyOf[' + i + ']', depth + 1, ancestors))
      return Object.freeze({ anyOf: Object.freeze(anyOf) })
    }
    if (typeof type !== 'string' || !SCHEMA_TYPES.has(type)) {
      schemaFail('schema type must be one of the supported JSON types', `${path}.type`)
    }
    switch (type) {
      case 'object': {
        onlyKeywords(record, ['type', 'properties', 'required', 'additionalProperties'], path)
        const properties: Record<string, PtcJsonSchema> = Object.create(null) as Record<string, PtcJsonSchema>
        if (record.properties !== undefined) {
          if (!isPlainJsonRecord(record.properties)) {
            schemaFail('properties must be a plain object', `${path}.properties`)
          }
          for (const key of Reflect.ownKeys(record.properties)) {
            if (typeof key !== 'string') schemaFail('properties must not have symbol keys', `${path}.properties`)
            if (!isCanonicalParameterName(key)) {
              schemaFail(`invalid parameter name: ${key}`, `${path}.properties`)
            }
            const property = Object.getOwnPropertyDescriptor(record.properties, key)
            if (property === undefined || !('value' in property) || property.get !== undefined) {
              schemaFail('properties must contain data properties', `${path}.properties.${key}`)
            }
            properties[key] = parseSchemaAt(property.value, `${path}.properties.${key}`, depth + 1, ancestors)
          }
        }
        let required: string[] = []
        if (record.required !== undefined) {
          if (!Array.isArray(record.required)) schemaFail('required must be an array', `${path}.required`)
          required = []
          for (const entry of record.required) {
            if (typeof entry !== 'string' || !Object.hasOwn(properties, entry)) {
              schemaFail('required must name a declared property', `${path}.required`)
            }
            if (required.includes(entry)) schemaFail('required contains a duplicate', `${path}.required`)
            required.push(entry)
          }
        }
        let additionalProperties = false
        if (record.additionalProperties !== undefined) {
          if (typeof record.additionalProperties !== 'boolean') {
            schemaFail('additionalProperties must be a boolean', `${path}.additionalProperties`)
          }
          additionalProperties = record.additionalProperties
        }
        return Object.freeze({
          type: 'object',
          properties: Object.freeze(properties),
          required: Object.freeze(required),
          additionalProperties,
        })
      }
      case 'array': {
        onlyKeywords(record, ['type', 'items', 'minItems', 'maxItems'], path)
        if (!Object.hasOwn(record, 'items')) schemaFail('array schema requires items', `${path}.items`)
        const items = parseSchemaAt(record.items, `${path}.items`, depth + 1, ancestors)
        const minItems = optionalNonNegativeInteger(record, 'minItems', path)
        const maxItems = optionalNonNegativeInteger(record, 'maxItems', path)
        if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) {
          schemaFail('minItems cannot exceed maxItems', path)
        }
        return Object.freeze({
          type: 'array',
          items,
          ...(minItems === undefined ? {} : { minItems }),
          ...(maxItems === undefined ? {} : { maxItems }),
        })
      }
      case 'string': {
        onlyKeywords(record, ['type', 'minLength', 'maxLength', 'enum', 'pattern'], path)
        const pattern = record.pattern
        if (pattern !== undefined && (typeof pattern !== 'string' || !supportedPatterns.has(pattern)))
          schemaFail('unsupported string pattern', path)
        let values: string[] | undefined
        if (Object.hasOwn(record, 'enum')) {
          const choices = record.enum
          if (!Array.isArray(choices) || !choices.length || choices.length > 1024)
            schemaFail('enum must be a non-empty bounded array', path)
          const copy = Array.from(choices)
          if (copy.some((item) => typeof item !== 'string' || !isWellFormedUnicode(item)) ||
            new Set(copy).size !== copy.length)
            schemaFail('enum must contain distinct strings', path)
          values = copy
        }
        const minLength = optionalNonNegativeInteger(record, 'minLength', path)
        const maxLength = optionalNonNegativeInteger(record, 'maxLength', path)
        if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
          schemaFail('minLength cannot exceed maxLength', path)
        }
        return Object.freeze({
          type: 'string',
          ...(values && { enum: Object.freeze(values) }),
          ...(pattern !== undefined && { pattern }),
          ...(minLength === undefined ? {} : { minLength }),
          ...(maxLength === undefined ? {} : { maxLength }),
        })
      }
      case 'number':
      case 'integer': {
        onlyKeywords(record, ['type', 'minimum', 'maximum'], path)
        const minimum = optionalFiniteNumber(record, 'minimum', path)
        const maximum = optionalFiniteNumber(record, 'maximum', path)
        if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
          schemaFail('minimum cannot exceed maximum', path)
        }
        return Object.freeze({
          type,
          ...(minimum === undefined ? {} : { minimum }),
          ...(maximum === undefined ? {} : { maximum }),
        })
      }
      case 'boolean':
        onlyKeywords(record, ['type'], path)
        return Object.freeze({ type: 'boolean' })
      case 'null':
        onlyKeywords(record, ['type'], path)
        return Object.freeze({ type: 'null' })
    }
    return schemaFail('unsupported schema type', `${path}.type`)
  } finally {
    ancestors.delete(record)
  }
}

export function parseJsonSchema(input: unknown): PtcJsonSchema {
  return parseSchemaAt(input, '$', 0, new WeakSet<object>())
}

function mismatch(message: string, path: string): never {
  throw new PtcValidationError('SCHEMA_MISMATCH', message, path)
}

/** Validate an already-cloned JSON value against a parsed schema. */
export function validateValueAgainstSchema(
  schema: PtcJsonSchema,
  value: PtcJsonValue,
  path = '$',
): PtcJsonValue {
  if ('anyOf' in schema) {
    for (const alternative of schema.anyOf) {
      try {
        return validateValueAgainstSchema(alternative, value, path)
      } catch (error) {
        if (!(error instanceof PtcValidationError) || error.code !== 'SCHEMA_MISMATCH') throw error
      }
    }
    return mismatch('expected a value matching anyOf', path)
  }
  switch (schema.type) {
    case 'null':
      if (value !== null) mismatch('expected null', path)
      return value
    case 'boolean':
      if (typeof value !== 'boolean') mismatch('expected boolean', path)
      return value
    case 'string':
      if (typeof value !== 'string') mismatch('expected string', path)
      if (schema.pattern !== undefined && !supportedPatterns.get(schema.pattern)?.test(value))
        mismatch('string does not match the expected format', path)
      if (schema.enum && !schema.enum.includes(value)) mismatch('not an allowed string', path)
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        mismatch(`string is shorter than minLength ${schema.minLength}`, path)
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        mismatch(`string is longer than maxLength ${schema.maxLength}`, path)
      }
      return value
    case 'number':
    case 'integer': {
      if (typeof value !== 'number') mismatch(`expected ${schema.type}`, path)
      if (schema.type === 'integer' && !Number.isInteger(value)) mismatch('expected integer', path)
      if (schema.minimum !== undefined && value < schema.minimum) mismatch('number is below minimum', path)
      if (schema.maximum !== undefined && value > schema.maximum) mismatch('number is above maximum', path)
      return value
    }
    case 'array': {
      if (!Array.isArray(value)) mismatch('expected array', path)
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        mismatch(`array has fewer than minItems ${schema.minItems}`, path)
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        mismatch(`array has more than maxItems ${schema.maxItems}`, path)
      }
      for (let index = 0; index < value.length; index += 1) {
        validateValueAgainstSchema(schema.items, value[index] as PtcJsonValue, `${path}[${index}]`)
      }
      return value
    }
    case 'object': {
      if (!isPlainJsonRecord(value) || Array.isArray(value)) mismatch('expected object', path)
      const properties = schema.properties ?? {}
      const required = schema.required ?? []
      for (const key of required) {
        if (!Object.hasOwn(value, key)) mismatch(`missing required property: ${key}`, `${path}.${key}`)
      }
      for (const key of Object.keys(value)) {
        if (Object.hasOwn(properties, key)) {
          validateValueAgainstSchema(properties[key] as PtcJsonSchema, value[key] as PtcJsonValue, `${path}.${key}`)
        } else if (schema.additionalProperties !== true) {
          mismatch(`unexpected property: ${key}`, `${path}.${key}`)
        }
      }
      return value
    }
  }
}

export function parseToolDescriptor(input: unknown): PtcToolDescriptor {
  if (!isPlainJsonRecord(input)) {
    throw new PtcValidationError('INVALID_DESCRIPTOR', 'tool descriptor must be a plain object')
  }
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string') {
      throw new PtcValidationError('INVALID_DESCRIPTOR', 'tool descriptor must not have symbol keys')
    }
    if (!['name', 'guestAlias', 'description', 'effect', 'concurrencySafe', 'omitNullOptionals', 'inputSchema', 'outputSchema'].includes(key)) {
      throw new PtcValidationError('INVALID_DESCRIPTOR', `unknown tool descriptor field: ${key}`)
    }
  }
  const name = input.name
  if (!isCanonicalToolName(name)) {
    throw new PtcValidationError('INVALID_NAME', 'tool name must match /^[a-z][a-z0-9_]{0,63}$/')
  }
  const guestAlias = input.guestAlias
  if (guestAlias !== undefined && (!isCanonicalToolName(guestAlias) || guestAlias === name))
    throw new PtcValidationError('INVALID_DESCRIPTOR', 'invalid or redundant SDK alias')
  const description = input.description
  if (
    typeof description !== 'string' ||
    description.length === 0 ||
    description.length > MAX_DESCRIPTION_LENGTH ||
    !isWellFormedUnicode(description)
  ) {
    throw new PtcValidationError(
      'INVALID_DESCRIPTOR',
      `description must be a non-empty well-formed string of at most ${MAX_DESCRIPTION_LENGTH} code units`,
    )
  }
  const effect = input.effect
  if (typeof effect !== 'string' || !PTC_TOOL_EFFECTS.includes(effect as PtcToolEffect)) {
    throw new PtcValidationError('INVALID_DESCRIPTOR', 'effect must be read, write, execute or unclassified')
  }
  if (typeof input.concurrencySafe !== 'boolean') {
    throw new PtcValidationError('INVALID_DESCRIPTOR', 'concurrencySafe must be explicit boolean metadata')
  }
  if (input.omitNullOptionals !== undefined && (input.omitNullOptionals !== true || effect !== 'read')) {
    throw new PtcValidationError('INVALID_DESCRIPTOR', 'omitNullOptionals is only supported on read tools')
  }
  const inputSchema = parseJsonSchema(input.inputSchema)
  if (inputSchema.type !== 'object') {
    throw new PtcValidationError('INVALID_DESCRIPTOR', 'inputSchema must describe an object')
  }
  const outputSchema =
    input.outputSchema === undefined ? undefined : parseJsonSchema(input.outputSchema)
  return Object.freeze({
    name,
    description,
    effect: effect as PtcToolEffect,
    ...(guestAlias !== undefined && { guestAlias }),
    concurrencySafe: input.concurrencySafe,
    ...(input.omitNullOptionals === true && { omitNullOptionals: true as const }),
    inputSchema,
    ...(outputSchema === undefined ? {} : { outputSchema }),
  })
}

export function parseToolDescriptors(input: unknown): readonly PtcToolDescriptor[] {
  if (!Array.isArray(input)) {
    throw new PtcValidationError('INVALID_DESCRIPTOR', 'tool descriptors must be an array')
  }
  const descriptors: PtcToolDescriptor[] = []
  const names = new Set<string>()
  for (let index = 0; index < input.length; index += 1) {
    const descriptor = parseToolDescriptor(input[index])
    if (names.has(descriptor.name)) {
      throw new PtcValidationError('INVALID_DESCRIPTOR', `duplicate tool name: ${descriptor.name}`)
    }
    names.add(descriptor.name)
    if (descriptor.guestAlias) {
      if (names.has(descriptor.guestAlias))
        throw new PtcValidationError('INVALID_DESCRIPTOR', 'duplicate SDK alias: ' + descriptor.guestAlias)
      names.add(descriptor.guestAlias)
    }
    descriptors.push(descriptor)
  }
  return Object.freeze(descriptors)
}

export interface PtcValidationLimits extends Partial<PtcDataLimits> {}

/** Validate a concrete call's args against its parsed descriptor and host limits. */
export function validateToolArguments(
  descriptor: PtcToolDescriptor,
  args: unknown,
  limits: Partial<PtcDataLimits> = {},
): PtcJsonObject {
  const dataLimits = mergeDataLimits(limits)
  const cloned = cloneJsonValue(args, dataLimits)
  if (!isPlainJsonRecord(cloned) || Array.isArray(cloned)) {
    throw new PtcValidationError('INVALID_VALUE', 'tool arguments must be a JSON object', '$.args')
  }
  if (descriptor.effect === 'read' && descriptor.omitNullOptionals === true) {
    const { properties = {}, required = [] } = descriptor.inputSchema
    const normalized: Record<string, PtcJsonValue> = Object.create(null)
    for (const [key, value] of Object.entries(cloned)) {
      if (value === null && Object.hasOwn(properties, key) &&
        properties[key]?.type !== 'null' && properties[key]?.type !== undefined && !required.includes(key)) continue
      normalized[key] = value as PtcJsonValue
    }
    validateValueAgainstSchema(descriptor.inputSchema, normalized, '$.args')
    return normalized
  }
  validateValueAgainstSchema(descriptor.inputSchema, cloned, '$.args')
  return cloned as PtcJsonObject
}

/** Validate a structured tool result and its optional output schema. */
export function validateToolOutput(
  descriptor: PtcToolDescriptor,
  value: unknown,
  limits: Partial<PtcDataLimits> = {},
): PtcJsonValue {
  const dataLimits = mergeDataLimits(limits)
  const cloned = cloneJsonValue(value, dataLimits)
  if (descriptor.outputSchema !== undefined) {
    validateValueAgainstSchema(descriptor.outputSchema, cloned, '$.value')
  }
  return cloned
}

export type { PtcLimitsOverrides }
