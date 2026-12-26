import {
  describeChatStreamError,
  markSafeModelError,
  reportStreamActivity,
  streamEndedBeforeTerminal,
  type LLMRequest,
  type LLMStreamEvent,
} from "@ih-neo/model-wire"
import type { OpenAICompatibleConfig } from "../types.ts"
import { mapUsage } from "./usage.ts"

/** One response owns its tools, reasoning and terminal flags. */
export function createChatFold(
  config: Pick<OpenAICompatibleConfig, "model" | "providerId">,
  request: LLMRequest,
) {
  let truncated = false
  let primaryFinish: string | undefined
  let refused = false
  let emittedText = false
  let reasoningContent = ""
  // tool call accumulation: index -> { id, name, argsBuffer }
  const pendingToolCalls = new Map<number, { id: string; name: string; argsBuffer: string }>()
  let invalidToolFields = false

  // ONE frame handler for both the read loop and the residual flush.
  const handleFrame = (event: Record<string, unknown>): LLMStreamEvent[] => {
    const events: LLMStreamEvent[] = []
    const usage = mapUsage((event as { usage?: unknown }).usage)
    // Null is the optional no-error value. Every other explicit carrier must
    // fail, even when its diagnostic is malformed or unknown. Usage is a
    // billing observation; never process choices from an error-bearing frame.
    if (Object.hasOwn(event, "error") && event.error !== null) {
      if (usage !== undefined) events.push({ type: "usage", usage })
      events.push({ type: "error", error: describeChatStreamError(event.error) })
      return events
    }
    const choices =
      (
        event as {
          choices?: {
            index?: number
            finish_reason?: string
            delta?: Record<string, unknown>
          }[]
        }
      ).choices ?? []
    // IH owns one assistant reply. Streaming gateways may send alternative
    // candidates out of order, or send only a secondary candidate in a frame.
    const choice =
      choices.find((value) => value.index === 0) ??
      (choices[0]?.index == null ? choices[0] : undefined)
    if (choice) {
      const delta = choice.delta ?? {}
      const finishReason = choice.finish_reason
      const alreadyFinished = primaryFinish !== undefined
      if (finishReason) {
        if (alreadyFinished && finishReason !== primaryFinish) invalidToolFields = true
        primaryFinish = finishReason
      }
      if (finishReason === "insufficient_system_resource") {
        if (usage !== undefined) events.push({ type: "usage", usage })
        events.push({
          type: "error",
          error: markSafeModelError(
            Object.assign(
              new Error("Provider stopped generation due to insufficient resources"),
              { code: finishReason },
            ),
          ),
        })
        return events
      }
      if (finishReason === "length") truncated = true
      if (finishReason === "content_filter") refused = true
      // DeepSeek-family gateways stream reasoning text on delta.reasoning_content.
      // Push before this frame's content: a model that thinks and answers does
      // so in that order.
      const reasoningText = (delta as { reasoning_content?: unknown }).reasoning_content
      if (typeof reasoningText === "string" && reasoningText.length > 0) {
        reasoningContent += reasoningText
        events.push({ type: "reasoning", text: reasoningText })
      }
      if (typeof delta.content === "string" && delta.content.length > 0) {
        emittedText = true
        events.push({ type: "text/chunk", text: delta.content })
      }
      // The second refusal carrier: a string delta.refusal, even without a
      // content_filter finish reason. The refusal's text is not promoted into
      // assistant text; `refusal: null` writes nothing.
      const refusalText = (delta as { refusal?: unknown }).refusal
      if (typeof refusalText === "string") refused = true
      const toolCalls = delta.tool_calls
      if (toolCalls != null && !Array.isArray(toolCalls)) invalidToolFields = true
      if (Array.isArray(toolCalls)) {
        for (const tc of toolCalls) {
          if (
            alreadyFinished ||
            !tc ||
            typeof tc !== "object" ||
            (tc.type != null && tc.type !== "function")
          ) {
            invalidToolFields = true
            continue
          }
          const idx = tc.index ?? 0
          const pending = pendingToolCalls.get(idx) ?? { id: "", name: "", argsBuffer: "" }
          const name = tc.function?.name
          const args = tc.function?.arguments
          if (
            !Number.isSafeInteger(idx) ||
            idx < 0 ||
            conflictsWith(pending.id, tc.id) ||
            conflictsWith(pending.name, name) ||
            (args != null && typeof args !== "string")
          ) {
            invalidToolFields = true
            continue
          }
          pendingToolCalls.set(idx, pending)
          if (tc.id) pending.id = tc.id
          if (name) pending.name = name
          if (args) {
            pending.argsBuffer += args
            reportStreamActivity(request, "tool-arguments")
          }
        }
      }
    }
    // A trailing usage-only chunk (`choices: []`) is the documented carrier of
    // usage on this wire; handle it in the single frame handler both the read
    // loop and the residual flush share.
    if (usage !== undefined) events.push({ type: "usage", usage })
    return events
  }

  const finish = (receivedDone: boolean): LLMStreamEvent[] => {
    if (!receivedDone && !primaryFinish)
      return [streamEndedBeforeTerminal("Chat stream closed before a finish reason or [DONE]")]
    const end: LLMStreamEvent = {
      type: "end",
      ...(truncated ? { truncated: true } : {}),
      ...(refused ? { refused: true } : {}),
      ...(reasoningContent
        ? {
            providerContinuation: {
              kind: "openai-compatible",
              model: config.model,
              ...(config.providerId ? { providerId: config.providerId } : {}),
              reasoningContent,
            } as const,
          }
        : {}),
    }
    if (truncated || refused) return [end]

    // Validate the entire batch before publishing any executable call. A
    // prefix can be valid JSON and still be extended or rejected by the peer.
    const malformed = (message: string): LLMStreamEvent[] => [
      {
        type: "error",
        error: markSafeModelError(
          Object.assign(new Error(message), { code: "MALFORMED_RESPONSE" }),
        ),
      },
    ]
    if (
      pendingToolCalls.size &&
      primaryFinish &&
      primaryFinish !== "tool_calls" &&
      primaryFinish !== "stop"
    )
      return malformed("openai-compatible unrecognized tool completion")
    if (invalidToolFields || (primaryFinish === "tool_calls" && !pendingToolCalls.size))
      return malformed("openai-compatible malformed tool call")
    // A role or usage frame can precede an otherwise empty stop or [DONE].
    // Keep retry ownership with the caller and never replay emitted output.
    if (
      !emittedText &&
      !reasoningContent &&
      !pendingToolCalls.size &&
      (primaryFinish === undefined || primaryFinish === "stop")
    )
      return [{
        type: "error",
        error: markSafeModelError(
          Object.assign(new Error("Model response is empty."), { code: "EMPTY_RESPONSE" }),
        ),
      }]
    const events: LLMStreamEvent[] = []
    const ids = new Set<string>()
    for (const [, pending] of [...pendingToolCalls].sort(([left], [right]) => left - right)) {
      if (
        !pending.name.trim() ||
        (pending.id && (!pending.id.trim() || ids.has(pending.id)))
      )
        return malformed("openai-compatible malformed tool identity")
      if (pending.id) ids.add(pending.id)
      try {
        const args = JSON.parse(pending.argsBuffer) as unknown
        events.push({
          type: "tool_call",
          call: {
            ...(pending.id ? { id: pending.id } : {}),
            name: pending.name,
            args,
          },
        })
      } catch {
        return malformed("openai-compatible malformed tool args")
      }
    }
    events.push(end)
    return events
  }

  return { handleFrame, finish }
}

// Many gateways send the name and ID only in the first delta, then send
// empty or null placeholders. A different nonempty identity is ambiguous.
function conflictsWith(current: string, value: unknown): boolean {
  if (value == null || value === "") return false
  return typeof value !== "string" || (current !== "" && value !== current)
}
