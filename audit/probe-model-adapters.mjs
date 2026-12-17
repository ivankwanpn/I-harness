import assert from 'node:assert/strict'
import { startLocalModels } from './local-model-server.mjs'
import { createOpenAICompatibleClient } from '@ih-neo/model-openai-compatible'
import { createAnthropicClient } from '@ih-neo/model-anthropic'
import { createGeminiClient } from '@ih-neo/model-gemini'
import { closeSystemFetch, systemFetch } from '@ih-neo/http-transport'

const peer = await startLocalModels()

// Both adapters receive the same public request. Only the local host selects an implementation.
async function consume(model) {
  let text = '', ends = 0
  const request = { systemPrompt: '', tools: [], messages: [{ role: 'user', content: 'local adapter contract' }] }
  for await (const event of model.stream(request)) {
    if (event.type === 'error') throw event.error
    if (event.type === 'text/chunk') text += event.text
    if (event.type === 'end') ends++
  }
  return { text, ends }
}

try {
  const config = { apiKey: 'local-fixture', model: 'local', baseUrl: peer.baseUrl, fetch: systemFetch }
  const chat = createOpenAICompatibleClient(config), messages = createAnthropicClient(config), gemini = createGeminiClient(config)
  const ok = { text: 'adapter-ok', ends: 1 }
  assert.deepEqual(await consume(chat), ok)
  assert.deepEqual(await consume(messages), ok)
  assert.deepEqual(await consume(gemini), ok)
  peer.settings.truncateMessages = true
  await assert.rejects(() => consume(messages), /message_stop/)
  assert.deepEqual(await consume(chat), ok)
  assert.deepEqual(peer.calls, ['chat', 'messages', 'gemini', 'messages', 'chat'])
  console.log(JSON.stringify({ calls: peer.calls, sameConsumer: true, missingTerminalRejected: true, otherAdapterRecovered: true }))
} finally {
  await closeSystemFetch()
  await peer.close()
}
