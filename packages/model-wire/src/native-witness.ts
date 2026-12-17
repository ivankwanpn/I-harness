import type { LLMMessage, ProviderContinuation } from "./types.ts"
import { finalValidationError, validationCollector } from "./validation.ts"

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)
const digest = (value: unknown): boolean =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
type NativeRoute = "anthropic-messages" | "gemini" | "bedrock"

function closed(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  return (
    [Object.prototype, null].includes(Object.getPrototypeOf(value) as object) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every((key) => {
      if (typeof key !== "string" || ![...required, ...optional].includes(key)) return false
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value")
    })
  )
}

/**
 * Data-only nested carrier gate shared by append, staged persistence and load.
 * Historical absence is preserved; no native/provider dependency enters here.
 */
export function validNativeProducerWitness(continuation: unknown, visibleText: string): boolean {
  if (!record(continuation)) return true
  if (!Object.hasOwn(continuation, "producerWitness")) return !("producerWitness" in continuation)
  const property = Object.getOwnPropertyDescriptor(continuation, "producerWitness")
  if (!property?.enumerable || !Object.hasOwn(property, "value")) return false
  try {
    checkWitness(continuation, property.value, visibleText)
    return true
  } catch {
    return false
  }
}

function checkWitness(
  continuation: Record<string, unknown>,
  value: unknown,
  visibleText: string,
): void {
  const fail: () => never = () => {
    throw new Error("invalid native producer witness")
  }
  const witness = value
  if (!record(witness)) fail()
  if (continuation.kind === "anthropic") {
    if (
      !closed(
        witness as Record<string, unknown>,
        ["version", "thinkingConfigId", "effortConfigId", "interleavedBeta", "mode", "interleaving"],
        ["budgetTokens"],
      ) ||
      witness!.version !== 1 ||
      !digest(witness!.thinkingConfigId) ||
      !digest(witness!.effortConfigId) ||
      typeof witness!.interleavedBeta !== "boolean" ||
      !["absent", "disabled", "manual", "adaptive", "between_tools", "unknown"].includes(
        witness!.mode as string,
      ) ||
      !["enabled", "disabled", "unknown"].includes(witness!.interleaving as string) ||
      (witness!.mode === "manual"
        ? !Number.isSafeInteger(witness!.budgetTokens) || (witness!.budgetTokens as number) < 1
        : Object.hasOwn(witness as object, "budgetTokens"))
    )
      fail()
  } else if (continuation.kind === "bedrock") {
    const reasoningBlocks = continuation.reasoningBlocks
    const contentOrder = continuation.contentOrder
    if (
      !closed(
        witness as Record<string, unknown>,
        ["version", "messagesPrefixId", "inputSurfaceId", "callsId", "callCount"],
      ) ||
      witness!.version !== 1 ||
      !digest(witness!.messagesPrefixId) ||
      !digest(witness!.inputSurfaceId) ||
      !digest(witness!.callsId) ||
      !Number.isSafeInteger(witness!.callCount) ||
      (witness!.callCount as number) < 0 ||
      !Array.isArray(reasoningBlocks) ||
      !Array.isArray(contentOrder)
    )
      fail()
    const reasoning = new Set<number>()
    const tools = new Set<number>()
    let text = ""
    for (const entry of contentOrder as unknown[]) {
      if (!record(entry)) fail()
      if (entry.kind === "text" && typeof entry.text === "string") text += entry.text
      else if (entry.kind === "reasoning" || entry.kind === "tool") {
        const seen = entry.kind === "tool" ? tools : reasoning
        const maximum =
          entry.kind === "tool" ? (witness!.callCount as number) : (reasoningBlocks as unknown[]).length
        if (
          !Number.isSafeInteger(entry.index) ||
          (entry.index as number) < 0 ||
          (entry.index as number) >= maximum ||
          seen.has(entry.index as number)
        )
          fail()
        seen.add(entry.index as number)
      } else fail()
    }
    if (
      tools.size !== witness!.callCount ||
      reasoning.size !== (reasoningBlocks as unknown[]).length ||
      text !== visibleText
    )
      fail()
  } else fail()
  if (new TextEncoder().encode(JSON.stringify(witness)).byteLength > 512) fail()
}

/**
 * Route-explicit native ingress, before snapshot/lowering can erase own-field
 * or prototype defects. This validates metadata, not the replay contract.
 */
