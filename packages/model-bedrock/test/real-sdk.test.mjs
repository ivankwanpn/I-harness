import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { crc32 } from "node:zlib"
import { describe, expect, it, vi } from "vitest"
import * as api from "@ih-neo/model-bedrock"
import {
  createGenerationControl,
  createRetryingClient,
  createWaitingGuard,
  resolveRetryPolicy,
} from "@ih-neo/model-wire"
import {
  assertNoSecret,
  baseConfig,
  baseRequest,
  makePngBase64,
  readTool,
} from "./support.mjs"

function eventFrame(type, payload) {
  const fields = Object.entries({
    ":message-type": "event",
    ":event-type": type,
    ":content-type": "application/json",
  }).map(([name, value]) => {
    const key = Buffer.from(name)
    const data = Buffer.from(value)
    const length = Buffer.alloc(2)
    length.writeUInt16BE(data.length)
    return Buffer.concat([Buffer.from([key.length]), key, Buffer.from([7]), length, data])
  })
  const headers = Buffer.concat(fields)
  const body = Buffer.from(JSON.stringify(payload))
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(16 + headers.length + body.length)
  prelude.writeUInt32BE(headers.length, 4)
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8)
  const frame = Buffer.concat([prelude, headers, body])
  const end = Buffer.alloc(4)
  end.writeUInt32BE(crc32(frame))
  return Buffer.concat([frame, end])
}

function eventStreamFrames(text = "real-sdk-ok") {
  return [
    eventFrame("messageStart", { role: "assistant" }),
    eventFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { text } }),
    eventFrame("contentBlockStop", { contentBlockIndex: 0 }),
    eventFrame("messageStop", { stopReason: "end_turn" }),
    eventFrame("metadata", {
      usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
    }),
  ]
}

const streamHeaders = {
  "content-type": "application/vnd.amazon.eventstream",
  "x-amzn-requestid": "aws-test-request",
}

const fakeCredentials = {
  accessKeyId: "test-access-key",
  secretAccessKey: "test-secret-key",
}

function fakeRequestHandler(options = {}) {
  const requests = []
  const handler = {
    async handle(request, handlerOptions = {}) {
      const chunks = []
      for await (const chunk of request.body ?? []) {
        chunks.push(typeof chunk === "number" ? Buffer.from([chunk]) : Buffer.from(chunk))
      }
      const entry = {
        method: request.method,
        hostname: request.hostname,
        path: request.path,
        query: request.query,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        abortSignal: handlerOptions.abortSignal,
        hasAbortSignal: handlerOptions.abortSignal instanceof AbortSignal,
        requestTimeout: handlerOptions.requestTimeout,
        isEventStream: handlerOptions.isEventStream,
      }
      requests.push(entry)
      if (options.onRequest) await options.onRequest(request, handlerOptions, entry)
      if (options.respond) return options.respond(request, handlerOptions, entry)
      return {
        response: {
          statusCode: 200,
          headers: streamHeaders,
          body: Readable.from(options.frames ?? eventStreamFrames()),
        },
      }
    },
    destroy() {
      requests.push({ destroyed: true })
    },
  }
  return { handler, requests }
}

const originalEnv = {
  AWS_REGION: process.env.AWS_REGION,
  AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION,
  AWS_CONFIG_FILE: process.env.AWS_CONFIG_FILE,
  AWS_SHARED_CREDENTIALS_FILE: process.env.AWS_SHARED_CREDENTIALS_FILE,
  AWS_PROFILE: process.env.AWS_PROFILE,
}

