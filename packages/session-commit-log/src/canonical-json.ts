import { types } from 'node:util'

/** Read-only view of deeply frozen JSON data. */
export type DeepReadonly<T> = T extends (...args: never[]) => unknown ? T : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T

/** JSON primitive values accepted by the canonical encoder. */
export type JsonPrimitive = string | number | boolean | null
/** JSON data values accepted by the canonical encoder. */
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue }
/** A plain JSON object. */
export type JsonObject = { readonly [key: string]: JsonValue }

/** Input used a value that is not plain JSON data. */
export class UnsupportedJsonData extends TypeError {
  constructor() { super('Canonical encoding requires JSON data') }
}

type Frame = {
  readonly source: object
  readonly descriptors: PropertyDescriptorMap
  readonly keys: readonly string[] | undefined
  readonly array: boolean
  readonly length: number
  index: number
  emitted: number
}

const nativeJson = JSON as typeof JSON & { isRawJSON?(value: unknown): boolean }
const isNativeRawJSON = nativeJson.isRawJSON

// Keep escaping chunks comfortably below the length where engines may split
// surrogate pairs. Chunk boundaries never split a valid pair.
const shortStringUnits = 4095
function encodeString(value: string, parts: string[]): void {
  if (value.length <= shortStringUnits) {
    parts.push(JSON.stringify(value))
    return
  }
  parts.push('"')
  for (let offset = 0; offset < value.length;) {
    let end = Math.min(value.length, offset + 4096)
    if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]!)) end--
    if (end === offset) end++
    parts.push(JSON.stringify(value.slice(offset, end)).slice(1, -1))
    offset = end
  }
  parts.push('"')
}

function dataPrototype(value: object, array: boolean): object | null {
  if (types.isProxy(value)) throw new UnsupportedJsonData()
  const prototype = Object.getPrototypeOf(value)
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw new UnsupportedJsonData()
  if (isNativeRawJSON?.(value)) throw new UnsupportedJsonData()
  return prototype
}

function assertDataSerializer(value: object, array: boolean, prototype: object | null): void {
  const toJSON = Object.getOwnPropertyDescriptor(value, 'toJSON') ?? (prototype && Object.getOwnPropertyDescriptor(prototype, 'toJSON')) ?? (array && Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON'))
  if (toJSON && (!('value' in toJSON) || typeof toJSON.value === 'function')) throw new UnsupportedJsonData()
}

/** Inspect descriptors without invoking source getters or toJSON before refusing. */
function containerDescriptors(value: object, array: boolean): PropertyDescriptorMap {
  const prototype = dataPrototype(value, array)
  const descriptors = Object.getOwnPropertyDescriptors(value)
  assertDataSerializer(value, array, prototype)
  for (const key of Object.keys(descriptors)) {
    const descriptor = descriptors[key]!
    if (descriptor.enumerable && !('value' in descriptor)) throw new UnsupportedJsonData()
  }
  return descriptors
}

function dataValue(value: unknown): unknown {
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') throw new UnsupportedJsonData()
  return value
}

/**
 * Strict data-only lexical canonical JSON matching the v15 commit-log digest
 * encoding. Plain objects and arrays only; own enumerable accessors, toJSON
 * serializers, functions, symbols and bigint values are refused. Non-finite
 * numbers encode as null, -0 as 0, undefined object values are omitted and
 * undefined array values become null. Keys sort by JavaScript's default
 * UTF-16 code-unit order and strings use JSON.stringify escaping.
 */
export function canonicalJsonData(value: unknown): string {
  const root = dataValue(value)
  if (root === undefined) return 'null'
  const ancestors = new Set<object>()
  const stack: Frame[] = []
  const parts: string[] = []
  let pending: { readonly value: unknown } | undefined = { value: root }
  while (pending || stack.length) {
    if (pending) {
      const { value: current } = pending
      pending = undefined
      if (current === null || typeof current !== 'object') {
        if (typeof current === 'string') encodeString(current, parts)
        else parts.push(JSON.stringify(current) ?? 'null')
        continue
      }
      if (ancestors.has(current)) throw new TypeError('Converting circular structure to JSON')
      const array = Array.isArray(current)
      const descriptors = containerDescriptors(current, array)
      const keys = array ? undefined : Object.keys(descriptors).filter(key => descriptors[key]!.enumerable)
      keys?.sort()
      ancestors.add(current)
      stack.push({
        source: current,
        descriptors,
        keys,
        array,
        length: array ? current.length : keys!.length,
        index: 0,
        emitted: 0,
      })
      parts.push(array ? '[' : '{')
      continue
    }
    const frame = stack.at(-1)!
    if (frame.index >= frame.length) {
      parts.push(frame.array ? ']' : '}')
      ancestors.delete(frame.source)
      stack.pop()
      continue
    }
    const index = frame.index++
    const key = frame.array ? String(index) : frame.keys![index]!
    const descriptor = frame.descriptors[key]
    if (descriptor === undefined ? key in frame.source : !('value' in descriptor)) throw new UnsupportedJsonData()
    let child: unknown = dataValue(descriptor?.value)
    if (child === undefined) {
      if (!frame.array) continue
      child = null
    }
    if (frame.emitted++ > 0) parts.push(',')
    if (!frame.array) {
      encodeString(key, parts)
      parts.push(':')
    }
    pending = { value: child }
  }
  return parts.join('') || 'null'
}

/** Deeply freeze JSON-owned arrays and objects without recursive call frames. */
export function freezeJsonData<T>(value: T): DeepReadonly<T> {
  const pending: unknown[] = [value]
  while (pending.length) {
    const current = pending.pop()
    if (current === null || typeof current !== 'object' || Object.isFrozen(current)) continue
    for (const child of Object.values(current)) pending.push(child)
    Object.freeze(current)
  }
  return value as DeepReadonly<T>
}
