import { protocolAdapters } from './runtime-modules.mjs'
import { systemFetch } from '@ih-neo/http-transport'
import { createAnthropicClient } from '@ih-neo/model-anthropic'

/** Construct a second, local-only encoder with no profile configuration or credentials. */
export function contextReference(load, protocol, model, outputCap, cacheMode) {
  const route = protocol === 'gemini' ? protocolAdapters.gemini : null
  if (protocol !== 'anthropic-messages' && !route) return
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
          ...(cacheMode === 'off' && { promptCache: { mode: 'off' } }),
        })
      } else {
        const { [route.factory]: factory } = await load(route.entry)
        factoryClient = factory({
          model,
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: '',
          ...(cacheMode === 'off' && { promptCache: { mode: 'off' } }),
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
    })
    signal.throwIfAborted()
    return { measurement, validation }
  }
}
