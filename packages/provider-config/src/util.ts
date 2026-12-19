export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

/** Define an own enumerable data property even for names such as `__proto__`. */
export function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== ""
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

/** Clone a JSON-shaped document value, retaining reserved own key names. */
export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

const INVALID_JSON_VALUE = Symbol("invalid-json-value")

function clonePlainJsonValue(value: unknown, stack: Set<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : INVALID_JSON_VALUE
  if (typeof value !== "object") return INVALID_JSON_VALUE
  if (stack.has(value)) return INVALID_JSON_VALUE
  if (Array.isArray(value)) {
    stack.add(value)
    const out: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) {
        stack.delete(value)
        return INVALID_JSON_VALUE
      }
      const cloned = clonePlainJsonValue(value[index], stack)
      if (cloned === INVALID_JSON_VALUE) {
        stack.delete(value)
        return INVALID_JSON_VALUE
      }
      out.push(cloned)
    }
    stack.delete(value)
    return Object.freeze(out)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return INVALID_JSON_VALUE
  if (Object.getOwnPropertySymbols(value).length > 0) return INVALID_JSON_VALUE
  stack.add(value)
  const out: Record<string, unknown> = {}
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value")) {
      stack.delete(value)
      return INVALID_JSON_VALUE
    }
    const cloned = clonePlainJsonValue(descriptor.value, stack)
    if (cloned === INVALID_JSON_VALUE) {
      stack.delete(value)
      return INVALID_JSON_VALUE
    }
    setOwn(out, key, cloned)
  }
  stack.delete(value)
  return Object.freeze(out)
}

/**
 * Validate and clone one opaque plain JSON object (deeply frozen). Non-plain
 * objects, accessors, cycles, non-finite numbers and non-JSON values return
 * undefined; field vocabulary and semantics belong to the consuming adapter.
 */
export function clonePlainJsonObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!isRecord(value)) return undefined
  const cloned = clonePlainJsonValue(value, new Set())
  return cloned === INVALID_JSON_VALUE ? undefined : (cloned as Readonly<Record<string, unknown>>)
}

/** Copy every own enumerable property except `skip` using data-property semantics. */
export function copyOwn(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  skip?: ReadonlySet<string>,
): void {
  for (const [key, value] of Object.entries(source)) {
    if (skip?.has(key)) continue
    setOwn(target, key, cloneJson(value))
  }
}
