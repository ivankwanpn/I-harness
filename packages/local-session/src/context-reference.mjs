import { systemFetch } from '@ih-neo/http-transport'
import { createAnthropicClient } from '@ih-neo/model-anthropic'
import { createGeminiClient } from '@ih-neo/model-gemini'

/** Construct a second, local-only encoder with no profile configuration or credentials. */
export function contextReference(load, protocol, model, outputCap, cacheMode, reasoningEffort) {
  if (protocol !== 'anthropic-messages' && protocol !== 'gemini') return
  let factoryClient
  return async ({ systemPrompt, messages, tools, signal }) => {
    signal.throwIfAborted()
    if (!factoryClient) {
      if (protocol === 'anthropic-messages') {
        factoryClient = createAnthropicClient({
          model,
          baseUrl: 'https://api.anthropic.com',
          apiKey: '',
          fetch: systemFetch,
          ...(cacheMode !== undefined && { promptCache: { mode: cacheMode } }),
        })
      } else {
        factoryClient = createGeminiClient({
          model,
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: '',
          fetch: systemFetch,
          ...(cacheMode !== undefined && { promptCache: { mode: cacheMode } }),
        })
      }
    }
    signal.throwIfAborted()
    // Selecting fields here excludes callbacks, settings extensions, native continuations and remote cache handles.
    const { measurement, validation } = await factoryClient.prepare({
      systemPrompt,
      messages,
      tools,
      signal,
      ...(outputCap !== undefined && { maxOutputTokens: outputCap }),
      ...(cacheMode === 'off' && { promptCache: { mode: 'off' } }),
      ...(reasoningEffort !== undefined && { reasoningEffort }),
    })
    signal.throwIfAborted()
    return { measurement, validation }
  }
}