function restoreEnv() {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

describe("real AWS SDK client creation and request lifecycle", () => {
  it("creates BedrockRuntimeClient, signs a real ConverseStream command, disables SDK retries and decodes EventStream", async () => {
    const { handler, requests } = fakeRequestHandler()
    const controller = new AbortController()
    const client = api.createBedrockClient(
      {
        ...baseConfig({ region: "us-east-1" }),
        runtimeOptions: { credentials: fakeCredentials, requestHandler: handler },
      },
    )
    const prepared = await client.prepare(
      baseRequest({
        messages: [{ role: "user", content: "hello real sdk" }],
        systemPrompt: "System.",
        maxOutputTokens: 128,
        signal: controller.signal,
      }),
    )
    expect(requests).toHaveLength(0)
    expect(prepared.validation.status).toBe("partial")
    expect(prepared.measurement.packet.sizeKind).toBe("sdk-command-estimate")
    const events = await Array.fromAsync(prepared.stream())
    expect(events.map((event) => event.type)).toEqual(["text/chunk", "usage", "end"])
    expect(events[0].text).toBe("real-sdk-ok")
    expect(requests).toHaveLength(1)
    const sent = requests[0]
    expect(sent.method).toBe("POST")
    expect(sent.hostname).toBe("bedrock-runtime.us-east-1.amazonaws.com")
    expect(sent.path).toBe("/model/anthropic.claude-sonnet-4-6/converse-stream")
    expect(sent.headers["content-type"]).toBe("application/json")
    expect(sent.headers["amz-sdk-request"]).toBe("attempt=1; max=1")
    expect(sent.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=test-access-key\/\d{8}\/us-east-1\/bedrock\/aws4_request/,
    )
    expect(sent.hasAbortSignal).toBe(true)
    expect(sent.abortSignal.aborted).toBe(false)
    const body = JSON.parse(sent.body)
    expect(body.modelId).toBeUndefined()
    expect(body.system).toEqual([{ text: "System." }])
    expect(body.messages).toEqual([
      { role: "user", content: [{ text: "hello real sdk" }] },
    ])
    expect(body.inferenceConfig).toEqual({ maxTokens: 128 })
  })

  it("resolves region from environment and credentials from the selected AWS profile without real network", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "neo-bedrock-profile-"))
    try {
      const configFile = path.join(dir, "config")
      const credentialsFile = path.join(dir, "credentials")
      await fs.writeFile(
        configFile,
        "[profile neo-bedrock-test]\nregion = eu-central-1\n",
      )
      await fs.writeFile(
        credentialsFile,
        "[neo-bedrock-test]\naws_access_key_id = profile-access-key\naws_secret_access_key = profile-secret-key\n",
      )
      process.env.AWS_REGION = "eu-west-1"
      delete process.env.AWS_DEFAULT_REGION
      process.env.AWS_CONFIG_FILE = configFile
      process.env.AWS_SHARED_CREDENTIALS_FILE = credentialsFile
      delete process.env.AWS_PROFILE
      const { handler, requests } = fakeRequestHandler()
      const client = api.createBedrockClient({
        model: "anthropic.claude-sonnet-4-6",
        profile: "neo-bedrock-test",
        runtimeOptions: { requestHandler: handler },
      })
      const events = await Array.fromAsync(
        client.stream(baseRequest({ messages: [{ role: "user", content: "profile" }] })),
      )
      expect(events.at(-1)).toEqual({ type: "end" })
      expect(requests).toHaveLength(1)
      expect(requests[0].hostname).toBe("bedrock-runtime.eu-west-1.amazonaws.com")
      expect(requests[0].headers.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=profile-access-key\/\d{8}\/eu-west-1\/bedrock\/aws4_request/,
      )
    } finally {
      restoreEnv()
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it("destroys only the adapter-owned real SDK client once on idempotent dispose and propagates through wrappers", async () => {
    const { handler, requests } = fakeRequestHandler()
    const client = api.createBedrockClient({
      ...baseConfig({ region: "us-east-1" }),
      runtimeOptions: { credentials: fakeCredentials, requestHandler: handler },
    })
    const descriptor = Object.getOwnPropertyDescriptor(client, "dispose")
    expect(descriptor).toMatchObject({
      enumerable: false,
      configurable: false,
      writable: false,
    })
    expect(() => {
      client.dispose = () => {}
    }).toThrow(TypeError)
    const guarded = createWaitingGuard(client, { firstResponseMs: 1000, progressMs: 1000 })
    const retrying = createRetryingClient(
      guarded,
      resolveRetryPolicy({ mode: "normal", maxRetries: 1 }),
    )
    for (const wrapper of [guarded, retrying]) {
      expect(Object.getOwnPropertyDescriptor(wrapper, "dispose")).toMatchObject({
        enumerable: false,
        configurable: false,
        writable: false,
      })
    }
    const detached = retrying.dispose
    await Promise.all([detached(), detached(), client.dispose(), guarded.dispose()])
    expect(requests.filter((entry) => entry.destroyed)).toHaveLength(1)
    await retrying.dispose()
    await client.dispose()
    expect(requests.filter((entry) => entry.destroyed)).toHaveLength(1)
  })

  it("honors runtimeOptions endpoint and detects custom versus native endpoints for capabilities", async () => {
    const { handler, requests } = fakeRequestHandler({ frames: eventStreamFrames("custom-endpoint-ok") })
    const image = makePngBase64(40, 120, 220)
    const request = baseRequest({
      systemPrompt: "",
      tools: [readTool],
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_read", name: "read", args: { path: "a" } }],
        },
        {
          role: "tool",
          toolCallId: "call_read",
          content: [
            { type: "text", text: "file" },
            { type: "image", image: { mediaType: "image/png", dataBase64: image } },
          ],
          isError: true,
        },
      ],
    })
    const custom = api.createBedrockClient(
      {
        model: "anthropic.claude-sonnet-4-6",
        inputModalities: ["text", "image"],
        runtimeOptions: {
          credentials: fakeCredentials,
          endpoint: "https://bedrock.custom.example.test",
          requestHandler: handler,
        },
      },
    )
    const customPrepared = await custom.prepare(request)
    expect(customPrepared.validation.status).toBe("partial")
    const customEvents = await Array.fromAsync(customPrepared.stream())
    expect(customEvents.at(-1)).toEqual({ type: "end" })
    expect(requests).toHaveLength(1)
    expect(requests[0].hostname).toBe("bedrock.custom.example.test")
    expect(requests[0].path).toBe("/model/anthropic.claude-sonnet-4-6/converse-stream")
    const customBody = JSON.parse(requests[0].body)
    const customToolMessage = customBody.messages[2]
    expect(customToolMessage.role).toBe("user")
    expect(customToolMessage.content[0].toolResult.status).toBeUndefined()
    expect(customToolMessage.content[0].toolResult.content).toEqual([
      { json: { isError: true } },
      { text: "file" },
    ])
    expect(customBody.messages[3]).toEqual({
      role: "user",
      content: [
        { text: 'Images from tool call "call_read":' },
        { image: { format: "png", source: { bytes: image } } },
      ],
    })

    const { handler: nativeHandler, requests: nativeRequests } = fakeRequestHandler()
    const native = api.createBedrockClient({
      model: "anthropic.claude-sonnet-4-6",
      inputModalities: ["text", "image"],
      region: "us-east-1",
      runtimeOptions: { credentials: fakeCredentials, requestHandler: nativeHandler },
    })
    const nativePrepared = await native.prepare(request)
    expect(nativePrepared.validation.status).toBe("partial")
    const nativeEvents = await Array.fromAsync(nativePrepared.stream())
    expect(nativeEvents.at(-1)).toEqual({ type: "end" })
    expect(nativeRequests).toHaveLength(1)
    const nativeBody = JSON.parse(nativeRequests[0].body)
    expect(nativeBody.messages[2]).toEqual({
      role: "user",
      content: [
        {
          toolResult: {
            toolUseId: "call_read",
            content: [
              { text: "file" },
              { image: { format: "png", source: { bytes: image } } },
            ],
            status: "error",
          },
        },
      ],
    })
    expect(nativeBody.messages).toHaveLength(3)
  })

  it("applies official native-endpoint thinking budget minimum validation", async () => {
    const { handler } = fakeRequestHandler()
    const base = {
      model: "anthropic.claude-sonnet-4-5-20250929-v1:0",
      options: { thinking: { type: "enabled", budget_tokens: 2000 } },
      runtimeOptions: { credentials: fakeCredentials, requestHandler: handler },
    }
    const native = api.createBedrockClient({ ...base, region: "us-east-1" })
    const nativeFailure = await native
      .prepare(baseRequest({ maxOutputTokens: 1500 }))
      .then(
        () => undefined,
        (error) => error,
      )
    expect(nativeFailure).toMatchObject({
      code: "INVALID_ARGUMENT",
      modelFailure: {
        reason: "output-limit",
        validation: {
          issues: expect.arrayContaining([{ rule: "output-range", site: "generation" }]),
        },
      },
    })
    const nativePrepared = await native.prepare(baseRequest({ maxOutputTokens: 3000 }))
    expect(nativePrepared.measurement.output.minimumCap).toBe(2001)
    expect(nativePrepared.measurement.output.reasoningBudget).toBe(2000)
    expect(() => nativePrepared.withOutputCap(2000)).toThrow(
      "Model request rejected locally: output-limit",
    )
    const custom = api.createBedrockClient({
      ...base,
      runtimeOptions: {
        ...base.runtimeOptions,
        endpoint: "https://bedrock.custom.example.test",
      },
    })
    const customPrepared = await custom.prepare(baseRequest({ maxOutputTokens: 1500 }))
    expect(customPrepared.measurement.output.minimumCap).toBe(1)
    expect(customPrepared.measurement.output.effectiveCap).toBe(1500)
  })
})

