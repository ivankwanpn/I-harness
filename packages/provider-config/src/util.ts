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
