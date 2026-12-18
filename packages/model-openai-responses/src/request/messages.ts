import { textProtocolToolResult, canReplayContinuation, canonicalJsonFingerprint, finalValidationError, isOfficialDeepSeekApi, officialXaiRoute, replayBlockOrder, replayVisibleToolOrder, responsesEndpoint, responsesEndpointFingerprint, validateClientToolSearchSequence, validateHostedToolSearchSequence, validateProgramCallers, validateProgramSequence, validationCollector, type LLMContentPart, type LLMRequest, type NativeToolSearchDefinition, type NativeToolSearchMode, type ProgramCaller, type ProviderContinuation } from "@ih-neo/model-wire"
import type { OpenAIConfig } from "../types.ts"

function nativeReplayFailure(): never {
  const check = validationCollector("openai-responses")
  check.issue("native-replay", "native", "native-replay")
  check.native("incompatible")
  const rejected = check.finish()
  if (rejected.kind === "rejected") throw finalValidationError(rejected.reason, rejected.report)
  throw new Error("Unable to reject incompatible native continuation")
}

function toInputContent(content: string | LLMContentPart[]): unknown {
  if (typeof content === "string") return content
  return content.map((part) =>
    part.type === "text"
      ? { type: "input_text", text: part.text }
      : { type: "input_image", image_url: `data:${part.image.mediaType};base64,${part.image.dataBase64}` },
  )
}

/** Remove explicit cache metadata only from documented content-block sites;
 * opaque tool arguments, tool text and native reasoning remain intact. */
export function withoutCacheBreakpoints(input: unknown): unknown {
  if (!Array.isArray(input)) return input
  const cleanBlocks = (blocks: unknown[]): unknown[] => blocks.map((block) => {
    if (typeof block !== "object" || block === null || Array.isArray(block)) return block
    const part = block as Record<string, unknown>
    if (part.type !== "input_text" && part.type !== "input_image" && part.type !== "input_file") return block
    const clean = { ...part }
    delete clean.prompt_cache_breakpoint
    return clean
  })
  return input.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return item
    const record = item as Record<string, unknown>
    if (record.type === "function_call_output" && Array.isArray(record.output)) return { ...record, output: cleanBlocks(record.output) }
    if (Array.isArray(record.content) && (record.type === "message" || typeof record.role === "string")) return { ...record, content: cleanBlocks(record.content) }
    return item
  })
}

/** Map projected history, preserving native continuation ordering and tool images. */
type MapNative = { readonly mode: NativeToolSearchMode; readonly candidates: ReadonlySet<string>; readonly definitions?: readonly NativeToolSearchDefinition[] }
  | { readonly mode: "openai-hosted"; readonly candidates: ReadonlySet<string>; readonly definitions?: readonly NativeToolSearchDefinition[] }