export function assertNativeProducerWitnesses(
  messages: readonly LLMMessage[],
  route: NativeRoute,
): void {
  const kind = route === "anthropic-messages" ? "anthropic" : route
  for (const message of messages) {
    if (message.role !== "assistant") continue
    const continuation = message.providerContinuation as ProviderContinuation | undefined
    if (continuation?.kind !== kind) continue
    if (validNativeProducerWitness(continuation, message.content)) continue
    throwNativeReplay(route)
  }
}

function throwNativeReplay(route: NativeRoute): never {
  const check = validationCollector(route)
  check.issue("native-replay", "native", "native-replay")
  check.native("incompatible")
  const rejected = check.finish()
  if (rejected.kind === "rejected")
    throw finalValidationError(rejected.reason, rejected.report)
  throw new Error("Unable to reject invalid native ingress")
}

type RawCarrier =
  | { status: "absent" }
  | { status: "data"; value: unknown }
  | { status: "unsafe" }

/**
 * Read one native carrier without invoking any getter. Normal plain objects
 * and arrays expose own enumerable data properties; accessors, inherited
 * carriers and non-enumerable metadata fail closed before snapshotting.
 */
function inspectRawCarrier(container: object, key: string): RawCarrier {
  let current: object | null = container
  let inherited = false
  try {
    while (current !== null) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key)
      if (descriptor) {
        if (
          inherited ||
          descriptor.enumerable !== true ||
          !Object.hasOwn(descriptor, "value")
        )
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

function inspectContinuationCarriers(continuation: object, route: NativeRoute): void {
  if (
    inspectRawCarrier(continuation, "kind").status === "unsafe" ||
    inspectRawCarrier(continuation, "producerWitness").status === "unsafe"
  )
    throwNativeReplay(route)
}

/**
 * Raw-descriptor native ingress for request objects, arrays, messages and
 * continuations. It never reads an accessor or inherited carrier while
 * inspecting, then delegates safe data-only witnesses to the route metadata
 * validator. This closes stateful getter disagreement between ingress checks
 * and later snapshot/lowering passes.
 */
export function assertNativeRequestIngress(
  request: unknown,
  route: NativeRoute,
): void {
  if (!request || typeof request !== "object" || Array.isArray(request)) return
  const messagesCarrier = inspectRawCarrier(request, "messages")
  if (messagesCarrier.status === "unsafe") throwNativeReplay(route)
  if (messagesCarrier.status !== "data" || !Array.isArray(messagesCarrier.value))
    return
  const messages = messagesCarrier.value
  let lengthDescriptor: PropertyDescriptor | undefined
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(messages, "length")
  } catch {
    throwNativeReplay(route)
  }
  if (
    !lengthDescriptor ||
    !Object.hasOwn(lengthDescriptor, "value") ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0
  )
    throwNativeReplay(route)
  const safeMessages: LLMMessage[] = []
  for (let index = 0; index < lengthDescriptor.value; index++) {
    let element: PropertyDescriptor | undefined
    try {
      element = Object.getOwnPropertyDescriptor(messages, String(index))
    } catch {
      throwNativeReplay(route)
    }
    if (!element || element.enumerable !== true || !Object.hasOwn(element, "value"))
      throwNativeReplay(route)
    const message = element.value
    if (!message || (typeof message !== "object" && typeof message !== "function")) continue
    const role = inspectRawCarrier(message, "role")
    const content = inspectRawCarrier(message, "content")
    const providerContinuation = inspectRawCarrier(message, "providerContinuation")
    if (
      role.status === "unsafe" ||
      content.status === "unsafe" ||
      providerContinuation.status === "unsafe"
    )
      throwNativeReplay(route)
    if (
      providerContinuation.status === "data" &&
      providerContinuation.value !== null &&
      (typeof providerContinuation.value === "object" ||
        typeof providerContinuation.value === "function")
    )
      inspectContinuationCarriers(providerContinuation.value as object, route)
    safeMessages.push({
      role: role.status === "data" ? role.value : undefined,
      content: content.status === "data" ? content.value : undefined,
      ...(providerContinuation.status === "data"
        ? { providerContinuation: providerContinuation.value }
        : {}),
    } as LLMMessage)
  }
  assertNativeProducerWitnesses(safeMessages, route)
}
