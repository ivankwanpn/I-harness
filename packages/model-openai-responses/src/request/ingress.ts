import { finalValidationError, validationCollector } from "@ih-neo/model-wire"

type RawCarrier =
  | { status: "absent" }
  | { status: "data"; value: unknown }
  | { status: "unsafe" }

function rejectNativeReplay(): never {
  const check = validationCollector("openai-responses")
  check.issue("native-replay", "native", "native-replay")
  check.native("incompatible")
  const rejected = check.finish()
  if (rejected.kind === "rejected") throw finalValidationError(rejected.reason, rejected.report)
  throw new Error("Unable to reject invalid native ingress")
}

/** Read a single carrier without invoking accessors or inherited properties. */
function inspectCarrier(container: object, key: string): RawCarrier {
  let current: object | null = container
  let inherited = false
  try {
    while (current !== null) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key)
      if (descriptor) {
        if (inherited || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value"))
          return { status: "unsafe" }
        return { status: "data", value: descriptor.value }
      }
      current = Object.getPrototypeOf(current)
      inherited = true
    }
  } catch {
    return { status: "unsafe" }
  }
  return { status: "absent" }
}

/**
 * Validate that native continuation metadata is plain data without invoking any
 * getter. The validator does not add a producer witness to Responses; it only
 * keeps the existing replay checks fail-closed before snapshotting can erase
 * accessor, prototype or sparse-array defects.
 */
function validateContinuationData(value: unknown, seen: Set<object>): void {
  if (value === null || value === undefined) return
  const kind = typeof value
  if (kind === "string" || kind === "number" || kind === "boolean") return
  if (kind !== "object") rejectNativeReplay()
  const object = value as object
  if (seen.has(object)) return
  seen.add(object)
  let prototype: object | null
  let keys: (string | symbol)[]
  try {
    prototype = Object.getPrototypeOf(object)
    keys = Reflect.ownKeys(object)
  } catch {
    rejectNativeReplay()
  }
  if (Array.isArray(object)) {
    if (prototype !== Array.prototype) rejectNativeReplay()
    let length = 0
    try {
      const descriptor = Object.getOwnPropertyDescriptor(object, "length")
      if (
        !descriptor ||
        !Object.hasOwn(descriptor, "value") ||
        !Number.isSafeInteger(descriptor.value) ||
        descriptor.value < 0
      )
        rejectNativeReplay()
      length = descriptor.value as number
    } catch {
      rejectNativeReplay()
    }
    if (keys.length !== length + 1) rejectNativeReplay()
    for (const key of keys)
      if (typeof key !== "string" || (key !== "length" && !/^(?:0|[1-9][0-9]*)$/.test(key)))
        rejectNativeReplay()
    for (let index = 0; index < length; index++) {
      let descriptor: PropertyDescriptor | undefined
      try {
        descriptor = Object.getOwnPropertyDescriptor(object, String(index))
      } catch {
        rejectNativeReplay()
      }
      if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value"))
        rejectNativeReplay()
      validateContinuationData(descriptor.value, seen)
    }
    return
  }
  if (prototype !== Object.prototype && prototype !== null) rejectNativeReplay()
  for (const key of keys) {
    if (typeof key !== "string") rejectNativeReplay()
    let descriptor: PropertyDescriptor | undefined
    try {
      descriptor = Object.getOwnPropertyDescriptor(object, key)
    } catch {
      rejectNativeReplay()
    }
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value"))
      rejectNativeReplay()
    validateContinuationData(descriptor.value, seen)
  }
}

export function assertResponsesRequestIngress(request: unknown): void {
  if (!request || typeof request !== "object" || Array.isArray(request)) return
  const messagesCarrier = inspectCarrier(request, "messages")
  if (messagesCarrier.status === "unsafe") rejectNativeReplay()
  if (messagesCarrier.status !== "data" || !Array.isArray(messagesCarrier.value)) return
  const messages = messagesCarrier.value
  let length = 0
  try {
    const descriptor = Object.getOwnPropertyDescriptor(messages, "length")
    if (
      !descriptor ||
      !Object.hasOwn(descriptor, "value") ||
      !Number.isSafeInteger(descriptor.value) ||
      descriptor.value < 0
    )
      rejectNativeReplay()
    length = descriptor.value as number
  } catch {
    rejectNativeReplay()
  }
  for (let index = 0; index < length; index++) {
    let element: PropertyDescriptor | undefined
    try {
      element = Object.getOwnPropertyDescriptor(messages, String(index))
    } catch {
      rejectNativeReplay()
    }
    if (!element || element.enumerable !== true || !Object.hasOwn(element, "value"))
      rejectNativeReplay()
    const message = element.value
    if (!message || (typeof message !== "object" && typeof message !== "function")) continue
    const role = inspectCarrier(message, "role")
    const content = inspectCarrier(message, "content")
    const continuation = inspectCarrier(message, "providerContinuation")
    if (role.status === "unsafe" || content.status === "unsafe" || continuation.status === "unsafe")
      rejectNativeReplay()
    if (continuation.status !== "data") continue
    const value = continuation.value
    if (value === null || value === undefined) continue
    validateContinuationData(value, new Set())
    if (typeof value !== "object" || Array.isArray(value)) continue
    const kind = inspectCarrier(value, "kind")
    if (kind.status !== "data") continue
    if (kind.value === "openai-responses") {
      const reasoningItems = inspectCarrier(value, "reasoningItems")
      const outputOrder = inspectCarrier(value, "outputOrder")
      const nativeItems = inspectCarrier(value, "nativeItems")
      const nativeToolSearch = inspectCarrier(value, "nativeToolSearch")
      if (
        reasoningItems.status === "data" &&
        reasoningItems.value !== undefined &&
        !Array.isArray(reasoningItems.value)
      )
        rejectNativeReplay()
      if (outputOrder.status === "data" && outputOrder.value !== undefined && !Array.isArray(outputOrder.value))
        rejectNativeReplay()
      if (
        nativeItems.status === "data" &&
        nativeItems.value !== undefined &&
        (!Array.isArray(nativeItems.value) ||
          nativeItems.value.some(item => !item || typeof item !== "object" || Array.isArray(item)))
      )
        rejectNativeReplay()
      if (nativeToolSearch.status === "data" && nativeToolSearch.value !== undefined) {
        const mode = inspectCarrier(nativeToolSearch.value as object, "mode")
        if (
          nativeToolSearch.value === null ||
          typeof nativeToolSearch.value !== "object" ||
          Array.isArray(nativeToolSearch.value) ||
          mode.status !== "data" ||
          (mode.value !== "hosted" && mode.value !== "client")
        )
          rejectNativeReplay()
      }
      if (
        (nativeToolSearch.status === "data" && nativeToolSearch.value !== undefined) &&
        !(nativeItems.status === "data" && Array.isArray(nativeItems.value) && nativeItems.value.length > 0)
      )
        rejectNativeReplay()
    } else if (kind.value === "openai-compatible") {
      const reasoningContent = inspectCarrier(value, "reasoningContent")
      if (
        reasoningContent.status === "data" &&
        reasoningContent.value !== undefined &&
        typeof reasoningContent.value !== "string"
      )
        rejectNativeReplay()
    }
  }
}
