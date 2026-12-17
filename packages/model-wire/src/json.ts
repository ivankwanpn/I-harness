import { createHash } from "node:crypto"

/**
 * JSON-data serialization with native JSON semantics. `undefined` at the root
 * (or a root function/symbol) has no representation, as with JSON.stringify.
 * Protocol payloads use this function so bodies, measurements and hashes all
 * observe the same bytes.
 */
export function stringifyJsonData(value: unknown): string | undefined {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return undefined
  return JSON.stringify(value)
}

/**
 * Deterministic JSON for ordinary JSON data: object keys are lexically sorted,
 * undefined object members are omitted and undefined array members become null.
 * This is not an encoding for accessor-heavy class instances; use
 * stringifyJsonData for wire payloads with native JSON semantics.
 */
export function canonicalJsonData(value: unknown): string {
  const ancestors = new Set<object>()
  function encode(item: unknown): string | undefined {
    if (item !== null && typeof item === "object") {
      const toJSON = (item as { toJSON?: unknown }).toJSON
      if (typeof toJSON === "function") return encode(Reflect.apply(toJSON, item, [""]))
    }
    if (item === null) return "null"
    switch (typeof item) {
      case "string":
      case "boolean":
        return JSON.stringify(item)
      case "number":
        return Number.isFinite(item) ? JSON.stringify(Object.is(item, -0) ? 0 : item) : "null"
      case "bigint":
        throw new TypeError("Do not know how to serialize a BigInt")
      case "undefined":
      case "function":
      case "symbol":
        return undefined
      case "object":
        break
    }
    const object = item as object
    if (ancestors.has(object)) throw new TypeError("Converting circular structure to JSON")
    ancestors.add(object)
    try {
      if (Array.isArray(object)) {
        const parts: string[] = []
        for (let index = 0; index < object.length; index++) {
          parts.push(encode(object[index]) ?? "null")
        }
        return `[${parts.join(",")}]`
      }
      const fields = object as Record<string, unknown>
      const parts: string[] = []
      for (const key of Object.keys(fields).sort()) {
        const child = encode(fields[key])
        if (child !== undefined) parts.push(`${JSON.stringify(key)}:${child}`)
      }
      return `{${parts.join(",")}}`
    } finally {
      ancestors.delete(object)
    }
  }
  return encode(value) ?? "null"
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex")
}

/** Legacy/evidence-compatible order-sensitive projection fingerprint. */
export function projectionFingerprint(value: unknown): string {
  return sha256Hex(stringifyJsonData(value) ?? "null")
}

/** Canonical JSON hash: equal JSON data with different member order hashes equally. */
export function canonicalJsonFingerprint(value: unknown): string {
  return sha256Hex(canonicalJsonData(value))
}

/**
 * Tagged SDK-command data encoding used by the v2 projection identity. Every
 * node is tagged, including containers, so user objects cannot impersonate
 * bytes, arrays or the encoding itself. Work stays on an explicit stack.
 * The domain namespace and encoding are preserved from the v2 measurement
 * format so existing projection digests stay comparable.
 */
export function encodeSdkCommandData(value: unknown): string {
  type Work = { value: unknown; before: string; after: string } | { leave: object; after: string }
  const parts: string[] = []
  const ancestors = new Set<object>()
  const work: Work[] = [{ value, before: "", after: "" }]
  while (work.length) {
    const task = work.pop()!
    if ("leave" in task) {
      ancestors.delete(task.leave)
      parts.push(`]]${task.after}`)
      continue
    }
    const item = task.value
    if (task.before) parts.push(task.before)
    if (item instanceof Uint8Array) {
      parts.push(`["bytes",${JSON.stringify(Buffer.from(item).toString("base64"))}]${task.after}`)
      continue
    }
    if (item instanceof Date) {
      parts.push(`["date",${JSON.stringify(item.toISOString())}]${task.after}`)
      continue
    }
    if (item === null) {
      parts.push(`["null"]${task.after}`)
      continue
    }
    if (item === undefined) {
      parts.push(`["undefined"]${task.after}`)
      continue
    }
    const type = typeof item
    if (typeof item !== "object") {
      if (
        type !== "string" &&
        type !== "boolean" &&
        (type !== "number" || !Number.isFinite(item as number))
      )
        throw new TypeError("SDK command identity requires finite data")
      parts.push(`["${type}",${JSON.stringify(item)}]${task.after}`)
      continue
    }
    if (ancestors.has(item)) throw new TypeError("SDK command identity requires acyclic data")
    ancestors.add(item)
    work.push({ leave: item, after: task.after })
    const array = Array.isArray(item)
    const keys = array
      ? Array.from({ length: item.length }, (_, index) => String(index))
      : Object.keys(item).sort()
    parts.push(array ? '["array",[' : '["object",[')
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index]!
      const child = (item as Record<string, unknown>)[key]
      const comma = index === 0 ? "" : ","
      work.push({
        value: child,
        before: array ? comma : `${comma}[${JSON.stringify(key)},`,
        after: array ? "" : "]",
      })
    }
  }
  return parts.join("")
}

export type ProjectionDigestDomain = "binding" | "shape" | "unit" | "input" | "prefix-seed" | "prefix-link"
export type PayloadDigestDomain = "http-json-body" | "sdk-command-estimate"

/** Domains and versions are part of the bytes, never metadata relabeling. */
export function encodedProjectionDigest(
  domain: ProjectionDigestDomain | PayloadDigestDomain,
  encoded: string,
): string {
  return createHash("sha256")
    .update(`i-harness:projection:v2:${domain}\0`, "utf8")
    .update(encoded, "utf8")
    .digest("hex")
}

export function semanticProjectionDigest(domain: ProjectionDigestDomain, value: unknown): string {
  return encodedProjectionDigest(domain, encodeSdkCommandData(value))
}
