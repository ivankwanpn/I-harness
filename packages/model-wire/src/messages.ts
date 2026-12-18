import { createHash } from "node:crypto"
import { InvalidImageError, validateImage } from "@ih-neo/image-validation"
import { modelAbortError, throwIfAborted } from "./errors.ts"
import type {
  LLMContentPart,
  LLMMessage,
  ProviderBlockOrderEntry,
  ProviderContinuation,
} from "./types.ts"

/** Preserve a tool failure on protocols whose result envelope carries only content. */
export function textProtocolToolResult(
  message: Extract<LLMMessage, { role: "tool" }>,
): string | LLMContentPart[] {
  if (!message.isError) return message.content
  const status = "Tool returned an error.\n"
  return typeof message.content === "string"
    ? status + message.content
    : [{ type: "text", text: status }, ...message.content]
}

/** Used when a protocol can carry the image only in a separate user message. */
export function toolResultImageLabel(callId: string): string {
  return `Images from tool call ${JSON.stringify(callId)}:`
}

/** Native replay metadata belongs to the route that produced it. Older logs
 * without provenance remain readable; new records reject a different model or
 * provider profile before protocol serialization. */
export function canReplayContinuation(
  source: { model?: string; providerId?: string },
  target: { model: string; providerId?: string },
): boolean {
  return (
    (source.model === undefined || source.model === target.model) &&
    (source.providerId === undefined || source.providerId === target.providerId)
  )
}

/** Rebuild a provider's assistant block order without trusting stale metadata.
 * The neutral message remains authoritative for text and tool arguments; an
 * invalid or rewritten order returns undefined for the adapter's legacy path. */
export function replayBlockOrder<T>(
  order: readonly ProviderBlockOrderEntry[] | undefined,
  content: string,
  reasoning: readonly T[],
  tools: readonly T[],
  textBlock: (text: string, phase?: string | null, thoughtSignature?: string) => T,
  calls?: readonly { id?: string }[],
  native?: readonly T[],
): T[] | undefined {
  if (!order) return undefined
  const result: T[] = []
  const seenReasoning = new Set<number>()
  const seenTools = new Set<number>()
  const seenNative = new Set<number>()
  let visibleText = ""
  for (const entry of order) {
    if (entry.kind === "text") {
      visibleText += entry.text
      result.push(textBlock(entry.text, entry.phase, entry.thoughtSignature))
    } else if (entry.kind === "reasoning") {
      if (
        !Number.isSafeInteger(entry.index) ||
        entry.index < 0 ||
        seenReasoning.has(entry.index) ||
        reasoning[entry.index] === undefined
      )
        return undefined
      seenReasoning.add(entry.index)
      result.push(reasoning[entry.index]!)
    } else if (entry.kind === "native") {
      if (
        !Number.isSafeInteger(entry.index) ||
        entry.index < 0 ||
        seenNative.has(entry.index) ||
        native?.[entry.index] === undefined
      )
        return undefined
      seenNative.add(entry.index)
      result.push(native[entry.index]!)
    } else {
      if (
        !Number.isSafeInteger(entry.index) ||
        entry.index < 0 ||
        seenTools.has(entry.index) ||
        tools[entry.index] === undefined ||
        (entry.id !== undefined && calls?.[entry.index]?.id !== entry.id)
      )
        return undefined
      seenTools.add(entry.index)
      result.push(tools[entry.index]!)
    }
  }
  return visibleText === content &&
    seenReasoning.size === reasoning.length &&
    seenTools.size === tools.length &&
    seenNative.size === (native?.length ?? 0)
    ? result
    : undefined
}

/** Text after a tool call cannot be reconstructed from the two flattened fields. */
export function hasTextAfterTool(order: readonly ProviderBlockOrderEntry[]): boolean {
  const firstTool = order.findIndex((entry) => entry.kind === "tool")
  return (
    firstTool >= 0 &&
    order.some((entry, index) => index > firstTool && entry.kind === "text" && entry.text.length > 0)
  )
}

export function hasReorderedTools(order: readonly ProviderBlockOrderEntry[]): boolean {
  let next = 0
  for (const entry of order) {
    if (entry.kind !== "tool") continue
    if (entry.index !== next) return true
    next++
  }
  return false
}

/** The provider's block positions can differ from the order in which calls
 * completed. Bind a permutation to its original, identifiable tool calls. */
