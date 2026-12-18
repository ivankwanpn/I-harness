import {
  bindVisibleToolIds,
  hasReorderedTools,
  canonicalJsonFingerprint,
  streamEndedBeforeTerminal,
  stringifyJsonData,
  validateAnthropicCodeExecutionItem,
  validateAnthropicCodeExecutionItems,
  validateAnthropicContainer,
  validateAnthropicToolSearchItems,
  validateAnthropicToolUseCaller,
  type AnthropicNativeContainer,
  type AnthropicProgramCallerRecord,
  type AnthropicToolUseCaller,
  type LLMStreamEvent,
  type ProviderBlockOrderEntry,
  type ProviderContinuation,
  type ProviderThinkingBlock,
} from "@ih-neo/model-wire"
import type { AnthropicConfig } from "../types.ts"
import { mapUsage } from "./usage.ts"
import type { ResolvedAnthropicToolSearch } from "../request/native-search.ts"
import type { ResolvedAnthropicProgrammatic } from "../request/native-programmatic.ts"

/** One response owns all pending blocks, tool bindings, block order and terminal flags. */
export function createAnthropicFold(
  config: Pick<AnthropicConfig, "model" | "providerId">,
  prefixFingerprint: () => string,
  onToolArguments: () => void,
  producerWitness?: Extract<ProviderContinuation, { kind: 'anthropic' }>['producerWitness'],
  nativeToolSearch?: ResolvedAnthropicToolSearch,
  nativeProgrammatic?: ResolvedAnthropicProgrammatic,
  priorCodeRuns?: ReadonlySet<string>,
) {
  let truncated = false
  let refused = false
  let toolError: string | undefined
  const thinkingBlocks: ProviderThinkingBlock[] = []
  const blockOrder = new Map<number, ProviderBlockOrderEntry>()
  let startedTools = 0
  const toolBindings: { id?: string; name: string; inputJson: string }[] = []
  const pendingThinking = new Map<number, { thinking: string; signature: string }>()
  const pendingToolUses = new Map<number, { id?: string; name: string; argsBuffer: string; caller?: AnthropicToolUseCaller }>()
  const pendingServerUses = new Map<number, { id: string; name: string; argsBuffer: string }>()
  const nativeItems: Record<string, unknown>[] = []
  const programCallers: AnthropicProgramCallerRecord[] = []
  const knownCodeRuns = new Set<string>(priorCodeRuns ?? [])
  let capturedContainer: AnthropicNativeContainer | undefined
  let awaitingSearchResult: string | undefined
  // A-01: the Messages wire terminates with message_stop. Its absence means the
  // connection dropped mid-turn; previously EOF was reported as a clean end.
  let receivedStop = false
  const captureContainer = (raw: unknown): void => {
    if (raw === undefined || raw === null || !nativeProgrammatic || toolError) return
    const parsed = validateAnthropicContainer(raw)
    if (!parsed.ok) {
      toolError = "Anthropic malformed programmatic container"
      return
    }
    if (capturedContainer !== undefined && canonicalJsonFingerprint(capturedContainer) !== canonicalJsonFingerprint(parsed.container)) {
      toolError = "Anthropic programmatic container changed within one response"
      return
    }
    capturedContainer = parsed.container
  }
  const handleEvent = (event: Record<string, unknown>): LLMStreamEvent[] => {
    const t = event.type as string
    if (t === "message_stop") { receivedStop = true; return [] }
    const index = event.index as number
    // M5 T2: the two events that carry usage, until now falling through to
    // `return []` with their numbers unread. They arrive on DIFFERENT ends
    // of the same round-trip — message_start holds the input side (including
    // both cache counts), message_delta the final output count — so the
    // consumer merges them rather than this adapter buffering.
    if (t === "message_start") {
      const message = event.message as { usage?: unknown; container?: unknown } | undefined
      captureContainer(message?.container)
      const usage = mapUsage(message?.usage)
      return usage ? [{ type: "usage", usage }] : []
    }
    if (t === "message_delta") {
      const delta = event.delta as { stop_reason?: string; container?: unknown } | undefined
      captureContainer(delta?.container)
      const stop = delta?.stop_reason
      if (stop === "max_tokens" || stop === "model_context_window_exceeded") truncated = true
      if (stop === "refusal") refused = true
      const usage = mapUsage(event.usage)
      return usage ? [{ type: "usage", usage }] : []
    }
    // A cut-off argument can precede the provider's stop reason and final
    // usage. Consume those terminal facts without emitting more content.
    if (toolError && t !== "error") return []
    if (t === "content_block_start") {
      if (pendingToolUses.has(index) || index !== undefined && blockOrder.get(index)?.kind === "tool") {
        toolError = "Anthropic response reused a tool block index"
        return []
      }
      const block = event.content_block as { type: string; id?: string; name?: string; input?: unknown; text?: string; thinking?: string; signature?: string; data?: string; tool_use_id?: string; content?: unknown; caller?: unknown }
      if (block?.type === "server_tool_use") {
        if (nativeProgrammatic) {
          if (pendingServerUses.has(index) || blockOrder.has(index) || awaitingSearchResult !== undefined ||
            nativeToolSearch !== undefined ||
            typeof block.id !== "string" || !block.id.length || block.name !== "code_execution" ||
            !block.input || typeof block.input !== "object" || Array.isArray(block.input) ||
            nativeProgrammatic.serverTool.name !== block.name ||
            knownCodeRuns.has(block.id) ||
            Object.keys(block).some(key => !["type", "id", "name", "input"].includes(key))) {
            toolError = "Anthropic malformed or unrequested code execution server_tool_use block"
            return []
          }
          const inline = block.input as Record<string, unknown>
          if (Object.keys(inline).length && (Object.keys(inline).some(key => key !== "code") || typeof inline.code !== "string")) {
            toolError = "Anthropic malformed code execution server_tool_use input"
            return []
          }
          pendingServerUses.set(index, {
            id: block.id,
            name: block.name,
            argsBuffer: Object.keys(inline).length ? stringifyJsonData(inline)! : "",
          })
          return []
        }
        if (!nativeToolSearch || pendingServerUses.has(index) || blockOrder.has(index) || awaitingSearchResult !== undefined ||
          typeof block.id !== "string" || !block.id.length || block.name !== nativeToolSearch.serverTool.name ||
          !block.input || typeof block.input !== "object" || Array.isArray(block.input) ||
          Object.keys(block).some(key => !["type", "id", "name", "input"].includes(key))) {
          toolError = "Anthropic malformed or unrequested server_tool_use block"
          return []
        }
        const inline = block.input as Record<string, unknown>
        pendingServerUses.set(index, {
          id: block.id,
          name: block.name,
          argsBuffer: Object.keys(inline).length ? stringifyJsonData(inline)! : "",
        })
        return []
      }
      if (block?.type === "code_execution_tool_result") {
        if (!nativeProgrammatic || blockOrder.has(index) || pendingServerUses.has(index) ||
          validateAnthropicCodeExecutionItem(block) !== undefined ||
          typeof block.tool_use_id !== "string" || !knownCodeRuns.has(block.tool_use_id)) {
          toolError = "Anthropic malformed or unpaired code_execution_tool_result block"
          return []
        }
        knownCodeRuns.delete(block.tool_use_id)
        nativeItems.push(structuredClone(block as unknown as Record<string, unknown>))
        blockOrder.set(index, { kind: "native", index: nativeItems.length - 1 })
        return []
      }
      if (block?.type === "tool_search_tool_result") {
        if (!nativeToolSearch || awaitingSearchResult === undefined || !nativeItems.length || blockOrder.has(index) ||
          Object.keys(block).some(key => !["type", "tool_use_id", "content"].includes(key))) {
          toolError = "Anthropic malformed or unpaired tool_search_tool_result block"
          return []
        }
        const lastUse = nativeItems[nativeItems.length - 1]!
        if (block.tool_use_id !== awaitingSearchResult ||
          validateAnthropicToolSearchItems([lastUse, block as unknown as Record<string, unknown>], {
            mode: nativeToolSearch.mode,
            authorized: nativeToolSearch.authorized,
          })) {
          toolError = "Anthropic malformed or unauthorized tool_search_tool_result block"
          return []
        }
        nativeItems.push(structuredClone(block as unknown as Record<string, unknown>))
        blockOrder.set(index, { kind: "native", index: nativeItems.length - 1 })
        awaitingSearchResult = undefined
        return []
      }
      if (block?.type === "tool_reference") {
        toolError = "Anthropic misplaced tool_reference block"
        return []
      }
      if (block?.type === "tool_use") {
        let caller: AnthropicToolUseCaller | undefined
        if (nativeProgrammatic && (typeof block.name !== "string" || !nativeProgrammatic.tools.some(tool => tool.name === block.name))) {
          toolError = "Anthropic programmatic tool_use references a tool outside the host-owned definitions"
          return []
        }
        if (nativeProgrammatic && Object.keys(block).some(key => !["type", "id", "name", "input", "caller"].includes(key))) {
          toolError = "Anthropic tool_use block has an unsupported field"
          return []
        }
        if (nativeProgrammatic && !Object.hasOwn(block, "caller")) {
          toolError = "Anthropic programmatic tool_use block is missing its caller"
          return []
        }
        if (Object.hasOwn(block, "caller")) {
          if (!nativeProgrammatic) {
            toolError = "Anthropic tool_use caller requires hosted programmatic mode"
            return []
          }
          const parsed = validateAnthropicToolUseCaller(block.caller)
          if (!parsed.ok) {
            toolError = "Anthropic malformed tool_use caller"
            return []
          }
          if (parsed.caller.type === "code_execution_20260120" && !knownCodeRuns.has(parsed.caller.tool_id)) {
            toolError = "Anthropic tool_use caller does not reference an active code execution run"
            return []
          }
          caller = parsed.caller
        }
        startedTools++
        const input = block.input as Record<string, unknown> | undefined
        // Some streams send the full input inline on the start event; if
        // present (and non-empty) seed the args buffer with it.
        const hasInlineInput = !!input && Object.keys(input).length > 0
        pendingToolUses.set(index, {
          ...(block.id ? { id: block.id } : {}),
          name: block.name ?? "",
          argsBuffer: hasInlineInput ? stringifyJsonData(input)! : "",
          ...(caller ? { caller } : {}),
        })
      } else if (block?.type === "thinking") {
        pendingThinking.set(index, { thinking: block.thinking ?? "", signature: block.signature ?? "" })
        return [{ type: "reasoning", blockId: String(index), text: block.thinking ?? "" }]
      } else if (block?.type === "redacted_thinking" && typeof block.data === "string") {
        thinkingBlocks.push({ type: "redacted_thinking", data: block.data })
        blockOrder.set(index, { kind: "reasoning", index: thinkingBlocks.length - 1 })
      } else if (block?.type === "text") {
        blockOrder.set(index, { kind: "text", text: block.text ?? "" })
        return block.text ? [{ type: "text/chunk", text: block.text }] : []
      }
      return []
    }
    if (t === "content_block_delta") {
      const delta = event.delta as { type: string; text?: string; partial_json?: string; thinking?: string; signature?: string }
      if (delta?.type === "text_delta") {
        const block = blockOrder.get(index)
        if (block?.kind === "text") block.text += delta.text ?? ""
        return [{ type: "text/chunk", text: delta.text ?? "" }]
      }
      if (delta?.type === "input_json_delta") {
        const pending = pendingToolUses.get(index)
        if (pending) { pending.argsBuffer += delta.partial_json ?? ""; if (delta.partial_json) onToolArguments() }
        else {
          const server = pendingServerUses.get(index)
          if (server) {
            server.argsBuffer += delta.partial_json ?? ""
            if (delta.partial_json) onToolArguments()
          } else if (nativeProgrammatic && blockOrder.get(index)?.kind === "native") {
            toolError = "Anthropic unexpected input delta on a provider code execution block"
          }
        }
        return []
      }
      if (delta?.type === "thinking_delta") {
        const pending = pendingThinking.get(index)
        if (pending) pending.thinking += delta.thinking ?? ""
        return [{ type: "reasoning", blockId: String(index), text: delta.thinking ?? "" }]
      }
      if (delta?.type === "signature_delta") {
        const pending = pendingThinking.get(index)
        if (pending) pending.signature += delta.signature ?? ""
      }
      return []
    }
    if (t === "content_block_stop") {
      const thinking = pendingThinking.get(index)
      if (thinking) {
        pendingThinking.delete(index)
        if (thinking.signature) {
          thinkingBlocks.push({ type: "thinking", thinking: thinking.thinking, signature: thinking.signature })
          blockOrder.set(index, { kind: "reasoning", index: thinkingBlocks.length - 1 })
        }
      }
      const pending = pendingToolUses.get(index)
      if (pending) {
        pendingToolUses.delete(index)
        try {
          const args = JSON.parse(pending.argsBuffer.trim() === "" ? "{}" : pending.argsBuffer) as unknown
          if (nativeProgrammatic && (!args || typeof args !== "object" || Array.isArray(args))) throw new Error("not an object")
          blockOrder.set(index, { kind: "tool", index: toolBindings.length })
          toolBindings.push({ ...(pending.id ? { id: pending.id } : {}), name: pending.name, inputJson: stringifyJsonData(args)! })
          if (pending.caller && pending.id) programCallers.push({ call_id: pending.id, caller: pending.caller })
          const caller = pending.caller?.type === "code_execution_20260120"
            ? { type: "program" as const, caller_id: pending.caller.tool_id }
            : undefined
          return [{ type: "tool_call", call: { ...(pending.id ? { id: pending.id } : {}), name: pending.name, args, ...(caller ? { caller } : {}) } }]
        } catch {
          toolError = "anthropic malformed tool_use input"
          return []
        }
      }
      const server = pendingServerUses.get(index)
      if (server) {
        pendingServerUses.delete(index)
        try {
          const input = JSON.parse(server.argsBuffer.trim() === "" ? "{}" : server.argsBuffer) as unknown
          if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("not an object")
          if (nativeProgrammatic) {
            const codeInput = input as Record<string, unknown>
            if (Object.keys(codeInput).some(key => key !== "code") || typeof codeInput.code !== "string") throw new Error("invalid code input")
            if (nativeItems.some(item => item.type === "server_tool_use" && item.id === server.id) || knownCodeRuns.has(server.id))
              throw new Error("duplicate code execution id")
            const use = { type: "server_tool_use", id: server.id, name: server.name, input: codeInput }
            nativeItems.push(use)
            blockOrder.set(index, { kind: "native", index: nativeItems.length - 1 })
            knownCodeRuns.add(server.id)
            return []
          }
          if (!nativeToolSearch) throw new Error("search was not requested")
          const use = { type: "server_tool_use", id: server.id, name: server.name, input }
          if (nativeItems.some(item => item.type === "server_tool_use" && item.id === server.id))
            throw new Error("duplicate server tool id")
          nativeItems.push(use)
          blockOrder.set(index, { kind: "native", index: nativeItems.length - 1 })
          awaitingSearchResult = server.id
        } catch {
          toolError = "Anthropic malformed server_tool_use input"
        }
        return []
      }
      return []
    }
    // M72 Ⅰ: Anthropic reports mid-stream failures as an SSE `error` event on
    // an HTTP 200 stream. Without this arm the event fell into `return []`,
    // the loop finished, and the caller got a clean `end` for a failed
    // round-trip — the seam's own words: a failure must not read as success.
    if (t === "error") {
      const err = event.error as { type?: string; message?: string } | undefined
      return [{ type: "error", error: Object.assign(new Error(`${err?.type ?? "error"}: ${err?.message ?? "provider reported an error"}`), typeof err?.type === "string" ? { code: err.type } : {}) }]
    }
    return []
  }
  const finish = (): LLMStreamEvent => {
    if (!receivedStop) return streamEndedBeforeTerminal("Anthropic stream ended without message_stop")
    const hasProgrammatic = nativeProgrammatic !== undefined && (nativeItems.length > 0 || programCallers.length > 0 || capturedContainer !== undefined)
    const needsContainer = nativeProgrammatic !== undefined && (nativeItems.length > 0 || programCallers.some(entry => entry.caller.type === "code_execution_20260120"))
    if (!truncated && !refused) {
      if (toolError) return { type: "error", error: new Error(toolError) }
      if (pendingToolUses.size) return { type: "error", error: new Error("Anthropic response closed with an unfinished tool_use block") }
      if (pendingServerUses.size || awaitingSearchResult !== undefined ||
        (nativeItems.length && (!nativeToolSearch && !nativeProgrammatic ||
          (nativeToolSearch && validateAnthropicToolSearchItems(nativeItems, { mode: nativeToolSearch.mode, authorized: nativeToolSearch.authorized })) ||
          (nativeProgrammatic && validateAnthropicCodeExecutionItems(nativeItems)))))
        return { type: "error", error: new Error("Anthropic response closed with an invalid native tool history") }
      if (nativeProgrammatic && needsContainer && capturedContainer === undefined)
        return { type: "error", error: new Error("Anthropic programmatic response closed without a code execution container") }
    }
    // M77: each bit is written on its own (a response can be both), and both
    // absent ⇒ the byte-exact `{ type: "end" }` every clean ending returned.
    const contentOrder = bindVisibleToolIds([...blockOrder.entries()].sort(([left], [right]) => left - right).map(([, entry]) => entry), toolBindings)
    const rank = { reasoning: 0, native: 0, text: 1, tool: 2 } as const
    let previousRank = -1
    const interleaved = contentOrder.some((entry) => {
      const current = rank[entry.kind]
      const outOfOrder = current < previousRank
      previousRank = Math.max(previousRank, current)
      return outOfOrder
    }) || hasReorderedTools(contentOrder)
    const ids = new Set<string>()
    const bindingsComplete = toolBindings.length === startedTools && toolBindings.every(binding => {
      if (!binding || !binding.id || ids.has(binding.id) || !/^[a-zA-Z0-9_-]{1,64}$/.test(binding.name)) return false
      ids.add(binding.id)
      const input: unknown = JSON.parse(binding.inputJson)
      return input !== null && typeof input === 'object' && !Array.isArray(input)
    })
    const hasNative = nativeItems.length > 0 && nativeToolSearch !== undefined
    const hasOpaque = hasNative || hasProgrammatic
    const capturedWitness = producerWitness && !truncated && !refused && !pendingThinking.size && !pendingToolUses.size && !pendingServerUses.size && awaitingSearchResult === undefined && bindingsComplete ? producerWitness : undefined
    const programmaticFingerprint = hasProgrammatic
      ? canonicalJsonFingerprint({ nativeItems, programCallers, container: capturedContainer ?? null, contentOrder })
      : undefined
    return { type: "end", ...(truncated ? { truncated: true } : {}), ...(refused ? { refused: true } : {}), ...(thinkingBlocks.length ? { thinkingBlocks } : {}), ...(thinkingBlocks.length || interleaved || hasOpaque ? { providerContinuation: { kind: "anthropic", model: config.model, ...(config.providerId ? { providerId: config.providerId } : {}), ...(interleaved || hasOpaque ? { contentOrder: [...contentOrder] } : {}), ...(thinkingBlocks.length || hasOpaque ? { prefixFingerprint: prefixFingerprint(), ...(capturedWitness ? { producerWitness: capturedWitness } : {}) } : {}), ...(hasNative ? { nativeItems, nativeToolSearch: { mode: nativeToolSearch.mode }, nativeSearchFingerprint: canonicalJsonFingerprint(nativeItems) } : {}), ...(hasProgrammatic ? { nativeItems, nativeProgrammatic: { mode: nativeProgrammatic.mode }, programCallers, ...(capturedContainer !== undefined ? { nativeContainer: capturedContainer } : {}), nativeProgrammaticFingerprint: programmaticFingerprint } : {}), ...(toolBindings.length ? { toolBindings } : {}) } as const } : {}) }
  }
  return { handleEvent, finish, get terminal() { return receivedStop } }
}
