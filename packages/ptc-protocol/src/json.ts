/**
 * Strict, bounded JSON data for the PTC wire boundary.
 *
 * Values are copied into fresh null-prototype objects / arrays. Accessors,
 * symbol keys, non-plain prototypes, cycles, non-finite numbers and lone
 * surrogates are rejected instead of being coerced or silently dropped.
 */

export type PtcJsonPrimitive = string | number | boolean | null
export type PtcJsonValue =
  | PtcJsonPrimitive
  | readonly PtcJsonValue[]
  | { readonly [key: string]: PtcJsonValue }
export type PtcJsonObject = { readonly [key: string]: PtcJsonValue }

export interface PtcDataLimits {
  /** UTF-8 bytes of the JSON encoding of a call's args or a tool/completion value. */
  readonly maxOutputBytes: number
  /** Maximum nesting below the root value (root is depth 0). */
  readonly maxStructuredDepth: number
  /** Maximum total object keys plus array elements in one value. */
  readonly maxStructuredKeys: number
  /** Maximum UTF-16 code units in any one string value or object key. */
  readonly maxStructuredStringLength: number
}

export const DEFAULT_DATA_LIMITS: PtcDataLimits = Object.freeze({
  maxOutputBytes: 131072,
  maxStructuredDepth: 32,
  maxStructuredKeys: 2048,
  maxStructuredStringLength: 32768,
})

export type PtcValidationCode =
  | 'INVALID_JSON'
  | 'INVALID_VALUE'
  | 'LIMIT_EXCEEDED'
  | 'INVALID_FRAME'
  | 'INVALID_SCHEMA'
  | 'INVALID_DESCRIPTOR'
  | 'INVALID_LIMIT'
  | 'INVALID_NAME'
  | 'SCHEMA_MISMATCH'

export class PtcValidationError extends Error {
  readonly code: PtcValidationCode
  readonly path: string

  constructor(code: PtcValidationCode, message: string, path = '$') {
    super(`${message} at ${path}`)
    this.name = 'PtcValidationError'
    this.code = code
    this.path = path
  }
}

export const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

const encoder = new TextEncoder()

export function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(index + 1)
      if (!(low >= 0xdc00 && low <= 0xdfff)) return false
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

export function jsonUtf8ByteLength(value: PtcJsonValue): number {
  return encoder.encode(JSON.stringify(value)).byteLength
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function positiveByteLimit(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new PtcValidationError('INVALID_LIMIT', `${name} must be a positive safe integer`)
  }
  return value
}

function nonNegativeLimit(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PtcValidationError('INVALID_LIMIT', `${name} must be a non-negative safe integer`)
  }
  return value
}

export function mergeDataLimits(overrides: Partial<PtcDataLimits> = {}): PtcDataLimits {
  if (!isPlainRecord(overrides)) {
    throw new PtcValidationError('INVALID_LIMIT', 'limits must be a plain object')
  }
  return Object.freeze({
    maxOutputBytes:
      overrides.maxOutputBytes === undefined
        ? DEFAULT_DATA_LIMITS.maxOutputBytes
        : positiveByteLimit(overrides.maxOutputBytes, 'maxOutputBytes'),
    maxStructuredDepth:
      overrides.maxStructuredDepth === undefined
        ? DEFAULT_DATA_LIMITS.maxStructuredDepth
        : nonNegativeLimit(overrides.maxStructuredDepth, 'maxStructuredDepth'),
    maxStructuredKeys:
      overrides.maxStructuredKeys === undefined
        ? DEFAULT_DATA_LIMITS.maxStructuredKeys
        : nonNegativeLimit(overrides.maxStructuredKeys, 'maxStructuredKeys'),
    maxStructuredStringLength:
      overrides.maxStructuredStringLength === undefined
        ? DEFAULT_DATA_LIMITS.maxStructuredStringLength
        : nonNegativeLimit(overrides.maxStructuredStringLength, 'maxStructuredStringLength'),
  })
}

interface WalkState {
  members: number
  readonly ancestors: WeakSet<object>
}

