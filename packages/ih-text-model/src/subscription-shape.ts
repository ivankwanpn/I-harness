import { createHash } from 'node:crypto'
import type { ToolCall, ToolDefinition } from '@ih-neo/contracts'
import { subscriptionTools } from './subscription-tools.ts'

export type SubscriptionShape = {
  readonly version: 1
  readonly schema: string
  readonly digest: string
  readonly slots: readonly (readonly number[])[]
}

const maxSlots = 128
const maxSlotLength = 32
const maxShapeBytes = 8192
const hashPattern = /^[a-f0-9]{64}$/
const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

// Bound recursion before running the schema codec. Lossy JSON (e.g. getters,
// sparse arrays or non-finite numbers) cannot identify a schema exactly.
function boundedJson(value: unknown, depth: number, width = Infinity): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value !== 'object') return Number.isFinite(value)
  if (!depth) return false
  const array = Array.isArray(value)
  const prototype = Object.getPrototypeOf(value)
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    return false
  if (array && value.length > width) return false
  const keys = Reflect.ownKeys(value)
  if (array ? keys.length !== value.length + 1 : keys.length > width) return false
  for (const [index, key] of keys.entries()) {
    if (array && key === 'length') continue
    if (typeof key !== 'string' || (array && key !== String(index))) return false
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field?.enumerable || !('value' in field) || !boundedJson(field.value, depth - 1, width)) return false
  }
  return true
}

type Compiled = { schema: string; decode: ReturnType<typeof subscriptionTools>['decode'] }
// The session deeply freezes its tool catalog. Reuse only those definitions.
// Calls, positions and their public/wire argument strings are never memoized.
const compiled = new WeakMap<ToolDefinition, Compiled>()
function immutable(value: unknown): boolean {
  return (
    !value || typeof value !== 'object' || (Object.isFrozen(value) && Object.values(value).every(immutable))
  )
}

function codecFor(tool: ToolDefinition, call: ToolCall) {
  if (
    typeof call.id !== 'string' ||
    !call.id.trim() ||
    typeof call.name !== 'string' ||
    !call.name.trim() ||
    typeof call.argumentsJson !== 'string' ||
    !record(tool)
  )
    return
  const existing = compiled.get(tool)
  if (existing) return call.name === tool.name ? existing : undefined
  if (
    // Allow one level for the definition, then a schema and properties table per step.
    !boundedJson(tool, 1 + maxSlotLength * 2) ||
    call.name !== tool.name ||
    typeof tool.description !== 'string' ||
    !record(tool.inputSchema)
  )
    return
  const codec = { schema: sha256(tool), decode: subscriptionTools([tool]).decode }
  if (immutable(tool)) compiled.set(tool, codec)
  return codec
}

/** Validate the closed, value-free representation before accepting a stored shape. */
export function isSubscriptionShape(value: unknown): value is SubscriptionShape {
  if (
    !record(value) ||
    Reflect.ownKeys(value).length !== 4 ||
    !boundedJson(value, 3, maxSlots) ||
    value.version !== 1 ||
    typeof value.schema !== 'string' ||
    !hashPattern.test(value.schema) ||
    typeof value.digest !== 'string' ||
    !hashPattern.test(value.digest) ||
    !Array.isArray(value.slots) ||
    !value.slots.length
  )
    return false
  for (const slot of value.slots) {
    if (!Array.isArray(slot) || slot.length < 2 || slot.length > maxSlotLength) return false
    for (const n of slot) if (!Number.isSafeInteger(n) || n < 0 || Object.is(n, -0)) return false
  }
  return Buffer.byteLength(JSON.stringify(value)) <= maxShapeBytes
}

