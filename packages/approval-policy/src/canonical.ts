import { types } from 'node:util'

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

function dataValue(object: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
    throw new TypeError('Expected an enumerable own data property')
  }
  return descriptor.value
}

function encode(value: unknown, ancestors: Set<object>, depth: number): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Object.is(value, -0) ? '-0' : JSON.stringify(value)
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    types.isProxy(value) ||
    depth > 64 ||
    ancestors.has(value)
  ) {
    throw new TypeError('Expected acyclic JSON data with at most 65 levels of containers')
  }

  ancestors.add(value)
  try {
    const keys = Reflect.ownKeys(value)
    const prototype = Object.getPrototypeOf(value)
    if (Array.isArray(value) && prototype === Array.prototype) {
      if (keys.length !== value.length + 1) {
        throw new TypeError('Expected a dense JSON array without extra properties')
      }
      const entries: string[] = []
      for (let i = 0; i < value.length; i++) {
        entries.push(encode(dataValue(value, String(i)), ancestors, depth + 1))
      }
      return '[' + entries.join(',') + ']'
    }
    if (
      (prototype !== Object.prototype && prototype !== null) ||
      !keys.every((key) => typeof key === 'string')
    ) {
      throw new TypeError('Expected a plain JSON object with string keys')
    }
    return (
      '{' +
      keys
        .sort()
        .map((key) => JSON.stringify(key) + ':' + encode(dataValue(value, key), ancestors, depth + 1))
        .join(',') +
      '}'
    )
  } finally {
    ancestors.delete(value)
  }
}

export function canonicalJson(value: unknown): string | null {
  try {
    return encode(value, new Set(), 0)
  } catch {
    return null
  }
}