function walk(
  value: unknown,
  path: string,
  depth: number,
  limits: PtcDataLimits,
  state: WalkState,
): PtcJsonValue {
  if (depth > limits.maxStructuredDepth) {
    throw new PtcValidationError('LIMIT_EXCEEDED', 'value exceeds maxStructuredDepth', path)
  }
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    if (!isWellFormedUnicode(value)) {
      throw new PtcValidationError('INVALID_VALUE', 'string contains a lone surrogate', path)
    }
    if (value.length > limits.maxStructuredStringLength) {
      throw new PtcValidationError('LIMIT_EXCEEDED', 'string exceeds maxStructuredStringLength', path)
    }
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new PtcValidationError('INVALID_VALUE', 'number must be finite', path)
    }
    return value === 0 ? 0 : value
  }
  if (typeof value !== 'object') {
    throw new PtcValidationError('INVALID_VALUE', `unsupported value type: ${typeof value}`, path)
  }
  if (state.ancestors.has(value)) {
    throw new PtcValidationError('INVALID_VALUE', 'cyclic value', path)
  }
  state.ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length !== 0) {
        throw new PtcValidationError('INVALID_VALUE', 'arrays must not have symbol keys', path)
      }
      const names = Object.getOwnPropertyNames(value)
      if (names.length !== value.length + 1) {
        throw new PtcValidationError(
          'INVALID_VALUE',
          'arrays must be dense and have no extra properties',
          path,
        )
      }
      const result: PtcJsonValue[] = []
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        if (
          descriptor === undefined ||
          !descriptor.enumerable ||
          !('value' in descriptor) ||
          descriptor.get !== undefined ||
          descriptor.set !== undefined
        ) {
          throw new PtcValidationError(
            'INVALID_VALUE',
            'arrays must contain only own enumerable data properties',
            `${path}[${index}]`,
          )
        }
        state.members += 1
        if (state.members > limits.maxStructuredKeys) {
          throw new PtcValidationError('LIMIT_EXCEEDED', 'value exceeds maxStructuredKeys', path)
        }
        result.push(walk(descriptor.value, `${path}[${index}]`, depth + 1, limits, state))
      }
      return result
    }
    if (!isPlainRecord(value)) {
      throw new PtcValidationError('INVALID_VALUE', 'only plain objects and arrays are JSON values', path)
    }
    const keys = Reflect.ownKeys(value)
    const result: Record<string, PtcJsonValue> = Object.create(null) as Record<string, PtcJsonValue>
    for (const key of keys) {
      if (typeof key !== 'string') {
        throw new PtcValidationError('INVALID_VALUE', 'objects must not have symbol keys', path)
      }
      if (FORBIDDEN_JSON_KEYS.has(key)) {
        throw new PtcValidationError('INVALID_VALUE', `forbidden key: ${key}`, `${path}.${key}`)
      }
      if (!isWellFormedUnicode(key)) {
        throw new PtcValidationError('INVALID_VALUE', 'key contains a lone surrogate', `${path}.${key}`)
      }
      if (key.length > limits.maxStructuredStringLength) {
        throw new PtcValidationError('LIMIT_EXCEEDED', 'key exceeds maxStructuredStringLength', path)
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (
        descriptor === undefined ||
        !descriptor.enumerable ||
        !('value' in descriptor) ||
        descriptor.get !== undefined ||
        descriptor.set !== undefined
      ) {
        throw new PtcValidationError(
          'INVALID_VALUE',
          'objects must contain only own enumerable data properties',
          `${path}.${key}`,
        )
      }
      state.members += 1
      if (state.members > limits.maxStructuredKeys) {
        throw new PtcValidationError('LIMIT_EXCEEDED', 'value exceeds maxStructuredKeys', path)
      }
      result[key] = walk(descriptor.value, `${path}.${key}`, depth + 1, limits, state)
    }
    return result
  } finally {
    state.ancestors.delete(value)
  }
}

/** Internal helper shared with frame validation; never mutates the input. */
export function cloneJsonValue(
  value: unknown,
  limits: PtcDataLimits,
  enforceOutputBytes = true,
  path = '$',
): PtcJsonValue {
  let result: PtcJsonValue
  try {
    result = walk(value, path, 0, limits, { members: 0, ancestors: new WeakSet<object>() })
  } catch (error) {
    if (error instanceof PtcValidationError) throw error
    throw new PtcValidationError('INVALID_VALUE', 'value could not be inspected as plain JSON data', path)
  }
  if (enforceOutputBytes && jsonUtf8ByteLength(result) > limits.maxOutputBytes) {
    throw new PtcValidationError('LIMIT_EXCEEDED', 'value exceeds maxOutputBytes', path)
  }
  return result
}

/** Runtime validator and deep copy for structured JSON values. */
export function parseJsonValue(
  value: unknown,
  overrides: Partial<PtcDataLimits> = {},
): PtcJsonValue {
  return cloneJsonValue(value, mergeDataLimits(overrides))
}

export function parseJsonObject(
  value: unknown,
  overrides: Partial<PtcDataLimits> = {},
): PtcJsonObject {
  const parsed = parseJsonValue(value, overrides)
  if (!isPlainRecord(parsed)) {
    throw new PtcValidationError('INVALID_VALUE', 'expected a JSON object')
  }
  return parsed as PtcJsonObject
}

export function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value)
}