// A slot follows original entry positions (or array indices), then names the
// insertion position and the property's index in the unprojected schema.
// Visit in wire order so earlier insertions restore the path of each later one.
function collect(schema: unknown, original: unknown, decoded: unknown, path: number[], slots: number[][]) {
  if (original === decoded) return
  if (!record(schema)) throw new TypeError('Missing schema')
  if (Array.isArray(original) && Array.isArray(decoded)) {
    original.forEach((item, index) => collect(schema.items, item, decoded[index], [...path, index], slots))
    return
  }
  if (!record(original) || !record(decoded) || !record(schema.properties))
    throw new TypeError('Unexpected projection')
  const names = Object.keys(schema.properties)
  for (const [position, key] of Object.keys(original).entries()) {
    if (Object.hasOwn(decoded, key)) {
      collect(schema.properties[key], original[key], decoded[key], [...path, position], slots)
      continue
    }
    const property = names.indexOf(key)
    if (original[key] !== null || property < 0 || slots.length >= maxSlots || path.length + 2 > maxSlotLength)
      throw new TypeError('Invalid omission')
    slots.push([...path, position, property])
  }
}

// Only mutate the local JSON.parse result. Object.fromEntries also treats
// "__proto__" and other prototype names as ordinary JSON keys.
function insert(schema: unknown, value: unknown, slot: readonly number[], depth = 0): unknown {
  if (!record(schema)) throw new TypeError('Missing schema')
  const position = slot[depth]!
  if (Array.isArray(value) && depth < slot.length - 2 && position < value.length) {
    value[position] = insert(schema.items, value[position], slot, depth + 1)
    return value
  }
  if (!record(value) || !record(schema.properties)) throw new TypeError('Invalid slot path')
  if (depth === slot.length - 2) {
    const key = Object.keys(schema.properties)[slot[depth + 1]!]
    const entries = Object.entries(value)
    if (key === undefined || Object.hasOwn(value, key) || position > entries.length)
      throw new TypeError('Invalid insertion')
    entries.splice(position, 0, [key, null])
    return Object.fromEntries(entries)
  }
  const key = Object.keys(value)[position]
  if (key === undefined || !Object.hasOwn(schema.properties, key)) throw new TypeError('Invalid slot path')
  value[key] = insert(schema.properties[key], value[key], slot, depth + 1)
  return value
}

function receipt(
  tool: ToolDefinition,
  call: ToolCall,
  { schema, decode }: Compiled,
  original: unknown,
  json: string,
) {
  const decoded = decode(call.name, original)
  if (JSON.stringify(decoded) !== call.argumentsJson) return
  const slots: number[][] = []
  collect(tool.inputSchema, original, decoded, [], slots)
  if (!slots.length) return
  const digest = sha256([call.id, call.name, call.argumentsJson, json, schema, slots])
  return { version: 1, schema, digest, slots } as const
}

export function captureSubscriptionShape(
  tool: ToolDefinition,
  call: ToolCall,
  originalJson: string,
): SubscriptionShape | undefined {
  try {
    if (typeof originalJson !== 'string' || originalJson === call.argumentsJson) return
    const codec = codecFor(tool, call)
    if (!codec) return
    const original: unknown = JSON.parse(originalJson)
    if (
      !record(original) ||
      !boundedJson(original, maxSlotLength - 1) ||
      JSON.stringify(original) !== originalJson
    )
      return
    const shape = receipt(tool, call, codec, original, originalJson)
    if (shape && Buffer.byteLength(JSON.stringify(shape)) <= maxShapeBytes) return shape
  } catch {
    return
  }
}

export function replaySubscriptionShape(
  tool: ToolDefinition,
  call: ToolCall,
  shape: unknown,
): string | undefined {
  try {
    if (!isSubscriptionShape(shape)) return
    const codec = codecFor(tool, call)
    if (!codec || codec.schema !== shape.schema) return
    let original: unknown = JSON.parse(call.argumentsJson)
    if (!record(original) || !boundedJson(original, maxSlotLength - 1)) return
    for (const slot of shape.slots) original = insert(tool.inputSchema, original, slot)
    const json = JSON.stringify(original)
    // Re-derive the canonical omissions with the live decoder, even for a
    // receipt whose hashes match. Only promoted nulls can disappear.
    const check = receipt(tool, call, codec, original, json)
    if (check && check.digest === shape.digest && JSON.stringify(check.slots) === JSON.stringify(shape.slots))
      return json
  } catch {
    return
  }
}