export function mapMessages(messages: LLMRequest["messages"], config: Pick<OpenAIConfig, "model" | "providerId" | "baseUrl">, codexSubscription: boolean, reasoningOwner?: (ordinal: number) => void, native?: MapNative): unknown[] {
  const deepSeek = !codexSubscription && isOfficialDeepSeekApi(config.baseUrl)
  let assistantOrdinal = -1
  const recordReasoning = (items: Record<string, unknown>[]) => {
    if (reasoningOwner) for (const item of items) if (item.type === "reasoning") reasoningOwner(assistantOrdinal)
  }
  let targetFingerprint: string | null | undefined
  const matchesEndpoint = (source: string | null) => {
    if (source === null) return false
    if (targetFingerprint === undefined) targetFingerprint = responsesEndpointFingerprint(responsesEndpoint(config.baseUrl, codexSubscription), codexSubscription)
    return source === targetFingerprint
  }
  let activeCallers: ReadonlyMap<string, ProgramCaller> | undefined
  return messages
    .map((m) => {
      if (m.role === "user") return { role: "user", content: toInputContent(m.content) }
      if (m.role === "tool") {
        const content = textProtocolToolResult(m)
        // Responses scopes ordered text and image parts to the original
        // call_id. Keep the existing string encoding for text-only results.
        const output = Array.isArray(content) && content.every(part => part.type === "text")
          ? content.map(part => part.text).join("") : toInputContent(content)
        const caller = activeCallers?.get(m.toolCallId)
        return { type: "function_call_output", call_id: m.toolCallId, output, ...(caller ? { caller } : {}) }
      }
      // assistant
      assistantOrdinal++
      const previous = m.providerContinuation as ProviderContinuation | undefined
      const responses = previous?.kind === "openai-responses" ? previous : undefined
      const declaredNative = responses !== undefined && (
        responses.nativeToolSearch !== undefined ||
        responses.nativeProgrammatic !== undefined ||
        responses.nativeItems !== undefined ||
        responses.programCallers !== undefined ||
        responses.outputOrder?.some((entry) => entry.kind === "native") === true
      )
      let continuation = !declaredNative && responses && canReplayContinuation(responses, config)
        && (responses.replayEndpointFingerprint === undefined || responses.providerId === config.providerId && responses.model === config.model && matchesEndpoint(responses.replayEndpointFingerprint))
        && (responses.deepSeekReplayFingerprint === undefined || deepSeek)
        && (responses.origin === undefined || responses.origin === officialXaiRoute(config.baseUrl)?.origin) ? responses : undefined
      let nativeItems: Record<string, unknown>[] | undefined
      let programmaticCallers: ReadonlyMap<string, ProgramCaller> | undefined
      activeCallers = undefined
      let portableOrder = declaredNative && native === undefined ? responses?.outputOrder?.filter((entry) => entry.kind === "text" || entry.kind === "tool") : undefined
      if (declaredNative && native !== undefined) {
        // Exact same route/model/provider/native capability/endpoint is required
        // for opaque hosted history. Missing or altered items fail closed.
        const programmatic = responses?.nativeProgrammatic !== undefined
        if (
          !responses ||
          responses.model !== config.model ||
          responses.providerId !== config.providerId ||
          responses.origin !== undefined ||
          responses.deepSeekReplayFingerprint !== undefined ||
          (programmatic
            ? native.mode !== "openai-hosted" || responses.nativeProgrammatic?.mode !== "openai-hosted" || responses.nativeToolSearch !== undefined
            : responses.nativeToolSearch?.mode !== native.mode || responses.nativeProgrammatic !== undefined) ||
          responses.replayEndpointFingerprint === undefined ||
          responses.replayEndpointFingerprint === null ||
          !matchesEndpoint(responses.replayEndpointFingerprint) ||
          !Array.isArray(responses.nativeItems) ||
          responses.nativeItems.length === 0 ||
          !Array.isArray(responses.outputOrder) ||
          responses.outputOrder.filter((entry) => entry.kind === "native").length !== responses.nativeItems.length ||
          responses.outputOrder.filter((entry) => entry.kind === "native").some((entry, ordinal) => entry.kind === "native" && entry.index !== ordinal)
        )
          nativeReplayFailure()
        let error: string | undefined
        if (programmatic) {
          const callers = responses.programCallers
          error = validateProgramSequence(responses.nativeItems!) ??
            (callers === undefined || !Array.isArray(callers) ? "program caller records are missing" : validateProgramCallers(callers, responses.nativeItems!)) ??
            (responses.nativeProgrammaticFingerprint === canonicalJsonFingerprint({ nativeItems: responses.nativeItems, programCallers: callers })
              ? undefined : "native programmatic replay fingerprint does not match")
          if (!error) {
            const map = new Map<string, ProgramCaller>()
            for (const entry of callers ?? []) map.set(entry.call_id, { type: "program", caller_id: entry.caller.caller_id })
            programmaticCallers = map
          }
        } else {
          error = native.mode === "client"
            ? validateClientToolSearchSequence(responses.nativeItems, { authorized: native.candidates, definitions: native.definitions })
            : validateHostedToolSearchSequence(responses.nativeItems, { authorized: native.candidates })
        }
        if (error) nativeReplayFailure()
        nativeItems = responses.nativeItems
        continuation = responses
      } else if (declaredNative) {
        // Cross-route or non-native target: only portable ordinary calls/text
        // replay. Opaque hosted items are never carried to another offering.
        continuation = undefined
      }
      // DeepSeek's two APIs use different envelopes for the same provider text.
      // Require explicit matching provenance before translating an older round.
      const chatReasoning = deepSeek && config.providerId === "deepseek" && previous?.kind === "openai-compatible" && previous.providerId === config.providerId && previous.model === config.model
        ? previous.reasoningContent : undefined
      const originalReasoningItems = continuation?.reasoningItems ?? (chatReasoning ? [{ type: "reasoning", content: [{ type: "reasoning_text", text: chatReasoning }] }] : [])
      activeCallers = programmaticCallers
      const calls = m.toolCalls?.map((c) => {
        const caller = programmaticCallers?.get(c.id)
        return {
          type: "function_call",
          call_id: c.id,
          name: c.name,
          ...(codexSubscription ? { namespace: "ih" } : {}),
          arguments: JSON.stringify(c.args),
          ...(caller ? { caller } : {}),
        }
      }) ?? []
      const ordered = replayBlockOrder<unknown>(nativeItems ? continuation?.outputOrder : continuation?.outputOrder ?? portableOrder, m.content, originalReasoningItems, calls,
        (content, phase) => ({ role: "assistant", content, ...(phase !== undefined ? { phase } : {}) }), m.toolCalls, nativeItems)
      if (declaredNative && native !== undefined && ordered === undefined) nativeReplayFailure()
      if (ordered !== undefined) {
        if (originalReasoningItems.length) recordReasoning(originalReasoningItems)
        return ordered
      }
      if (!continuation && !originalReasoningItems.length) {
        const visible = replayVisibleToolOrder<unknown>(m, calls, text => ({ role: "assistant", content: text }))
        if (visible) return visible
      }
      // An order envelope that no longer matches the neutral message is
      // stale. Its native reasoning belongs to that old assistant text.
      // Old logs without an order envelope keep their historical replay.
      const reasoningItems = continuation?.outputOrder ? [] : originalReasoningItems
      if (reasoningItems.length) recordReasoning(reasoningItems)
      if (m.toolCalls && m.toolCalls.length > 0) {
        // M51/B2: a folded step message carries the step's text AND its
        // tool calls — emit the assistant text item before the
        // function_call items (dropping it lost the narration).
        return [...reasoningItems, ...(m.content.trim() !== "" ? [{ role: "assistant", content: m.content }] : []), ...calls]
      }
      return reasoningItems.length ? [...reasoningItems, { role: "assistant", content: m.content }] : { role: "assistant", content: m.content }
    })
    .flat()
}
