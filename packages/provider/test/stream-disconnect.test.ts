import { once } from "node:events"
import { createServer } from "node:http"
import { createAnthropicClient } from "@i-harness/llm-anthropic"
import { createGeminiClient } from "@i-harness/llm-gemini"
import { createOpenAIClient } from "@i-harness/llm-openai"
import { createOpenAICompatibleClient } from "@i-harness/llm-openai-compatible"
import { createRetryingClient, resolveRetryPolicy, type LLMStreamEvent } from "@i-harness/llm-seam"
import { describe, expect, it, vi } from "vitest"

const protocols = [
  { name: "Responses", create: createOpenAIClient,
    delta: { type: "response.output_text.delta", delta: "partial" },
    completion: { type: "response.completed", response: { status: "completed" } },
    failure: { type: "response.failed", response: { error: { code: "server_error", message: "fixture" } } } },
  { name: "Chat", create: createOpenAICompatibleClient,
    delta: { choices: [{ delta: { content: "partial" } }] },
    completion: { choices: [{ index: 0, finish_reason: "stop", delta: {} }] },
    failure: { error: { code: "server_error", message: "fixture" } } },
  { name: "Messages", create: createAnthropicClient,
    delta: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
    completion: { type: "message_stop" },
    failure: { type: "error", error: { type: "overloaded_error", message: "fixture" } } },
  { name: "Gemini", create: createGeminiClient,
    delta: { candidates: [{ content: { role: "model", parts: [{ text: "partial" }] } }] },
    completion: { candidates: [{ index: 0, finishReason: "STOP" }] },
    failure: { candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }] } },
]

describe.each(protocols)("$name SSE response lifetime", ({ create, delta, failure, completion }) => {
  it.each(["consumer return", "terminal error"])("closes the transport on %s", async mode => {
    let disconnected = false
    const server = createServer((_request, response) => {
      response.once("close", () => { disconnected = true })
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.write("data: " + JSON.stringify(mode === "consumer return" ? delta : failure) + "\n\n")
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("No loopback port")
    const client = create({ apiKey: "fixture", model: "fixture", baseUrl: `http://127.0.0.1:${address.port}` })
    const iterator = client.stream({
      systemPrompt: "", tools: [], messages: [{ role: "user", content: "fixture" }],
      signal: AbortSignal.timeout(5_000),
    })[Symbol.asyncIterator]()
    try {
      const first = await iterator.next()
      expect(first.value).toMatchObject(mode === "consumer return" ? { type: "text/chunk", text: "partial" } : { type: "error" })
      if (mode === "consumer return") await iterator.return?.()
      // A consumer handling a terminal failure may never request another event.
      await vi.waitFor(() => expect(disconnected).toBe(true), { timeout: 1500 })
    } finally {
      server.closeAllConnections()
      await iterator.return?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.each(["no output", "keep partial", "discard partial"] as const)("classifies a clean premature EOF with %s", async mode => {
    let requests = 0
    const server = createServer((_request, response) => {
      const first = ++requests === 1
      response.writeHead(200, { "content-type": "text/event-stream" })
      if (first && mode === "no output") response.end(": keep-alive\n\n")
      else response.end("data: " + JSON.stringify(first ? delta : completion) + "\n\n")
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("No loopback port")
    const route = create({ apiKey: "fixture", model: "fixture", baseUrl: `http://127.0.0.1:${address.port}` })
    const client = createRetryingClient(route, resolveRetryPolicy({ mode: "normal", maxRetries: 1, backoff: { initialDelayMs: 1, maxDelayMs: 1 } }))
    try {
      const events: LLMStreamEvent[] = []
      for await (const event of client.stream({
        systemPrompt: "", tools: [], messages: [{ role: "user", content: "fixture" }],
        signal: AbortSignal.timeout(5_000),
        ...(mode === "discard partial" ? { retryOutput: "discard" as const } : {}),
      })) events.push(event)
      if (mode === "keep partial") {
        expect(requests).toBe(1)
        expect(events).toEqual([
          { type: "text/chunk", text: "partial" },
          { type: "error", error: expect.objectContaining({ code: "TRANSPORT" }) },
        ])
      } else {
        expect(requests).toBe(2)
        expect(events.filter(event => event.type === "retry").map(({ retry }) => [retry.phase, retry.code]))
          .toEqual([["waiting", "TRANSPORT"], ["attempting", "TRANSPORT"], ["recovered", "TRANSPORT"]])
        expect(events.at(-1)).toEqual({ type: "end" })
      }
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

it.each([
  { name: "Responses success", create: createOpenAIClient, text: true, frame: { type: "response.completed",
    response: { status: "completed", usage: { output_tokens: 7 }, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] }] } } },
  { name: "Responses error", create: createOpenAIClient, text: false, frame: { type: "response.failed",
    response: { status: "failed", usage: { output_tokens: 7 }, error: { code: "server_error", message: "fixture" } } } },
  { name: "Chat error", create: createOpenAICompatibleClient, text: false,
    frame: { error: { code: "server_error", message: "fixture" }, usage: { completion_tokens: 7 } } },
  { name: "Gemini error", create: createGeminiClient, text: false,
    frame: { error: { code: 503, status: "UNAVAILABLE" }, usageMetadata: { candidatesTokenCount: 7 } } },
])("closes the $name exchange before delivering its final usage", async ({ create, text, frame }) => {
  let disconnected = false
  const server = createServer((_request, response) => {
    response.once("close", () => { disconnected = true })
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write("data: " + JSON.stringify(frame) + "\n\n")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No loopback port")
  const client = create({ apiKey: "fixture", model: "fixture", baseUrl: `http://127.0.0.1:${address.port}` })
  const it = client.stream({ systemPrompt: "", tools: [], messages: [], signal: AbortSignal.timeout(5_000) })[Symbol.asyncIterator]()
  try {
    expect((await it.next()).value).toMatchObject({ type: "usage", usage: { outputTokens: 7 } })
    await vi.waitFor(() => expect(disconnected).toBe(true), { timeout: 1500 })
    if (text) expect((await it.next()).value).toEqual({ type: "text/chunk", text: "answer" })
    expect((await it.next()).value.type).toBe(text ? "end" : "error")
  } finally {
    server.closeAllConnections()
    await it.return?.()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
