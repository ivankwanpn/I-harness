import {
  canReplayContinuation,
  canonicalJsonFingerprint,
  finalValidationError,
  isAnthropicServerToolSearchMode,
  projectionFingerprint,
  replayBlockOrder,
  replayVisibleToolOrder,
  stringifyJsonData,
  validateAnthropicToolSearchItems,
  validationCollector,
  type LLMContentPart,
  type LLMMessage,
  type LLMRequest,
  type ProviderContinuation,
} from "@ih-neo/model-wire"
import type { AnthropicConfig } from "../types.ts"
import type { ResolvedAnthropicToolSearch } from "./native-search.ts"

function nativeReplayFailure(): never {
  const check = validationCollector("anthropic-messages")
  check.issue("native-replay", "native", "native-replay")
  check.native("incompatible")
  const rejected = check.finish()
  if (rejected.kind === "rejected") throw finalValidationError(rejected.reason, rejected.report)
  throw new Error("Unable to reject incompatible native continuation")
}

export function fingerprintPrefix(system: unknown, tools: unknown, messages: unknown): string {
  return projectionFingerprint({ system, tools, messages })
}

// Shape LLM content parts into Anthropic Messages content blocks. String
// content stays the legacy string. The same native text/image shape is legal
// inside tool_result; neutral image objects must never reach that wire.
function toAnthropicContent(content: string | LLMContentPart[]): unknown {
  if (typeof content === "string") return content
  return content.map((part) =>
    part.type === "text"
      ? { type: "text", text: part.text }
      : { type: "image", source: { type: "base64", media_type: part.image.mediaType, data: part.image.dataBase64 } },
  )
}

/** Map the projected transcript; continuation chain validity belongs to this request. */
export function toWireMessages(config: AnthropicConfig, request: LLMRequest, messages: LLMMessage[], wireTools: unknown[], native?: ResolvedAnthropicToolSearch): { role: "user" | "assistant"; content: unknown }[] {
  const wireMessages: { role: "user" | "assistant"; content: unknown }[] = []
  let toolResults: unknown[] | undefined
  let invalidThinkingChain = false
  for (const m of messages) {
    if (m.role === "tool") {
      if (toolResults === undefined) {
        toolResults = []
        wireMessages.push({ role: "user", content: toolResults })
      }
      toolResults.push({ type: "tool_result", tool_use_id: m.toolCallId, content: toAnthropicContent(m.content), ...(m.isError === true ? { is_error: true } : {}) })
      continue
    }
    toolResults = undefined
    const nativeContinuation = m.role === "assistant" && (m.providerContinuation as ProviderContinuation | undefined)?.kind === "anthropic"
      ? m.providerContinuation as Extract<ProviderContinuation, { kind: "anthropic" }> : undefined
    const declaredNative = nativeContinuation !== undefined && (
      nativeContinuation.nativeToolSearch !== undefined ||
      nativeContinuation.nativeItems !== undefined ||
      nativeContinuation.contentOrder?.some((entry) => entry.kind === "native") === true
    )
    if (m.role === "assistant" && (m.toolCalls?.length || m.thinkingBlocks?.length || declaredNative)) {
      const calls = m.toolCalls ?? []
      // New streams keep the provider's interleaved block order. Older
      // sessions without that metadata retain the canonical fallback.
      const nativeValue = m.providerContinuation as ProviderContinuation | undefined
      const continuation = nativeValue?.kind === "anthropic" ? nativeValue : undefined
      let replayNative: Record<string, unknown>[] | undefined
      if (declaredNative) {
        const mode = continuation?.nativeToolSearch?.mode
        if (!continuation || !isAnthropicServerToolSearchMode(mode) || !Array.isArray(continuation.nativeItems) ||
          continuation.nativeItems.length === 0 ||
          continuation.nativeSearchFingerprint !== canonicalJsonFingerprint(continuation.nativeItems) ||
          validateAnthropicToolSearchItems(continuation.nativeItems, { mode }) !== undefined ||
          !Array.isArray(continuation.contentOrder) ||
          continuation.contentOrder.filter((entry) => entry.kind === "native").length !== continuation.nativeItems.length ||
          continuation.contentOrder.filter((entry) => entry.kind === "native").some((entry, ordinal) => entry.kind === "native" && entry.index !== ordinal))
          nativeReplayFailure()
        if (native && mode === native.mode && canReplayContinuation(continuation, config)) {
          if (
            continuation.prefixFingerprint !== fingerprintPrefix(request.systemPrompt, wireTools, wireMessages) ||
            validateAnthropicToolSearchItems(continuation.nativeItems, { mode, authorized: native.authorized }) !== undefined
          ) nativeReplayFailure()
          replayNative = continuation.nativeItems
        }
      }
      const replayingNative = replayNative !== undefined
      const sourceMatches = nativeValue?.kind === undefined || continuation !== undefined && canReplayContinuation(continuation, config)
      const prefixMatches = continuation?.prefixFingerprint === undefined || continuation.prefixFingerprint === fingerprintPrefix(request.systemPrompt, wireTools, wireMessages)
      const toolsMatch = continuation?.prefixFingerprint === undefined || (continuation.toolBindings?.length ?? 0) === calls.length && (continuation.toolBindings ?? []).every((binding, index) => {
        const call = calls[index]
        return call !== undefined && binding.name === call.name && binding.inputJson === stringifyJsonData(call.args) && (binding.id === undefined || binding.id === call.id)
      })
      if (m.thinkingBlocks?.length) {
        // A later response produced after earlier blocks were dropped has
        // its own valid prefix. Its fingerprint starts a new chain.
        if (continuation?.prefixFingerprint !== undefined) invalidThinkingChain = !sourceMatches || !prefixMatches || !toolsMatch
        else if (!sourceMatches) invalidThinkingChain = true
      }
      let replayThinking = invalidThinkingChain ? [] : m.thinkingBlocks ?? []
      const toolBlocks = calls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.args }))
      const order = continuation && sourceMatches ? continuation.contentOrder?.filter((entry) => replayingNative || entry.kind !== "native") : undefined
      let orderedContent = replayBlockOrder<unknown>(invalidThinkingChain ? order?.filter((entry) => entry.kind !== "reasoning") : order, m.content, replayThinking, toolBlocks, (text) => ({ type: "text", text }), calls, replayNative)
      if (order && orderedContent === undefined && replayThinking.length) {
        invalidThinkingChain = true
        replayThinking = []
        orderedContent = replayBlockOrder<unknown>(order.filter((entry) => entry.kind !== "reasoning"), m.content, [], toolBlocks, (text) => ({ type: "text", text }), calls, replayNative)
      }
      if (replayingNative && orderedContent === undefined) nativeReplayFailure()
      const portable = !orderedContent && !sourceMatches ? replayVisibleToolOrder<unknown>(m, toolBlocks, text => ({ type: "text", text })) : undefined
      const content: unknown[] = orderedContent ?? portable ?? [...replayThinking, ...(m.content.trim() !== "" ? [{ type: "text", text: m.content }] : []), ...toolBlocks]
      wireMessages.push({ role: "assistant", content })
      continue
    }
    wireMessages.push({ role: m.role, content: toAnthropicContent(m.content) })
  }
  return wireMessages
}
