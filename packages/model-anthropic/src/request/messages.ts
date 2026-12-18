import {
  canReplayContinuation,
  canonicalJsonFingerprint,
  finalValidationError,
  isAnthropicServerToolSearchMode,
  projectionFingerprint,
  replayBlockOrder,
  replayVisibleToolOrder,
  stringifyJsonData,
  validateAnthropicCallerRecords,
  validateAnthropicCodeExecutionItems,
  validateAnthropicContainer,
  validateAnthropicToolSearchItems,
  validationCollector,
  type LLMContentPart,
  type LLMMessage,
  type LLMRequest,
  type ProviderContinuation,
} from "@ih-neo/model-wire"
import type { AnthropicConfig } from "../types.ts"
import type { ResolvedAnthropicToolSearch } from "./native-search.ts"
import type { ResolvedAnthropicProgrammatic } from "./native-programmatic.ts"

type AnthropicWireCaller = { type: "direct" } | { type: "code_execution_20260120"; tool_id: string }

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
export function toWireMessages(
  config: AnthropicConfig,
  request: LLMRequest,
  messages: LLMMessage[],
  wireTools: unknown[],
  native?: ResolvedAnthropicToolSearch,
  programmatic?: ResolvedAnthropicProgrammatic,
): { messages: { role: "user" | "assistant"; content: unknown }[]; containerId?: string } {
  const wireMessages: { role: "user" | "assistant"; content: unknown }[] = []
  const declaredOpenRuns = new Set<string>()
  const replayOpenRuns = new Map<string, string | undefined>()
  let latestContainerId: string | undefined
  let replayProgrammatic: { callers: ReadonlyMap<string, AnthropicWireCaller> } | undefined
  let toolResults: unknown[] | undefined
  let invalidThinkingChain = false
  for (const m of messages) {
    if (m.role === "tool") {
      if (toolResults === undefined) {
        toolResults = []
        wireMessages.push({ role: "user", content: toolResults })
      }
      const programmaticResult = replayProgrammatic?.callers.get(m.toolCallId)?.type === "code_execution_20260120"
      if (programmaticResult && typeof m.content !== "string" && m.content.some((part) => part.type !== "text"))
        nativeReplayFailure()
      toolResults.push({ type: "tool_result", tool_use_id: m.toolCallId, content: toAnthropicContent(m.content), ...(m.isError === true ? { is_error: true } : {}) })
      continue
    }
    toolResults = undefined
    replayProgrammatic = undefined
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
      let replayOpaque: Record<string, unknown>[] | undefined
      let replayCallers: ReadonlyMap<string, AnthropicWireCaller> | undefined
      const programmaticContinuation = continuation !== undefined && (
        continuation.nativeProgrammatic !== undefined ||
        continuation.nativeProgrammaticFingerprint !== undefined ||
        continuation.nativeContainer !== undefined ||
        continuation.programCallers !== undefined ||
        continuation.nativeItems?.some((item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "code_execution_tool_result") === true
      )
      if (programmaticContinuation) {
        if (!continuation || continuation.nativeProgrammatic?.mode !== "anthropic-hosted-code-execution" ||
          continuation.nativeToolSearch !== undefined || continuation.nativeSearchFingerprint !== undefined ||
          !Array.isArray(continuation.nativeItems) ||
          validateAnthropicCodeExecutionItems(continuation.nativeItems) !== undefined ||
          !Array.isArray(continuation.programCallers) ||
          continuation.programCallers.some((entry) => typeof entry !== "object" || entry === null) ||
          !Array.isArray(continuation.contentOrder) ||
          continuation.contentOrder.filter((entry) => entry.kind === "native").length !== continuation.nativeItems.length ||
          continuation.contentOrder.filter((entry) => entry.kind === "native").some((entry, ordinal) => entry.kind === "native" && entry.index !== ordinal) ||
          continuation.nativeProgrammaticFingerprint !== canonicalJsonFingerprint({ nativeItems: continuation.nativeItems, programCallers: continuation.programCallers, container: continuation.nativeContainer ?? null, contentOrder: continuation.contentOrder }))
          nativeReplayFailure()
        const callIds = calls.map((call) => call.id).filter((id): id is string => typeof id === "string" && id.length > 0)
        if (callIds.length !== calls.length || validateAnthropicCallerRecords(continuation.programCallers, callIds) !== undefined)
          nativeReplayFailure()
        if (continuation.programCallers.length !== callIds.length) nativeReplayFailure()
        const containerCheck = continuation.nativeContainer === undefined ? undefined : validateAnthropicContainer(continuation.nativeContainer)
        if (containerCheck && !containerCheck.ok) nativeReplayFailure()
        const localRuns = new Set<string>()
        for (const item of continuation.nativeItems) {
          const entry = item as Record<string, unknown>
          if (entry.type === "server_tool_use") localRuns.add(entry.id as string)
          else if (localRuns.has(entry.tool_use_id as string)) localRuns.delete(entry.tool_use_id as string)
          else if (declaredOpenRuns.has(entry.tool_use_id as string)) declaredOpenRuns.delete(entry.tool_use_id as string)
          else nativeReplayFailure()
        }
        let programCalls = 0
        for (const entry of continuation.programCallers) {
          const caller = entry.caller as AnthropicWireCaller
          if (caller.type === "code_execution_20260120") {
            programCalls++
            if (!localRuns.has(caller.tool_id) && !declaredOpenRuns.has(caller.tool_id)) nativeReplayFailure()
          }
        }
        if (programCalls > 0 && !containerCheck?.ok) nativeReplayFailure()
        for (const run of localRuns) declaredOpenRuns.add(run)
        const replayingProgrammatic = programmatic !== undefined && programmatic.mode === continuation.nativeProgrammatic.mode && canReplayContinuation(continuation, config)
        if (replayingProgrammatic) {
          if (continuation.prefixFingerprint !== fingerprintPrefix(request.systemPrompt, wireTools, wireMessages)) nativeReplayFailure()
          replayOpaque = continuation.nativeItems
          replayCallers = new Map(continuation.programCallers.map((entry) => [entry.call_id, entry.caller as AnthropicWireCaller]))
          latestContainerId = continuation.nativeContainer?.id ?? latestContainerId
        }
      } else if (declaredNative) {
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
          replayOpaque = continuation.nativeItems
        }
      }
      const replayingNative = replayOpaque !== undefined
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
      const toolBlocks = calls.map((c) => {
        const caller = replayCallers?.get(c.id)
        return { type: "tool_use", id: c.id, name: c.name, input: c.args, ...(caller ? { caller } : {}) }
      })
      const order = continuation && sourceMatches ? continuation.contentOrder?.filter((entry) => replayingNative || entry.kind !== "native") : undefined
      let orderedContent = replayBlockOrder<unknown>(invalidThinkingChain ? order?.filter((entry) => entry.kind !== "reasoning") : order, m.content, replayThinking, toolBlocks, (text) => ({ type: "text", text }), calls, replayOpaque)
      if (order && orderedContent === undefined && replayThinking.length) {
        invalidThinkingChain = true
        replayThinking = []
        orderedContent = replayBlockOrder<unknown>(order.filter((entry) => entry.kind !== "reasoning"), m.content, [], toolBlocks, (text) => ({ type: "text", text }), calls, replayOpaque)
      }
      if (replayingNative && orderedContent === undefined) nativeReplayFailure()
      const portable = !orderedContent && !sourceMatches ? replayVisibleToolOrder<unknown>(m, toolBlocks, text => ({ type: "text", text })) : undefined
      const content: unknown[] = orderedContent ?? portable ?? [...replayThinking, ...(m.content.trim() !== "" ? [{ type: "text", text: m.content }] : []), ...toolBlocks]
      wireMessages.push({ role: "assistant", content })
      if (replayCallers) replayProgrammatic = { callers: replayCallers }
      if (replayOpaque) {
        for (const item of replayOpaque) {
          const entry = item as Record<string, unknown>
          if (entry.type === "server_tool_use") replayOpenRuns.set(entry.id as string, replayCallers !== undefined ? continuation?.nativeContainer?.id : undefined)
          else replayOpenRuns.delete(entry.tool_use_id as string)
        }
        // A programmatic pause is resumed only while its code run is open.
        if (replayCallers && [...replayCallers.values()].some((caller) => caller.type === "code_execution_20260120")) {
          const open = [...replayOpenRuns.values()]
          if (!open.length || open.some((id) => typeof id !== "string" || id.length === 0)) nativeReplayFailure()
        }
      }
      continue
    }
    wireMessages.push({ role: m.role, content: toAnthropicContent(m.content) })
  }
  if (replayOpenRuns.size > 1) nativeReplayFailure()
  let containerId: string | undefined = latestContainerId
  for (const value of replayOpenRuns.values()) {
    if (typeof value !== "string" || value.length === 0) nativeReplayFailure()
    containerId = value
  }
  return { messages: wireMessages, ...(containerId !== undefined ? { containerId } : {}) }
}
