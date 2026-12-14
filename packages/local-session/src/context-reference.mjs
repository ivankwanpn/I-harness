import { protocolAdapters } from './runtime-modules.mjs'

/** Construct a second, local-only encoder with no profile configuration or credentials. */
export function contextReference(load, protocol, model, outputCap, cacheMode) {
  const route =
    protocol === 'anthropic-messages'
      ? protocolAdapters.messages
      : protocol === 'gemini'
        ? protocolAdapters.gemini
        : null
  if (!route) return
  let factoryClient
  return async ({ systemPrompt, messages, tools, signal }) => {
    signal.throwIfAborted()
    if (!factoryClient) {
      const { [route.factory]: factory } = await load(route.entry)
      factoryClient = factory({
        model,
        baseUrl:
          protocol === 'gemini'
            ? 'https://generativelanguage.googleapis.com/v1beta'
            : 'https://api.anthropic.com/v1',
        apiKey: '',
        ...(cacheMode === 'off' && { promptCache: { mode: 'off' } }),
      })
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