export function bindVisibleToolIds(
  order: readonly ProviderBlockOrderEntry[],
  calls: readonly { id?: string }[],
): readonly ProviderBlockOrderEntry[] {
  if (!hasReorderedTools(order)) return order
  const ids = calls.map((call) => call.id)
  const positions = order.flatMap((entry) => (entry.kind === "tool" ? [entry.index] : []))
  if (
    ids.some((id) => !id) ||
    new Set(ids).size !== calls.length ||
    positions.length !== calls.length ||
    new Set(positions).size !== calls.length ||
    positions.some((index) => !Number.isSafeInteger(index) || !ids[index])
  )
    return order
  return order.map((entry) =>
    entry.kind === "tool" ? { ...entry, id: ids[entry.index] } : entry,
  )
}

/** Preserve public text/tool ordering across block-based protocols. The
 * destination uses current tool arguments and receives no native metadata. */
export function replayVisibleToolOrder<T>(
  message: Extract<LLMMessage, { role: "assistant" }>,
  tools: readonly T[],
  textBlock: (text: string) => T,
): T[] | undefined {
  const native = message.providerContinuation as ProviderContinuation | undefined
  const order =
    native?.kind === "openai-responses"
      ? native.outputOrder
      : native?.kind === "gemini"
        ? native.partOrder
        : native?.kind === "anthropic" || native?.kind === "bedrock"
          ? native.contentOrder
          : undefined
  if (!order) return undefined
  const permuted = hasReorderedTools(order)
  if (!permuted && !hasTextAfterTool(order)) return undefined
  if (permuted && order.some((entry) => entry.kind === "tool" && entry.id === undefined))
    return undefined
  const visible = order.filter(
    (entry) => entry.kind === "tool" || (entry.kind === "text" && entry.text !== ""),
  )
  return replayBlockOrder(
    visible,
    message.content,
    [],
    tools,
    (text) => textBlock(text),
    message.toolCalls,
  )
}

// M14/M15 negative capability: part-level image parts are replaced with a
// deterministic text placeholder (the base64 prefix is a stable correlation
// hint, not the bytes). Canonical dataBase64 occurrences inside tool-role
// STRING content are masked so raw base64 bytes don't reach a text-only model.
function maskToolBase64(content: string): string {
  return content.replace(
    /"dataBase64":"([A-Za-z0-9+/]{8})[A-Za-z0-9+/=]*"/g,
    '"dataBase64":"[image omitted: base64:$1]"',
  )
}

function projectImagesForTextModel(messages: LLMMessage[]): LLMMessage[] {
  return messages.map((message) => {
    if (typeof message.content === "string") {
      if (message.role === "tool") return { ...message, content: maskToolBase64(message.content) }
      return message
    }
    // Assistant content is always a string; narrow explicitly on the role.
    if (message.role === "assistant") return message
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== "image") return part
        const image = part.image as { dataBase64?: unknown } | undefined
        return {
          type: "text" as const,
          text: `[image omitted: model is text-only; base64:${typeof image?.dataBase64 === "string" ? image.dataBase64.slice(0, 8) : "invalid"}]`,
        }
      }),
    }
  })
}

/** Transport-only image projection. Original messages and recorded evidence
 * stay immutable. Valid images are verified with @ih-neo/image-validation;
 * invalid images become bounded text placeholders with a correlation hint. */
export async function projectImagesForProvider(
  messages: LLMMessage[],
  vision: boolean,
  signal?: AbortSignal,
): Promise<LLMMessage[]> {
  if (!vision) return projectImagesForTextModel(messages)
  const result: LLMMessage[] = []
  let count = 0
  let bytes = 0
  for (const message of messages) {
    if (typeof message.content === "string" || message.role === "assistant") {
      result.push(message)
      continue
    }
    const content: LLMContentPart[] = []
    for (const part of message.content) {
      if (part.type !== "image") {
        content.push(part)
        continue
      }
      throwIfAborted(signal)
      try {
        count++
        bytes +=
          typeof part.image?.dataBase64 === "string"
            ? Math.ceil(part.image.dataBase64.length * 0.75)
            : 0
        if (count > 200 || bytes > 200 * 1024 * 1024)
          throw new InvalidImageError("request image count or byte limit exceeded")
        await validateImage(part.image, { signal })
        content.push(part)
      } catch (error) {
        // Image validation can reject with the caller's raw AbortSignal.reason.
        // That is private caller data, so cross the public boundary with one
        // fixed safe abort error instead of rethrowing it.
        if (signal?.aborted) throw modelAbortError()
        if (!(error instanceof InvalidImageError)) throw error
        const data = typeof part.image?.dataBase64 === "string" ? part.image.dataBase64 : ""
        const hash = createHash("sha256").update(data).digest("hex").slice(0, 16)
        content.push({
          type: "text",
          text: `[Image unavailable: ${error.message}; reference ${hash}. Original attachment is preserved in session history. Re-read or regenerate the image.]`,
        })
      }
    }
    result.push({ ...message, content })
  }
  return result
}
