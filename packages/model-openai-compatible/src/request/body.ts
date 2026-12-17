import {
  resolvePromptCacheMode,
  resolveXaiEffort,
  type LLMRequest,
} from "@ih-neo/model-wire"
import type { OpenAICompatibleConfig } from "../types.ts"
import { toWireMessages } from "./messages.ts"
import { translateReasoning } from "./reasoning.ts"

/** Assemble only wire fields after the client has projected images. */
export function createRequestBody(
  config: OpenAICompatibleConfig,
  request: LLMRequest,
  messages: LLMRequest["messages"],
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: config.model,
    messages: [
      ...(request.systemPrompt.trim() !== ""
        ? [{ role: "system", content: request.systemPrompt }]
        : []),
      ...toWireMessages(messages, config),
    ],
    tools: request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    })),
    stream: true,
    // Usage must be ASKED for on this wire. Default ON; `usageInStream: false`
    // sends nothing (not include_usage: false). Written BEFORE raw options so
    // a more specific options key can still win.
    ...((config.usageInStream ?? true) ? { stream_options: { include_usage: true } } : {}),
    ...(config.options ?? {}),
    // Request-level effort wins over config.options (explicit per-request intent).
    ...(translateReasoning(
      config.model,
      resolveXaiEffort(
        config.baseUrl,
        config.model,
        request.reasoningEffort,
        config.options?.reasoning_effort,
      ),
    ) ?? {}),
    // The field NAME is a per-route choice.
    ...(request.maxOutputTokens !== undefined
      ? { [config.maxTokensField ?? "max_tokens"]: request.maxOutputTokens }
      : {}),
  }
  if (resolvePromptCacheMode(config.promptCache, request.promptCache) === "off") {
    delete body.prompt_cache_key
    delete body.prompt_cache_retention
    delete body.prompt_cache_options
  }
  return body
}