describe("real SDK generation admission and abort/error boundaries", () => {
  it("reserves generation and confirms identity immediately before the physical HTTP issue", async () => {
    const order = []
    const { handler, requests } = fakeRequestHandler({
      frames: eventStreamFrames("generated-ok"),
      onRequest() {
        order.push("handle")
      },
    })
    const identity = {
      version: 1,
      runtimeId: "runtime-real",
      bindingLifetimeId: "binding-real",
      authEpoch: "epoch-real",
      scope: "binding-credential",
      coldCompatible: false,
    }
    const client = api.createBedrockClient({
      model: "anthropic.claude-sonnet-4-6",
      providerId: "route",
      region: "us-east-1",
      executionIdentity: identity,
      runtimeOptions: { credentials: fakeCredentials, requestHandler: handler },
    })
    const prepared = await client.prepare(baseRequest())
    const controller = new AbortController()
    let candidate
    const generation = createGenerationControl({
      signal: controller.signal,
      async reserve(value) {
        candidate = value
        order.push("reserve")
        return {
          issue(confirmation) {
            order.push(`reservation-issue:${confirmation.payloadKind}`)
          },
          async settle(disposition) {
            order.push(`settle:${disposition}`)
          },
        }
      },
    })
    const confirmation = []
    const events = await Array.fromAsync(
      prepared.stream({
        generation,
        confirmExecution(value) {
          order.push("confirm")
          confirmation.push(value)
        },
        validateBeforeTransport() {
          order.push("validate")
        },
        onTransportIssue() {
          order.push("transport-issue")
        },
      }),
    )
    expect(events.at(-1)).toEqual({ type: "end" })
    expect(candidate).toEqual({
      semanticId: prepared.measurement.input.semanticIdentity.semanticId,
      payloadId: prepared.measurement.payloadIdentity.id,
      payloadKind: "sdk-command-estimate",
    })
    expect(confirmation[0]).toMatchObject({
      payloadKind: "sdk-command-estimate",
      identity,
    })
    expect(order).toEqual([
      "reserve",
      "confirm",
      "validate",
      "reservation-issue:sdk-command-estimate",
      "transport-issue",
      "handle",
      "settle:completed",
    ])
    expect(requests).toHaveLength(1)
    expect(requests[0].abortSignal).toBeInstanceOf(AbortSignal)
  })

  it("does not reach the physical handler when generation confirmation or execution-time validation fails", async () => {
    const { handler, requests } = fakeRequestHandler()
    const client = api.createBedrockClient({
      model: "anthropic.claude-sonnet-4-6",
      region: "us-east-1",
      runtimeOptions: { credentials: fakeCredentials, requestHandler: handler },
    })
    const prepared = await client.prepare(baseRequest())
    const stale = Object.assign(new Error("stale authority"), { code: "STALE" })
    const settled = []
    const generation = createGenerationControl({
      signal: new AbortController().signal,
      async reserve() {
        return {
          issue() {},
          async settle(disposition) {
            settled.push(disposition)
          },
        }
      },
    })
    const failure = await Array.fromAsync(
      prepared.stream({
        generation,
        validateBeforeTransport() {
          throw stale
        },
      }),
    ).then(
      () => undefined,
      (error) => error,
    )
    expect(failure).toBe(stale)
    expect(requests).toHaveLength(0)
    expect(settled).toEqual(["unsent"])
  })

  it("normalizes real SDK abort rejections with a fixed safe error and no caller reason", async () => {
    const canary = "sk-bedrock-canary-real-abort-59c1"
    const controller = new AbortController()
    let started
    const startedPromise = new Promise((resolve) => {
      started = resolve
    })
    const { handler, requests } = fakeRequestHandler({
      async onRequest(_request, options) {
        started()
        await new Promise((_resolve, reject) => {
          const abort = () =>
            reject(
              Object.assign(new Error(`real sdk abort ${canary}`), {
                name: "AbortError",
                code: "ABORTED",
                cause: new Error(`raw cause ${canary}`),
              }),
            )
          if (options.abortSignal?.aborted) abort()
          else options.abortSignal?.addEventListener("abort", abort, { once: true })
        })
      },
    })
    const client = api.createBedrockClient({
      model: "anthropic.claude-sonnet-4-6",
      region: "us-east-1",
      runtimeOptions: { credentials: fakeCredentials, requestHandler: handler },
    })
    const pending = Array.fromAsync(
      client.stream(baseRequest({ signal: controller.signal })),
    )
    await startedPromise
    controller.abort(new Error(`caller reason ${canary}`))
    const failure = await pending.then(
      () => undefined,
      (error) => error,
    )
    expect(failure).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "bedrock request aborted by the caller",
    })
    expect(failure.cause).toBeUndefined()
    assertNoSecret(failure, canary)
    expect(requests).toHaveLength(1)
    expect(requests[0].abortSignal.aborted).toBe(true)
  })

  it("normalizes real SDK modeled HTTP errors without leaking provider body or credentials", async () => {
    const canary = "sk-bedrock-canary-real-http-8ad2"
    const { handler } = fakeRequestHandler({
      respond() {
        return {
          response: {
            statusCode: 403,
            headers: {
              "content-type": "application/json",
              "x-amzn-requestid": "aws-real-error-request",
            },
            body: Readable.from([
              Buffer.from(
                JSON.stringify({
                  message: `real sdk denied ${canary}`,
                  __type: "UnrecognizedClientException",
                }),
              ),
            ]),
          },
        }
      },
    })
    const client = api.createBedrockClient({
      model: "anthropic.claude-sonnet-4-6",
      region: "us-east-1",
      runtimeOptions: { credentials: fakeCredentials, requestHandler: handler },
    })
    const out = await Array.fromAsync(client.stream(baseRequest()))
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      type: "error",
      error: {
        code: "AUTH",
        message: "bedrock request failed (AUTH)",
      },
    })
    expect(out[0].error.cause).toBeUndefined()
    expect(out[0].error.httpStatus).toBe(403)
    assertNoSecret(out[0], canary)
    assertNoSecret(out[0].error, canary)
    assertNoSecret(out[0], "test-secret-key")
  })
})
