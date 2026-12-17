import { describe, expect, it, vi } from "vitest"
import * as api from "@ih-neo/model-openai-responses"
import {
  createRetryingClient,
  createWaitingGuard,
  encodedProjectionDigest,
  resolveRetryPolicy,
} from "@ih-neo/model-wire"
import {
  assertNoSecret,
  baseConfig,
  baseRequest,
  jsonSnapshot,
  loadAffinityVectors,
  makeClient,
  pngBase64,
  readTool,
  recordingFetch,
  sse,
  streamClient,
  textFrames,
  writeTool,
} from "./support.mjs"

const subscriptionAuth = async () => ({
  accessToken: "codex-access-synthetic",
  accountId: "account-123",
  authEpoch: "epoch-1",
})

const identity = (authEpoch = "epoch-base") => ({
  version: 1,
  runtimeId: "runtime-a",
  bindingLifetimeId: "binding-a",
  authEpoch,
  scope: "managed-subscription",
  coldCompatible: false,
})

const subscriptionConfig = (overrides = {}) => ({
  ...baseConfig(),
  apiKey: "",
  codexSubscription: true,
  resolveCodexAuth: subscriptionAuth,
  model: "gpt-5.1-codex",
  providerId: "codex-sub",
  ...overrides,
})

async function consume(iterable) {
  const events = []
  try {
    for await (const event of iterable) events.push(event)
    return { events }
  } catch (error) {
    return { events, error }
  }
}

async function waitFor(predicate) {
  for (let index = 0; index < 200; index++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error("condition was not reached")
}

const tinyFrames = (text) => [
  { type: "response.output_text.delta", item_id: "msg_aff", output_index: 0, content_index: 0, delta: text },
  { type: "response.output_text.done", item_id: "msg_aff", output_index: 0, content_index: 0, text },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { id: "msg_aff", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] },
  },
  { type: "response.completed", response: { status: "completed", usage: { input_tokens: 7, output_tokens: 2 } } },
]

describe("transport injection and prepared execution", () => {
  it("fails closed without injected fetch and never calls process-global fetch", async () => {
    const originalFetch = globalThis.fetch
    const globalSpy = vi.fn(() => {
      throw new Error("process-global fetch must not be reached")
    })
    globalThis.fetch = globalSpy
    try {
      expect(() => api.createOpenAIClient({ apiKey: "k", model: "m" })).toThrow(TypeError)
      expect(() => api.createOpenAIClient({ apiKey: "k", model: "m", fetch: undefined })).toThrow(
        /injected fetch/,
      )
      expect(() => api.createOpenAIClient({ apiKey: "k", model: "m", fetch: null })).toThrow(TypeError)
      expect(() => api.createOpenAIClient({ apiKey: "k", model: "m", fetch: "fetch" })).toThrow(
        TypeError,
      )
      let argumentCount
      let seenInit
      const injected = vi.fn(async function (...args) {
        argumentCount = args.length
        seenInit = args[1]
        return new Response(sse(textFrames("injected-ok")), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })
      })
      const client = api.createOpenAIClient({
        apiKey: "sk-responses-synthetic-injected",
        model: "gpt-5.2",
        fetch: injected,
      })
      const events = await streamClient(client, baseRequest())
      expect(injected).toHaveBeenCalledTimes(1)
      expect(argumentCount).toBe(2)
      expect(globalSpy).not.toHaveBeenCalled()
      expect(seenInit.headers).toEqual({
        Authorization: "Bearer sk-responses-synthetic-injected",
        "Content-Type": "application/json",
      })
      expect(seenInit.validateBeforeTransport).toBeUndefined()
      expect(seenInit.confirmExecution).toBeUndefined()
      expect(seenInit.onTransportIssue).toBeUndefined()
      expect(events.at(-1)).toEqual({ type: "end" })
      expect(events.filter((event) => event.type === "text/chunk").map((event) => event.text).join("")).toBe(
        "injected-ok",
      )
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it("snapshots request and configuration before prepare and never observes caller mutation", async () => {
    const calls = []
    const fetch = recordingFetch(textFrames("snapshot-ok"), calls)
    const config = baseConfig({
      options: { temperature: 0.25, max_output_tokens: 77 },
      headers: { "x-extra": "initial" },
      fetch,
    })
    const client = api.createOpenAIClient(config)
    const messages = [{ role: "user", content: "original" }]
    const request = baseRequest({ messages, maxOutputTokens: 120 })
    const prepared = await client.prepare(request)
    expect(calls).toHaveLength(0)
    config.headers["x-extra"] = "mutated"
    config.options.temperature = 9
    config.options.max_output_tokens = 999
    messages[0].content = "mutated"
    request.maxOutputTokens = 888
    request.systemPrompt = "mutated system"
    const events = await Array.fromAsync(prepared.stream())
    expect(events.at(-1)).toEqual({ type: "end" })
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toMatchObject({
      model: "gpt-5.2",
      instructions: "You are concise.",
      input: [{ role: "user", content: "original" }],
      temperature: 0.25,
      max_output_tokens: 120,
    })
    expect(calls[0].headers["x-extra"]).toBe("initial")
    expect(prepared.measurement.packet.bodyBytes).toBe(Buffer.byteLength(calls[0].serialized))
    expect(prepared.measurement.payloadIdentity).toEqual({
      version: 2,
      kind: "http-json-body",
      id: encodedProjectionDigest("http-json-body", calls[0].serialized),
    })
  })

  it("orders execution callbacks, validates before transport and confirms the execution identity", async () => {
    const order = []
    const confirmations = []
    const calls = []
    const fetch = async (url, init) => {
      order.push("fetch")
      calls.push({ url, init })
      return new Response(sse(textFrames("ordered")), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    }
    const client = api.createOpenAIClient(
      baseConfig({ fetch, executionIdentity: identity("epoch-api-key") }),
    )
    expect(Object.getOwnPropertyDescriptor(client, "executionIdentity")).toMatchObject({
      value: identity("epoch-api-key"),
      enumerable: true,
      configurable: false,
      writable: false,
    })
    expect(Object.getOwnPropertyDescriptor(client, "validateBeforeSnapshot")).toMatchObject({
      enumerable: false,
      configurable: false,
      writable: false,
    })
    expect(typeof client.validateBeforeSnapshot).toBe("function")
    const request = baseRequest({
      confirmExecution(confirmation) {
        order.push("confirm")
        confirmations.push(confirmation)
      },
      validateBeforeTransport() {
        order.push("validate")
      },
      onTransportIssue() {
        order.push("issue")
      },
      onStreamActivity(kind) {
        order.push(`activity:${kind}`)
      },
    })
    const prepared = await client.prepare(request)
    expect(order).toEqual([])
    const events = []

    for await (const event of prepared.stream()) {
      events.push(event)
      if (event.type === "usage") order.push("usage-event")
    }
    expect(events.at(-1)).toEqual({ type: "end" })
    expect(order).toEqual([
      "confirm",
      "validate",
      "issue",
      "fetch",
      "activity:response-start",
      "usage-event",
    ])
    expect(confirmations).toHaveLength(1)
    expect(confirmations[0]).toMatchObject({
      version: 1,
      semanticId: prepared.measurement.input.semanticIdentity.semanticId,
      payloadId: prepared.measurement.payloadIdentity.id,
      payloadKind: "http-json-body",
      identity: identity("epoch-api-key"),
    })
    expect(Object.isFrozen(confirmations[0].identity)).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].init.body).toBeTypeOf("string")
    expect(JSON.parse(calls[0].init.body)).toEqual({
      model: "gpt-5.2",
      instructions: "You are concise.",
      input: [{ role: "user", content: "hello" }],
      tools: [],
      stream: true,
    })
    expect(Object.keys(prepared).sort()).toEqual([
      "measurement",
      "retryPolicy",
      "stream",
      "textOutput",
      "validation",
      "withOutputCap",
    ])
    expect(prepared.retryPolicy).toEqual({ mode: "off", maxRetries: 0 })
    expect(prepared.measurement.packet.sizeKind).toBe("http-json-body")
    expect(prepared.measurement.packet.sdkCommandBytesEstimate).toBeUndefined()
    expect(JSON.stringify(prepared)).not.toMatch(/owned|passive|terminalOwner|legacy/i)
  })

  it("stops before transport when validateBeforeTransport rejects and keeps failures out of retry classification", async () => {
    const fetch = vi.fn(async () => new Response(sse(textFrames("never")), { status: 200 }))
    const client = api.createOpenAIClient(baseConfig({ fetch }))
    const prepared = await client.prepare(
      baseRequest({
        validateBeforeTransport() {
          throw Object.assign(new Error("execution authority changed"), { code: "STALE_AUTHORITY" })
        },
      }),
    )
    await expect(Array.fromAsync(prepared.stream())).rejects.toMatchObject({
      code: "STALE_AUTHORITY",
    })
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe("Codex subscription account-bound auth", () => {
  it("accepts only the official endpoint and rejects configurable headers", () => {
    const fetch = async () => {
      throw new Error("not called")
    }
    for (const baseUrl of [
      undefined,
      "https://chatgpt.com/backend-api/codex",
      "https://chatgpt.com/backend-api/codex/",
    ]) {
      expect(() =>
        api.createOpenAIClient(subscriptionConfig({ baseUrl, fetch })),
      ).not.toThrow()
      expect(() =>
        api.createOpenAIClient(subscriptionConfig({ baseUrl, fetch, headers: {} })),
      ).not.toThrow()
    }
    for (const baseUrl of [
      "http://chatgpt.com/backend-api/codex",
      "https://chatgpt.com/backend-api/codex/responses",
      "https://chatgpt.com/backend-api/codex/other",
      "https://chatgpt.com/backend-api/codex?x=1",
      "https://evil.example.test/backend-api/codex",
      "https://chatgpt.com.evil.example.test/backend-api/codex",
      "https://api.openai.com/v1",
      "",
    ]) {
      expect(() =>
        api.createOpenAIClient(subscriptionConfig({ baseUrl, fetch })),
      ).toThrow("Codex subscription credentials require the official Codex Responses endpoint")
    }
    expect(() =>
      api.createOpenAIClient(
        subscriptionConfig({ fetch, headers: { "x-extra": "synthetic" } }),
      ),
    ).toThrow("Codex subscription requests do not support configurable headers")
    expect(() =>
      api.createOpenAIClient(
        subscriptionConfig({ fetch, headers: { Authorization: "Bearer synthetic" } }),
      ),
    ).toThrow("Codex subscription requests do not support configurable headers")
    // Non-subscription API-key routes may still configure literal headers.
    expect(() =>
      api.createOpenAIClient(baseConfig({ fetch, headers: { "x-extra": "synthetic" } })),
    ).not.toThrow()
  })

  it("re-checks configurable headers before later preparation and fails closed", async () => {
    const calls = []
    const resolverCalls = []
    const config = subscriptionConfig({
      fetch: recordingFetch(textFrames(), calls),
      headers: {},
      resolveCodexAuth: async () => {
        resolverCalls.push("auth")
        return subscriptionAuth()
      },
    })
    const client = api.createOpenAIClient(config)
    config.headers["x-late"] = "injected"
    const outcome = await consume(client.stream(baseRequest()))
    expect(outcome.events).toEqual([])
    expect(outcome.error?.message).toBe(
      "Codex subscription requests do not support configurable headers",
    )
    expect(resolverCalls).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })

  it("fails AUTH when the resolver is missing or returns empty/invalid credentials", async () => {
    const canary = "codex-resolver-canary-invalid-7f3a"
    const missing = api.createOpenAIClient(
      subscriptionConfig({
        resolveCodexAuth: undefined,
        fetch: async () => {
          throw new Error("fetch must not run")
        },
      }),
    )
    const missingOutcome = await consume(missing.stream(baseRequest()))
    expect(missingOutcome.error).toBeUndefined()
    expect(missingOutcome.events).toHaveLength(1)
    expect(missingOutcome.events[0]).toMatchObject({
      type: "error",
      error: {
        code: "AUTH",
        message: "Codex subscription account credentials are unavailable",
        modelFailure: { code: "AUTH", message: "Model authentication failed." },
      },
    })
    expect(missingOutcome.events[0].error.cause).toBeUndefined()

    const invalidAuths = [
      undefined,
      null,
      {},
      { accessToken: "", accountId: "acct" },
      { accessToken: "   ", accountId: "acct" },
      { accessToken: canary, accountId: "" },
      { accessToken: canary, accountId: "   " },
      { accessToken: 7, accountId: "acct" },
      { accessToken: "ok", accountId: 7 },
      "not-an-object",
    ]
    for (const auth of invalidAuths) {
      const fetchCalls = []
      const resolverCalls = []
      const client = api.createOpenAIClient(
        subscriptionConfig({
          fetch: recordingFetch(textFrames(), fetchCalls),
          resolveCodexAuth: async () => {
            resolverCalls.push("auth")
            return auth
          },
        }),
      )
      const outcome = await consume(client.stream(baseRequest()))
      expect(outcome.events).toHaveLength(1)
      expect(outcome.events[0]).toMatchObject({
        type: "error",
        error: { code: "AUTH", message: "Codex account credentials are unavailable" },
      })
      expect(resolverCalls).toHaveLength(1)
      expect(fetchCalls).toHaveLength(0)
      assertNoSecret(outcome.events[0], canary)
      assertNoSecret(outcome.events[0].error, canary)
    }
  })

  it("rejects header-unsafe credentials before fetch and accepts visible-ASCII JWT/UUID with interior spaces", async () => {
    const canary = "codex-header-canary-8b4e"
    const validJwt =
      "eyJhbGciOiJub25lIn0.eyJzdWIiOiJzeW50aGV0aWMifQ.synthetic-signature"
    const validUuid = "12345678-1234-4234-8234-123456789abc"
    const unsafeTokens = [
      `token\r\nX-Injected: ${canary}`,
      `token\nX-Injected: ${canary}`,
      `token\rX-Injected: ${canary}`,
      `token\t${canary}`,
      `token\u0000${canary}`,
      `token-é-${canary}`,
      ` ${validJwt}`,
      `${validJwt} `,
      "\tvalid-token",
      "valid-token\t",
      "   ",
      "",
    ]
    const unsafeAccounts = [
      `acct\r\nX-Injected: ${canary}`,
      `acct\nX-Injected: ${canary}`,
      `acct\t${canary}`,
      `acct\u0000${canary}`,
      `acct-繁體-${canary}`,
      ` ${validUuid}`,
      `${validUuid} `,
      "\u00a0acct",
      "   ",
      "",
    ]
    const cases = [
      ...unsafeTokens.map((accessToken) => ({ accessToken, accountId: validUuid })),
      ...unsafeAccounts.map((accountId) => ({ accessToken: validJwt, accountId })),
    ]
    for (const credentials of cases) {
      const fetchCalls = []
      const resolverCalls = []
      const client = api.createOpenAIClient(
        subscriptionConfig({
          fetch: recordingFetch(textFrames(), fetchCalls),
          resolveCodexAuth: async () => {
            resolverCalls.push("auth")
            return { ...credentials, authEpoch: "epoch-safe" }
          },
        }),
      )
      const outcome = await consume(client.stream(baseRequest()))
      expect(outcome.error).toBeUndefined()
      expect(outcome.events).toHaveLength(1)
      const error = outcome.events[0].error
      expect(outcome.events[0]).toMatchObject({
        type: "error",
        error: {
          code: "AUTH",
          message: "Codex account credentials are unavailable",
          modelFailure: { code: "AUTH", message: "Model authentication failed." },
        },
      })
      expect(error.cause).toBeUndefined()
      expect(error.headers).toBeUndefined()
      expect(String(error)).not.toContain(canary)
      assertNoSecret(error, canary)
      assertNoSecret(outcome.events[0], canary)
      expect(resolverCalls).toHaveLength(1)
      expect(fetchCalls).toHaveLength(0)
    }

    // Standard synthetic JWT + UUID and header-safe interior spaces both pass.
    for (const [accessToken, accountId] of [
      [validJwt, validUuid],
      ["codex interior space token", "acct interior space"],
    ]) {
      const calls = []
      const client = api.createOpenAIClient(
        subscriptionConfig({
          fetch: recordingFetch(textFrames(), calls),
          resolveCodexAuth: async () => ({ accessToken, accountId, authEpoch: "epoch-safe" }),
        }),
      )
      const scope = { sessionId: "session-header-safe", turnId: "turn-1" }
      await consume(client.stream(baseRequest({ requestScope: scope })))
      expect(calls).toHaveLength(1)
      expect(calls[0].headers.Authorization).toBe(`Bearer ${accessToken}`)
      expect(calls[0].headers["ChatGPT-Account-Id"]).toBe(accountId)
      expect(calls[0].headers["x-injected"]).toBeUndefined()
      await consume(client.stream(baseRequest({ requestScope: scope })))
      expect(calls).toHaveLength(2)
      expect(calls[1].headers.Authorization).toBe(`Bearer ${accessToken}`)
    }
  })

  it("redacts resolver rejections recursively as a fixed AUTH error", async () => {
    const canary = "codex-auth-reject-canary-5a9c"
    const failures = [
      () => {
        throw Object.assign(new Error(`resolver rejected ${canary}`), {
          code: "REVOKED",
          cause: Object.assign(new Error(`refresh token ${canary}`), { cause: new Error(canary) }),
          headers: { Authorization: `Bearer ${canary}`, Cookie: `session=${canary}` },
          accessToken: canary,
          accountId: canary,
          authEpoch: canary,
        })
      },
      () => Promise.reject(new Error(`async resolver ${canary}`)),
      () => Promise.reject(Object.assign(new Error("revoked"), { cause: { nested: { canary } } })),
      () => Promise.reject({ message: canary, token: canary }),
      () => Promise.reject(canary),
    ]
    for (const failure of failures) {
      const fetchCalls = []
      const client = api.createOpenAIClient(
        subscriptionConfig({
          fetch: recordingFetch(textFrames(), fetchCalls),
          resolveCodexAuth: failure,
        }),
      )
      const outcome = await consume(client.stream(baseRequest()))
      expect(outcome.error).toBeUndefined()
      expect(outcome.events).toHaveLength(1)
      const error = outcome.events[0].error
      expect(outcome.events[0].type).toBe("error")
      expect(error).toMatchObject({
        name: "Error",
        code: "AUTH",
        message: "Unable to resolve account credentials",
        modelFailure: { code: "AUTH", message: "Model authentication failed." },
      })
      expect(error.cause).toBeUndefined()
      expect(error.token).toBeUndefined()
      expect(error.headers).toBeUndefined()
      expect(String(error)).not.toContain(canary)
      assertNoSecret(error, canary)
      assertNoSecret(outcome.events[0], canary)
      expect(fetchCalls).toHaveLength(0)
    }
  })

  it("sends final auth headers only and keeps tokens out of prepared evidence, events and client state", async () => {
    const tokenCanary = "codex-access-token-canary-91be"
    const accountCanary = "codex-account-canary-42c7"
    const calls = []
    let resolverCalls = 0
    const client = api.createOpenAIClient(
      subscriptionConfig({
        apiKey: "sk-api-key-must-not-be-used",
        executionIdentity: identity("epoch-configured"),
        fetch: recordingFetch(textFrames("hello codex"), calls),
        resolveCodexAuth: async () => {
          resolverCalls++
          return { accessToken: tokenCanary, accountId: accountCanary, authEpoch: "epoch-rotated" }
        },
      }),
    )
    const request = baseRequest({
      tools: [readTool],
      requestScope: { sessionId: "session-secret-test", turnId: "turn-1" },
    })
    const prepared = await client.prepare(request)
    expect(resolverCalls).toBe(0)
    const confirmations = []
    const events = []
    for await (const event of prepared.stream({
      confirmExecution(confirmation) {
        confirmations.push(confirmation)
      },
    })) {
      events.push(event)
    }
    expect(resolverCalls).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0].headers).toMatchObject({
      "Content-Type": "application/json",
      Authorization: `Bearer ${tokenCanary}`,
      "ChatGPT-Account-Id": accountCanary,
      originator: "i-harness",
      "User-Agent": "I-harness",
      Accept: "text/event-stream",
      "thread-id": "session-secret-test",
    })
    expect(calls[0].headers.Authorization).not.toContain("sk-api-key-must-not-be-used")
    expect(calls[0].headers.Cookie).toBeUndefined()
    expect(calls[0].redirect).toBe("error")
    expect(confirmations).toHaveLength(1)
    expect(confirmations[0].identity).toEqual({ ...identity("epoch-configured"), authEpoch: "epoch-rotated" })
    expect(events.at(-1)).toEqual({ type: "end" })
    for (const surface of [prepared.measurement, prepared.validation, prepared.textOutput, events, client]) {
      const serialized = JSON.stringify(surface)
      expect(serialized).not.toContain(tokenCanary)
      expect(serialized).not.toContain(accountCanary)
      expect(serialized).not.toContain("sk-api-key-must-not-be-used")
    }
    expect(Object.getOwnPropertyNames(client)).not.toContain(tokenCanary)
    // Each physical prepared.stream call resolves fresh auth immediately before fetch.
    await Array.fromAsync(prepared.stream())
    expect(resolverCalls).toBe(2)
    expect(calls).toHaveLength(2)
    expect(calls[1].headers.Authorization).toBe(`Bearer ${tokenCanary}`)
  })

  it("omits confirmation identity without both configured identity and resolver authEpoch", async () => {
    for (const [configured, authEpoch] of [
      [undefined, "epoch-1"],
      [identity("epoch-configured"), undefined],
    ]) {
      const confirmations = []
      const client = api.createOpenAIClient(
        subscriptionConfig({
          executionIdentity: configured,
          fetch: recordingFetch(textFrames(), []),
          resolveCodexAuth: async () => ({
            accessToken: "codex-access-synthetic",
            accountId: "account-123",
            ...(authEpoch ? { authEpoch } : {}),
          }),
        }),
      )
      const prepared = await client.prepare(baseRequest())
      await Array.fromAsync(
        prepared.stream({
          confirmExecution(confirmation) {
            confirmations.push(confirmation)
          },
        }),
      )
      expect(confirmations).toHaveLength(1)
      expect(confirmations[0].identity).toBeUndefined()
      expect("identity" in confirmations[0]).toBe(false)
    }
  })
})

describe("per-client Codex subscription affinity", () => {
  it("matches the frozen legacy sequence for key derivation, token capture, turns, subagents, accounts and cache-off", async () => {
    const fixture = loadAffinityVectors()
    const scopes = new Map()
    for (const step of fixture.steps) {
      if (step.scopeKey && !scopes.has(step.scopeKey)) scopes.set(step.scopeKey, { ...step.scope })
    }
    const calls = []
    const authCalls = []
    let fetchIndex = 0
    let authIndex = 0
    const fetch = async (url, init) => {
      const step = fixture.steps[fetchIndex++]
      calls.push({
        url: String(url),
        method: init.method,
        headers: init.headers ? { ...init.headers } : undefined,
        redirect: init.redirect,
        serialized: init.body,
        body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
      })
      const headers = { "content-type": "text/event-stream" }
      if (step.responseHeader) headers["x-codex-turn-state"] = step.responseHeader
      return new Response(sse(tinyFrames(`ok-${step.label}`)), { status: 200, headers })
    }
    const client = api.createOpenAIClient({
      ...fixture.client,
      apiKey: "",
      codexSubscription: true,
      fetch,
      resolveCodexAuth: async () => {
        const step = fixture.steps[authIndex++]
        authCalls.push({ ...step.auth })
        return { ...step.auth }
      },
    })
    for (const step of fixture.steps) {
      const startFetch = calls.length
      const startAuth = authCalls.length
      const request = {
        messages: [{ role: "user", content: `step ${step.label}` }],
        tools: [readTool],
        systemPrompt: "Affinity",
        ...(step.scopeKey ? { requestScope: scopes.get(step.scopeKey) } : {}),
        ...(step.promptCache ? { promptCache: step.promptCache } : {}),
      }
      const prepared = await client.prepare(request)
      const events = await Array.fromAsync(prepared.stream())
      const call = calls[startFetch] ?? {}
      const actual = jsonSnapshot({
        request,
        url: call.url,
        method: call.method,
        headers: call.headers,
        redirect: call.redirect,
        serialized: call.serialized,
        body: call.body,
        events,
        resolverCalls: authCalls.slice(startAuth),
      })
      expect(actual, step.label).toEqual(step.oracle)
    }
    expect(fetchIndex).toBe(fixture.steps.length)
    expect(authIndex).toBe(fixture.steps.length)
  })

  it("uses config-level cache off without session-id or prompt_cache_key and still isolates accounts", async () => {
    const calls = []
    const client = api.createOpenAIClient(
      subscriptionConfig({
        promptCache: { mode: "off" },
        options: { prompt_cache_key: "must-not-send", prompt_cache_retention: "24h" },
        fetch: async (url, init) => {
          calls.push({ url, headers: { ...init.headers }, body: JSON.parse(init.body) })
          const headers = { "content-type": "text/event-stream", "x-codex-turn-state": "off-token" }
          return new Response(sse(textFrames("off")), { status: 200, headers })
        },
      }),
    )
    const scope = { sessionId: "session-cache-off", turnId: "turn-1" }
    const prepared = await client.prepare(
      baseRequest({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "hi", prompt_cache_breakpoint: { mode: "explicit" } },
            ],
          },
        ],
        requestScope: scope,
        promptCache: { key: "request-key-must-not-send" },
      }),
    )
    await Array.fromAsync(prepared.stream())
    expect(calls[0].headers["thread-id"]).toBe("session-cache-off")
    expect(calls[0].headers["session-id"]).toBeUndefined()
    expect(calls[0].headers["x-codex-turn-state"]).toBeUndefined()
    expect(calls[0].body.prompt_cache_key).toBeUndefined()
    expect(calls[0].body.prompt_cache_retention).toBeUndefined()
    expect(calls[0].body.input[0].content[0].prompt_cache_breakpoint).toBeUndefined()
    expect(JSON.stringify(prepared.measurement)).not.toContain("request-key-must-not-send")
    expect(JSON.stringify(prepared.measurement)).not.toContain("must-not-send")
  })

  it("keeps explicit request cache keys distinct from generated affinity evidence", async () => {
    const calls = []
    const client = api.createOpenAIClient(
      subscriptionConfig({
        promptCache: { mode: "automatic" },
        fetch: async (url, init) => {
          calls.push({ headers: { ...init.headers }, body: JSON.parse(init.body) })
          return new Response(sse(textFrames("explicit")), { status: 200, headers: { "content-type": "text/event-stream" } })
        },
      }),
    )
    const prepared = await client.prepare(
      baseRequest({
        requestScope: { sessionId: "session-explicit", turnId: "turn-1" },
        promptCache: { key: "explicit-request-key" },
      }),
    )
    await Array.fromAsync(prepared.stream())
    expect(calls[0].body.prompt_cache_key).toBe("explicit-request-key")
    // The legacy algorithm passes the effective request cache key as the
    // affinity cacheKey, so an explicit caller key also names session-id.
    expect(calls[0].headers["session-id"]).toBe("explicit-request-key")
    expect(prepared.measurement.packet.cacheMetadataBytes).toBe(
      Buffer.byteLength(JSON.stringify("explicit-request-key")),
    )
    expect(prepared.measurement.input.units.some((unit) => unit.fingerprint !== undefined)).toBe(true)
    expect(prepared.measurement.input.coverage).toBe("complete")
  })

  it("serializes concurrent requests safely: first valid response token wins and account changes reject stale captures", async () => {
    const pending = []
    const calls = []
    let defer = true
    let authIndex = 0
    const auths = [
      { accessToken: "token-a-synthetic", accountId: "acct-a", authEpoch: "epoch-a" },
      { accessToken: "token-a-synthetic", accountId: "acct-a", authEpoch: "epoch-a" },
      { accessToken: "token-a-synthetic", accountId: "acct-a", authEpoch: "epoch-a" },
      { accessToken: "token-a-synthetic", accountId: "acct-a", authEpoch: "epoch-a" },
      { accessToken: "token-b-synthetic", accountId: "acct-b", authEpoch: "epoch-b" },
      { accessToken: "token-b-synthetic", accountId: "acct-b", authEpoch: "epoch-b" },
    ]
    const client = api.createOpenAIClient(
      subscriptionConfig({
        fetch: (url, init) => {
          calls.push({ headers: { ...init.headers }, body: JSON.parse(init.body) })
          if (!defer) {
            return Promise.resolve(
              new Response(sse(textFrames("pending")), {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              }),
            )
          }
          return new Promise((resolve) => {
            pending.push((token) =>
              resolve(
                new Response(sse(textFrames("pending")), {
                  status: 200,
                  headers: { "content-type": "text/event-stream", ...(token ? { "x-codex-turn-state": token } : {}) },
                }),
              ),
            )
          })
        },
        resolveCodexAuth: async () => {
          const auth = auths[authIndex++]
          return { ...auth }
        },
      }),
    )
    const scope = { sessionId: "session-concurrent", turnId: "turn-1" }
    const first = consume(client.stream(baseRequest({ requestScope: scope })))
    const second = consume(client.stream(baseRequest({ requestScope: scope })))
    await waitFor(() => pending.length === 2)
    expect(calls[0].headers["x-codex-turn-state"]).toBeUndefined()
    expect(calls[1].headers["x-codex-turn-state"]).toBeUndefined()
    pending.shift()("token-first-valid")
    await first
    pending.shift()("token-second-ignored")
    await second
    defer = false
    await streamClient(client, baseRequest({ requestScope: scope }))
    expect(calls[2].headers["x-codex-turn-state"]).toBe("token-first-valid")

    // Two different accounts in flight on the same scope: switching owner B
    // invalidates an in-flight A capture; B's response is captured for B.
    defer = true
    const pendingA = consume(client.stream(baseRequest({ requestScope: scope })))
    await waitFor(() => pending.length === 1)
    const pendingB = consume(client.stream(baseRequest({ requestScope: scope })))
    await waitFor(() => pending.length === 2)
    expect(calls[3].headers.Authorization).toBe("Bearer token-a-synthetic")
    expect(calls[4].headers.Authorization).toBe("Bearer token-b-synthetic")
    pending.shift()("token-a-late")
    await pendingA
    pending.shift()("token-b-valid")
    await pendingB
    defer = false
    await streamClient(client, baseRequest({ requestScope: scope }))
    expect(calls[5].headers["ChatGPT-Account-Id"]).toBe("acct-b")
    expect(calls[5].headers["x-codex-turn-state"]).toBe("token-b-valid")
  })

  it("ignores invalid captured tokens and captures the first subsequent valid token", async () => {
    const responses = [
      { token: "x".repeat(4097) },
      { token: "valid-turn-token" },
      { token: "never-requested" },
      { token: "" },
    ]
    const calls = []
    let index = 0
    const client = api.createOpenAIClient(
      subscriptionConfig({
        fetch: async (url, init) => {
          calls.push({ headers: { ...init.headers }, body: JSON.parse(init.body) })
          const next = responses[index++]
          return new Response(sse(textFrames("token-check")), {
            status: 200,
            headers: { "content-type": "text/event-stream", "x-codex-turn-state": next.token },
          })
        },
      }),
    )
    const request = baseRequest({
      requestScope: { sessionId: "session-token", turnId: "turn-1" },
    })
    await streamClient(client, request)
    await streamClient(client, request)
    expect(calls[1].headers["x-codex-turn-state"]).toBeUndefined()
    await streamClient(client, request)
    expect(calls[2].headers["x-codex-turn-state"]).toBe("valid-turn-token")
    await streamClient(client, request)
    expect(calls[3].headers["x-codex-turn-state"]).toBe("valid-turn-token")
  })

  it("fails closed to unscoped/no-affinity for malformed or accessor scopes without reading getters", async () => {
    const canary = "scope-getter-canary-3b18"
    const calls = []
    const client = api.createOpenAIClient(
      subscriptionConfig({
        fetch: recordingFetch(textFrames(), calls),
      }),
    )
    const badScopes = [
      null,
      [],
      "session",
      {},
      { sessionId: "ok", turnId: 7 },
      {
        get sessionId() {
          throw new Error(canary)
        },
        turnId: "turn-1",
      },
    ]
    for (const requestScope of badScopes) {
      const outcome = await consume(client.stream(baseRequest({ requestScope })))
      expect(outcome.error).toBeUndefined()
      expect(outcome.events.at(-1)).toEqual({ type: "end" })
    }
    for (const call of calls) {
      expect(call.headers["thread-id"]).toBeUndefined()
      expect(call.headers["session-id"]).toBeUndefined()
      expect(call.headers["x-codex-turn-state"]).toBeUndefined()
      expect(call.body.prompt_cache_key).toBeUndefined()
      expect(JSON.stringify(call)).not.toContain(canary)
    }
  })

  it("requires own enumerable data IDs and boolean isSubagent; inherited, accessor or empty/whitespace scope fields get no affinity", async () => {
    const canary = "scope-shape-canary-6f24"
    let getterCalls = 0
    const withThrowingGetter = (key) => {
      const scope = { sessionId: "session-valid", turnId: "turn-valid" }
      Object.defineProperty(scope, key, {
        enumerable: true,
        configurable: true,
        get() {
          getterCalls++
          throw new Error(`scope getter ${canary}`)
        },
      })
      return scope
    }
    const inheritedSession = Object.assign(Object.create({ sessionId: "inherited-session" }), {
      turnId: "turn-valid",
    })
    const inheritedTurn = Object.assign(Object.create({ turnId: "inherited-turn" }), {
      sessionId: "session-valid",
    })
    const inheritedSubagent = Object.assign(
      Object.create({ isSubagent: true }),
      { sessionId: "session-valid", turnId: "turn-valid" },
    )
    const nonEnumerableSession = { sessionId: "session-valid", turnId: "turn-valid" }
    Object.defineProperty(nonEnumerableSession, "sessionId", {
      value: "session-valid",
      enumerable: false,
      configurable: true,
      writable: true,
    })
    const descriptorTrap = new Proxy(
      { sessionId: "session-valid", turnId: "turn-valid" },
      {
        getOwnPropertyDescriptor() {
          throw new Error(`descriptor trap ${canary}`)
        },
      },
    )
    const prototypeTrap = new Proxy(
      { sessionId: "session-valid", turnId: "turn-valid" },
      {
        getPrototypeOf() {
          throw new Error(`prototype trap ${canary}`)
        },
      },
    )
    const badScopes = [
      withThrowingGetter("sessionId"),
      withThrowingGetter("turnId"),
      withThrowingGetter("isSubagent"),
      inheritedSession,
      inheritedTurn,
      inheritedSubagent,
      nonEnumerableSession,
      descriptorTrap,
      prototypeTrap,
      { sessionId: "session-valid", turnId: "turn-valid", isSubagent: "true" },
      { sessionId: "session-valid", turnId: "turn-valid", isSubagent: 1 },
      { sessionId: "session-valid", turnId: "turn-valid", isSubagent: null },
      { sessionId: "session-valid", turnId: "turn-valid", isSubagent: undefined },
      { sessionId: "session-valid", turnId: "turn-valid", isSubagent: {} },
      { sessionId: "", turnId: "turn-valid" },
      { sessionId: "   ", turnId: "turn-valid" },
      { sessionId: "\t\n", turnId: "turn-valid" },
      { sessionId: "session-valid", turnId: "" },
      { sessionId: "session-valid", turnId: "  " },
      { sessionId: " session-valid", turnId: "turn-valid" },
      { sessionId: "session-valid", turnId: "turn-valid " },
      { sessionId: "session valid", turnId: "turn-valid" },
      { sessionId: 7, turnId: "turn-valid" },
      { sessionId: "session-valid", turnId: ["turn-valid"] },
    ]
    const calls = []
    const client = api.createOpenAIClient(
      subscriptionConfig({
        fetch: recordingFetch(textFrames(), calls),
      }),
    )
    for (const requestScope of badScopes) {
      const outcome = await consume(client.stream(baseRequest({ requestScope })))
      expect(outcome.error).toBeUndefined()
      expect(outcome.events.at(-1)).toEqual({ type: "end" })
      const call = calls.at(-1)
      expect(call.headers["thread-id"]).toBeUndefined()
      expect(call.headers["session-id"]).toBeUndefined()
      expect(call.headers["x-codex-turn-state"]).toBeUndefined()
      expect(call.body.prompt_cache_key).toBeUndefined()
      expect(JSON.stringify(call)).not.toContain(canary)
    }
    expect(getterCalls).toBe(0)

    // Valid root false and child true still receive affinity after invalid probes.
    const rootRequest = baseRequest({
      requestScope: { sessionId: "session-root-ok", turnId: "turn-1", isSubagent: false },
    })
    await consume(client.stream(rootRequest))
    const rootCall = calls.at(-1)
    expect(rootCall.headers["thread-id"]).toBe("session-root-ok")
    expect(rootCall.headers["session-id"]).toMatch(/^ih_[0-9a-f]{48}$/)
    expect(rootCall.body.prompt_cache_key).toBe(rootCall.headers["session-id"])
    const childRequest = baseRequest({
      requestScope: { sessionId: "session-root-ok", turnId: "turn-child", isSubagent: true },
    })
    await consume(client.stream(childRequest))
    const childCall = calls.at(-1)
    expect(childCall.headers["thread-id"]).toBe("session-root-ok")
    expect(childCall.headers["session-id"]).toBe("session-root-ok")
    expect(childCall.body.prompt_cache_key).toMatch(/^ih_[0-9a-f]{48}$/)
  })
})

describe("security redaction at transport, HTTP, SSE and provider error boundaries", () => {
  it("redacts HTTP error bodies, response headers, cookies and request ids with canaries", async () => {
    const canary = "sk-responses-http-canary-9d2f"
    const calls = []
    const fetch = async (url, init) => {
      calls.push({ url, init })
      return new Response(
        JSON.stringify({ error: { code: "invalid_api_key", message: `Incorrect key ${canary}`, nested: { [canary]: canary } } }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "x-request-id": "req-safe-401",
            "set-cookie": `session=${canary}; HttpOnly`,
            "x-provider-debug": canary,
          },
        },
      )
    }
    const client = api.createOpenAIClient(baseConfig({ apiKey: canary, fetch }))
    const events = await streamClient(client, baseRequest())
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "error",
      error: {
        code: "AUTH",
        httpStatus: 401,
        message: "openai request failed: 401",
        modelFailure: { code: "AUTH", message: "Model authentication failed.", requestId: "req-safe-401" },
      },
    })
    expect(events[0].error.cause).toBeUndefined()
    assertNoSecret(events[0].error, canary)
    assertNoSecret(events[0], canary)
    expect(JSON.stringify(events[0])).not.toContain("set-cookie")
    expect(JSON.stringify(events[0])).not.toContain("x-provider-debug")
    expect(JSON.stringify(events[0])).not.toContain("sk-responses-http-canary")
  })

  it("redacts transport rejections with recursive causes and keeps URL credentials/host paths out", async () => {
    const canary = "sk-responses-transport-canary-4e6b"
    const fetch = async () => {
      throw Object.assign(new TypeError(`fetch failed Authorization: Bearer ${canary}`), {
        code: "ECONNRESET",
        cause: Object.assign(new Error(`proxy log ${canary}`), {
          cause: { headers: { authorization: `Bearer ${canary}`, cookie: `sid=${canary}` }, body: canary },
        }),
        headers: { authorization: `Bearer ${canary}` },
        response: { body: canary },
      })
    }
    const client = api.createOpenAIClient(
      baseConfig({
        apiKey: canary,
        baseUrl: "https://route-user:route-pass@gateway.example.test/v1",
        headers: { "x-debug": canary },
        fetch,
      }),
    )
    const events = await streamClient(client, baseRequest())
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe("error")
    const error = events[0].error
    expect(error).toMatchObject({
      code: "TRANSPORT",
      modelFailure: { code: "TRANSPORT", message: "Model transport failed." },
    })
    expect(error.message).toBe(
      "openai transport failure reaching gateway.example.test (TRANSPORT) — the host-provided transport could not complete the request; check its proxy and TLS trust configuration. A plain Node global fetch ignores HTTP(S)_PROXY unless the process is started with NODE_USE_ENV_PROXY=1 (--use-env-proxy); behind a TLS-inspecting gateway it also needs NODE_EXTRA_CA_CERTS pointing to the approved CA bundle. Those two process-start settings apply only to plain Node fetch.",
    )
    expect(error.cause).toBeUndefined()
    expect(error.message).not.toContain("route-user")
    expect(error.message).not.toContain("route-pass")
    expect(error.message).not.toContain("/v1/responses")
    assertNoSecret(error, canary)
    assertNoSecret(error, "route-pass")
    assertNoSecret(error, "route-user")
    assertNoSecret(events[0], canary)
  })

  it("redacts hostile rejected Error getters and Proxy traps from injected fetch as fixed TRANSPORT", async () => {
    const canary = "sk-responses-hostile-rejection-canary-2b6d"
    const getterError = new Error("placeholder")
    for (const key of [
      "name",
      "message",
      "code",
      "cause",
      "httpStatus",
      "status",
      "retryAfterAt",
      "capacityLimited",
      "modelFailure",
      "data",
      "$metadata",
    ]) {
      Object.defineProperty(getterError, key, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(`hostile getter ${key} ${canary}`)
        },
      })
    }
    const hostileProxy = new Proxy(
      {},
      {
        get() {
          throw new Error(`proxy get ${canary}`)
        },
        getPrototypeOf() {
          throw new Error(`proxy prototype ${canary}`)
        },
        getOwnPropertyDescriptor() {
          throw new Error(`proxy descriptor ${canary}`)
        },
        ownKeys() {
          throw new Error(`proxy keys ${canary}`)
        },
      },
    )
    for (const rejected of [getterError, hostileProxy]) {
      const client = api.createOpenAIClient(
        baseConfig({
          apiKey: canary,
          fetch: async () => {
            throw rejected
          },
        }),
      )
      const outcome = await consume(client.stream(baseRequest()))
      expect(outcome.error).toBeUndefined()
      expect(outcome.events).toHaveLength(1)
      const error = outcome.events[0].error
      expect(outcome.events[0].type).toBe("error")
      expect(error).toMatchObject({
        code: "TRANSPORT",
        message:
          "openai transport failure reaching api.openai.com (TRANSPORT) — the host-provided transport could not complete the request; check its proxy and TLS trust configuration. A plain Node global fetch ignores HTTP(S)_PROXY unless the process is started with NODE_USE_ENV_PROXY=1 (--use-env-proxy); behind a TLS-inspecting gateway it also needs NODE_EXTRA_CA_CERTS pointing to the approved CA bundle. Those two process-start settings apply only to plain Node fetch.",
        modelFailure: { code: "TRANSPORT", message: "Model transport failed." },
      })
      expect(error.cause).toBeUndefined()
      expect(error.httpStatus).toBeUndefined()
      expect(error.capacityLimited).toBeUndefined()
      assertNoSecret(error, canary)
      assertNoSecret(outcome.events[0], canary)
      expect(JSON.stringify(outcome.events[0])).not.toContain(canary)
      expect(String(error)).not.toContain(canary)
    }
  })

  it("redacts malformed SSE, stream read rejections and broken error bodies", async () => {
    const canary = "sk-responses-sse-canary-2c8a"
    const malformed = api.createOpenAIClient(
      baseConfig({
        fetch: async () =>
          new Response(`data: {"type":"response.output_text.delta","secret":"${canary}",\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
      }),
    )
    const malformedEvents = await streamClient(malformed, baseRequest())
    expect(malformedEvents).toHaveLength(1)
    expect(malformedEvents[0]).toMatchObject({
      type: "error",
      error: { name: "SSEParseError", message: "malformed SSE chunk" },
    })
    assertNoSecret(malformedEvents[0].error, canary)
    assertNoSecret(malformedEvents[0], canary)

    const readRejected = api.createOpenAIClient(
      baseConfig({
        fetch: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(
                  Object.assign(new Error(`stream read failed ${canary}`), {
                    cause: new Error(`nested ${canary}`),
                    headers: { cookie: canary },
                  }),
                )
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      }),
    )
    const rejectedEvents = await streamClient(readRejected, baseRequest())
    expect(rejectedEvents).toHaveLength(1)
    expect(rejectedEvents[0]).toMatchObject({
      type: "error",
      error: { code: "TRANSPORT", message: "Model transport failed." },
    })
    expect(rejectedEvents[0].error.cause).toBeUndefined()
    assertNoSecret(rejectedEvents[0].error, canary)
    assertNoSecret(rejectedEvents[0], canary)

    const brokenErrorBody = api.createOpenAIClient(
      baseConfig({
        fetch: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(
                  Object.assign(new Error(`error body read failed ${canary}`), {
                    cause: new Error(canary),
                  }),
                )
              },
            }),
            {
              status: 500,
              headers: { "content-type": "application/json", "set-cookie": `sid=${canary}` },
            },
          ),
      }),
    )
    const errorBodyEvents = await streamClient(brokenErrorBody, baseRequest())
    expect(errorBodyEvents).toHaveLength(1)
    expect(errorBodyEvents[0]).toMatchObject({
      type: "error",
      error: { code: "SERVER", httpStatus: 500, message: "openai request failed: 500" },
    })
    expect(errorBodyEvents[0].error.cause).toBeUndefined()
    assertNoSecret(errorBodyEvents[0].error, canary)
    assertNoSecret(errorBodyEvents[0], canary)
  })

  it("redacts provider SSE error events including arbitrary codes and nested payloads", async () => {
    const canary = "sk-responses-provider-canary-7a4d"
    const variants = [
      [
        {
          type: "response.failed",
          response: {
            status: "failed",
            error: { code: `code-${canary}`, message: `provider failure ${canary}`, nested: { canary } },
            usage: { input_tokens: 4, output_tokens: 0 },
          },
        },
      ],
      [{ type: "error", code: canary, message: `flat failure ${canary}`, param: canary, param2: { canary } }],
      [{ type: "error", error: { code: "invalid_request_error", message: `nested failure ${canary}` } }],
      [{ type: "error", error: { code: "server_error", message: { text: canary }, detail: canary } }],
    ]
    for (const frames of variants) {
      const client = api.createOpenAIClient(
        baseConfig({
          apiKey: canary,
          fetch: async () => new Response(sse(frames), { status: 200, headers: { "content-type": "text/event-stream" } }),
        }),
      )
      const events = await streamClient(client, baseRequest())
      const errors = events.filter((event) => event.type === "error")
      expect(errors).toHaveLength(1)
      const error = errors[0].error
      expect(error.name).toBe("Error")
      expect(["Model service failed.", "Model request was rate limited.", "Model request failed.", "Model input exceeds the context window.", "Model response is malformed."]).toContain(error.message)
      expect(error.cause).toBeUndefined()
      assertNoSecret(error, canary)
      assertNoSecret(errors[0], canary)
      assertNoSecret(events, canary)
      expect(JSON.stringify(events)).not.toContain("sk-responses-provider-canary")
    }
  })
})

describe("abort, cancellation and pending-reader cleanup", () => {
  it("returns fixed safe abort errors for pre-aborted prepare/stream and preserves no caller reason", async () => {
    const canary = "abort-reason-canary-6c2b"
    const calls = []
    const controller = new AbortController()
    controller.abort(
      Object.assign(new Error(`caller reason ${canary}`), {
        code: "CALLER_REASON",
        cause: new Error(`nested ${canary}`),
        headers: { authorization: canary },
      }),
    )
    const client = api.createOpenAIClient(baseConfig({ fetch: recordingFetch(textFrames(), calls) }))
    const request = baseRequest({ signal: controller.signal })
    const prepareFailure = await api.createOpenAIClient(
      baseConfig({ fetch: recordingFetch(textFrames(), []) }),
    )
      .prepare(request)
      .then(() => null, (error) => error)
    expect(prepareFailure).toMatchObject({ name: "AbortError", code: "ABORTED" })
    const outcome = await consume(client.stream(request))
    expect(outcome.events).toEqual([])
    expect(outcome.error).toMatchObject({ name: "AbortError", code: "ABORTED" })
    expect(outcome.error.cause).toBeUndefined()
    assertNoSecret(outcome.error, canary)
    assertNoSecret(prepareFailure, canary)
    expect(calls).toHaveLength(0)
  })

  it("aborts a parked injected fetch and a parked Codex auth resolver with fixed safe errors", async () => {
    const canary = "pending-abort-canary-1e7f"
    for (const mode of ["fetch", "resolver"]) {
      const controller = new AbortController()
      let observedSignal
      let fetchCalls = 0
      let resolverCalls = 0
      const client = api.createOpenAIClient(
        mode === "fetch"
          ? baseConfig({
              fetch: (url, init) => {
                fetchCalls++
                observedSignal = init.signal
                return new Promise((_, reject) => {
                  init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })
                })
              },
            })
          : subscriptionConfig({
              fetch: async () => {
                fetchCalls++
                throw new Error("must not run")
              },
              resolveCodexAuth: (signal) => {
                resolverCalls++
                observedSignal = signal
                return new Promise((_, reject) => {
                  signal.addEventListener("abort", () => reject(signal.reason), { once: true })
                })
              },
            }),
      )
      const task = consume(client.stream(baseRequest({ signal: controller.signal })))
      await waitFor(() => (mode === "fetch" ? fetchCalls === 1 : resolverCalls === 1))
      expect(observedSignal).toBeInstanceOf(AbortSignal)
      expect(observedSignal.aborted).toBe(false)
      controller.abort(
        Object.assign(new Error(`caller abort ${canary}`), {
          cause: new Error(canary),
          headers: { cookie: canary },
        }),
      )
      const outcome = await task
      expect(outcome.events).toEqual([])
      expect(outcome.error).toMatchObject({ name: "AbortError", code: "ABORTED" })
      expect(outcome.error.cause).toBeUndefined()
      assertNoSecret(outcome.error, canary)
      expect(fetchCalls).toBe(mode === "fetch" ? 1 : 0)
    }
  })

  it("unwinds a parked SSE reader on abort without hanging or leaking the caller reason", async () => {
    const canary = "parked-reader-canary-5f21"
    const controller = new AbortController()
    let cancelled = false
    const encoder = new TextEncoder()
    const body = new ReadableStream({
      start(stream) {
        stream.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "first" })}\n\n`,
          ),
        )
      },
      cancel() {
        cancelled = true
      },
    })
    const client = api.createOpenAIClient(
      baseConfig({
        fetch: async () =>
          new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
      }),
    )
    const events = []
    let failure
    const task = (async () => {
      try {
        for await (const event of client.stream(baseRequest({ signal: controller.signal }))) events.push(event)
      } catch (error) {
        failure = error
      }
    })()
    await waitFor(() => events.some((event) => event.type === "text/chunk"))
    controller.abort(
      Object.assign(new Error(`parked abort ${canary}`), { cause: new Error(canary) }),
    )
    await Promise.race([
      task,
      new Promise((_, reject) => setTimeout(() => reject(new Error("abort did not unwind the reader")), 1000)),
    ])
    expect(events).toEqual([{ type: "text/chunk", text: "first" }])
    expect(failure).toMatchObject({ name: "AbortError", code: "ABORTED" })
    expect(failure.cause).toBeUndefined()
    assertNoSecret(failure, canary)
    expect(cancelled).toBe(true)
  })

  it("cancels an owned reader when the consumer stops early", async () => {
    let cancelled = false
    let releaseCancel
    const cancelObserved = new Promise((resolve) => {
      releaseCancel = resolve
    })
    const encoder = new TextEncoder()
    const body = new ReadableStream({
      start(stream) {
        stream.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "one" })}\n\n`,
          ),
        )
        stream.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "two" })}\n\n`,
          ),
        )
      },
      cancel() {
        cancelled = true
        releaseCancel()
      },
    })
    const client = api.createOpenAIClient(
      baseConfig({
        fetch: async () =>
          new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
      }),
    )
    const events = []
    for await (const event of client.stream(baseRequest())) {
      events.push(event)
      if (event.type === "text/chunk") break
    }
    await Promise.race([
      cancelObserved,
      new Promise((_, reject) => setTimeout(() => reject(new Error("reader was not cancelled")), 1000)),
    ])
    expect(events).toEqual([{ type: "text/chunk", text: "one" }])
    expect(cancelled).toBe(true)
  })

  it("aborts a parked HTTP error-body reader and cancels it with a fixed error", async () => {
    const canary = "error-body-abort-canary-8c3e"
    const controller = new AbortController()
    let cancelled = false
    const body = new ReadableStream({
      start() {},
      cancel() {
        cancelled = true
      },
    })
    const client = api.createOpenAIClient(
      baseConfig({
        fetch: async () =>
          new Response(body, { status: 401, headers: { "content-type": "application/json" } }),
      }),
    )
    const task = consume(client.stream(baseRequest({ signal: controller.signal })))
    await new Promise((resolve) => setTimeout(resolve, 10))
    controller.abort(Object.assign(new Error(`error body abort ${canary}`), { cause: new Error(canary) }))
    const outcome = await Promise.race([
      task,
      new Promise((_, reject) => setTimeout(() => reject(new Error("error body read hung on abort")), 1000)),
    ])
    expect(outcome.events).toEqual([])
    expect(outcome.error).toMatchObject({ name: "AbortError", code: "ABORTED" })
    expect(outcome.error.cause).toBeUndefined()
    assertNoSecret(outcome.error, canary)
    expect(cancelled).toBe(true)
  })
})

describe("native continuation replay fail-closed checks", () => {
  const validReasoning = {
    id: "rs_prev",
    type: "reasoning",
    summary: [{ type: "summary_text", text: "Need file" }],
    encrypted_content: "enc-secret-prev",
    status: "completed",
  }
  const continuation = (overrides = {}) => ({
    kind: "openai-responses",
    model: "gpt-5.2",
    providerId: "route",
    reasoningItems: [validReasoning],
    outputOrder: [
      { kind: "reasoning", index: 0 },
      { kind: "text", text: "prior" },
    ],
    ...overrides,
  })
  const replayRequest = (providerContinuation) =>
    baseRequest({
      messages: [
        { role: "user", content: "continue" },
        { role: "assistant", content: "prior", providerContinuation },
      ],
    })

  it("drops stale continuation provenance by model, provider, endpoint, origin or DeepSeek fingerprint", async () => {
    const stale = [
      { model: "other-model" },
      { providerId: "other-provider" },
      { replayEndpointFingerprint: "a".repeat(64) },
      { replayEndpointFingerprint: null },
      { deepSeekReplayFingerprint: "b".repeat(64) },
      { origin: "xai-api" },
    ]
    for (const overrides of stale) {
      const calls = []
      const { client } = makeClient({}, textFrames(), calls)
      const prepared = await client.prepare(replayRequest(continuation(overrides)))
      await Array.fromAsync(prepared.stream())
      expect(calls).toHaveLength(1)
      expect(calls[0].body.input).toEqual([
        { role: "user", content: "continue" },
        { role: "assistant", content: "prior" },
      ])
      expect(JSON.stringify(calls[0].body)).not.toContain("enc-secret-prev")
    }
  })

  it("falls back without replayed reasoning when outputOrder is stale or no longer matches neutral content", async () => {
    const calls = []
    const { client } = makeClient({}, textFrames(), calls)
    const prepared = await client.prepare(
      replayRequest(
        continuation({
          outputOrder: [
            { kind: "reasoning", index: 0 },
            { kind: "text", text: "stale text" },
          ],
        }),
      ),
    )
    await Array.fromAsync(prepared.stream())
    expect(calls[0].body.input).toEqual([
      { role: "user", content: "continue" },
      { role: "assistant", content: "prior" },
    ])
    expect(JSON.stringify(calls[0].body)).not.toContain("enc-secret-prev")
  })

  it("rejects malformed native reasoning before transport with fixed structured facts", async () => {
    const calls = []
    const { client } = makeClient({}, textFrames(), calls)
    const malformed = [
      continuation({
        reasoningItems: [
          { ...validReasoning, encrypted_content: 42 },
        ],
      }),
      continuation({ reasoningItems: "not-an-array" }),
      continuation({ outputOrder: "not-an-array" }),
    ]
    for (const bad of malformed) {
      const error = await client.prepare(replayRequest(bad)).then(
        () => null,
        (failure) => failure,
      )
      expect(error).toMatchObject({
        code: "INVALID_ARGUMENT",
        legacyErrorEvent: true,
        modelFailure: {
          code: "INVALID_ARGUMENT",
          reason: "native-replay",
          validation: {
            route: "openai-responses",
            contract: "responses-v1",
            status: "invalid",
            issues: [{ rule: "native-replay", site: "native" }],
          },
        },
      })
      expect(error.message).toBe("Model request rejected locally: native-replay")
    }
    const streamed = await consume(client.stream(replayRequest(continuation({ reasoningItems: "not-an-array" }))))
    expect(streamed.events).toHaveLength(1)
    expect(streamed.events[0]).toMatchObject({
      type: "error",
      error: { code: "INVALID_ARGUMENT", message: "Model request rejected locally: native-replay" },
    })
    expect(calls).toHaveLength(0)
  })

  it("rejects accessor, inherited, non-enumerable, sparse and custom-prototype continuation data without invoking getters", async () => {
    const canary = "continuation-getter-canary-4d92"
    let getterCalls = 0
    const accessor = continuation()
    Object.defineProperty(accessor, "reasoningItems", {
      enumerable: true,
      get() {
        getterCalls++
        throw new Error(canary)
      },
    })
    const nestedAccessor = continuation({
      reasoningItems: [
        {
          id: "rs_prev",
          type: "reasoning",
          get encrypted_content() {
            getterCalls++
            throw new Error(canary)
          },
        },
      ],
    })
    const inherited = Object.create({ reasoningItems: [validReasoning] })
    Object.assign(inherited, { kind: "openai-responses" })
    const nonEnumerable = continuation()
    Object.defineProperty(nonEnumerable, "reasoningItems", {
      enumerable: false,
      value: [validReasoning],
    })
    const sparse = continuation({ reasoningItems: new Array(1) })
    const customPrototype = continuation({ reasoningItems: [Object.assign(Object.create({}), validReasoning)] })
    const symbolKey = continuation({ reasoningItems: [Object.assign({}, validReasoning, { [Symbol("x")]: 1 })] })
    const bad = [accessor, nestedAccessor, inherited, nonEnumerable, sparse, customPrototype, symbolKey]
    const calls = []
    const { client } = makeClient({}, textFrames(), calls)
    for (const providerContinuation of bad) {
      const error = await client.prepare(replayRequest(providerContinuation)).then(
        () => null,
        (failure) => failure,
      )
      expect(error).toMatchObject({
        code: "INVALID_ARGUMENT",
        modelFailure: { reason: "native-replay" },
      })
      assertNoSecret(error, canary)
      assertNoSecret(error.modelFailure, canary)
    }
    expect(getterCalls).toBe(0)
    expect(calls).toHaveLength(0)
  })

  it("forwards the ingress gate through waiting and retrying wrappers before snapshot", async () => {
    const canary = "wrapper-continuation-canary-7f1d"
    const accessor = continuation()
    Object.defineProperty(accessor, "reasoningItems", {
      enumerable: true,
      get() {
        throw new Error(canary)
      },
    })
    const calls = []
    const fetch = recordingFetch(textFrames(), calls)
    const raw = api.createOpenAIClient(baseConfig({ fetch }))
    const guarded = createWaitingGuard(raw, { firstResponseMs: 1000, progressMs: 1000 })
    const retried = createRetryingClient(
      guarded,
      resolveRetryPolicy({ mode: "normal", maxRetries: 1, backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } }),
    )
    for (const client of [raw, guarded, retried]) {
      expect(Object.getOwnPropertyDescriptor(client, "validateBeforeSnapshot")).toMatchObject({
        enumerable: false,
        configurable: false,
        writable: false,
      })
      const outcome = await consume(client.stream(replayRequest(accessor)))
      expect(outcome.events).toHaveLength(1)
      expect(outcome.events[0]).toMatchObject({
        type: "error",
        error: { code: "INVALID_ARGUMENT", message: "Model request rejected locally: native-replay" },
      })
      assertNoSecret(outcome.events[0], canary)
    }
    expect(calls).toHaveLength(0)
  })
})

describe("retry and waiting wrappers", () => {
  it("re-resolves Codex auth immediately before each retry attempt and confirms each rotated authEpoch", async () => {
    const calls = []
    const authCalls = []
    const confirmations = []
    const canary = "retry-provider-canary-3c9a"
    const tokens = ["codex-attempt-token-1", "codex-attempt-token-2"]
    const epochs = ["epoch-attempt-1", "epoch-attempt-2"]
    let fetchIndex = 0
    const fetch = async (url, init) => {
      const index = fetchIndex++
      calls.push({ headers: { ...init.headers }, body: JSON.parse(init.body), signal: init.signal })
      if (index === 0) {
        return new Response(
          JSON.stringify({ error: { code: "server_error", message: `busy ${canary}` } }),
          { status: 500, headers: { "content-type": "application/json" } },
        )
      }
      return new Response(sse(textFrames("retried-ok")), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    }
    const client = api.createOpenAIClient(
      subscriptionConfig({
        executionIdentity: identity("epoch-configured"),
        fetch,
        resolveCodexAuth: async (signal) => {
          const index = authCalls.length
          authCalls.push({ signal, at: calls.length })
          return {
            accessToken: tokens[index],
            accountId: "account-123",
            authEpoch: epochs[index],
          }
        },
      }),
    )
    const retrying = createRetryingClient(
      client,
      resolveRetryPolicy({
        mode: "normal",
        maxRetries: 1,
        backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      }),
    )
    expect(retrying.executionIdentity).toEqual(identity("epoch-configured"))
    expect(Object.getOwnPropertyDescriptor(retrying, "executionIdentity")).toMatchObject({
      enumerable: true,
    })
    const request = baseRequest({
      signal: new AbortController().signal,
      confirmExecution(confirmation) {
        confirmations.push(confirmation)
      },
    })
    const outcome = await consume(retrying.stream(request))
    expect(outcome.error).toBeUndefined()
    const types = outcome.events.map((event) => event.type)
    expect(types).toContain("retry")
    expect(types.filter((type) => type === "retry").length).toBeGreaterThanOrEqual(2)
    expect(outcome.events.at(-1)).toEqual({ type: "end" })
    expect(authCalls).toHaveLength(2)
    expect(calls).toHaveLength(2)
    expect(authCalls[0].at).toBe(0)
    expect(authCalls[1].at).toBe(1)
    expect(calls[0].headers.Authorization).toBe(`Bearer ${tokens[0]}`)
    expect(calls[1].headers.Authorization).toBe(`Bearer ${tokens[1]}`)
    expect(calls[0].headers["x-codex-turn-state"]).toBeUndefined()
    expect(calls[1].headers["x-codex-turn-state"]).toBeUndefined()
    expect(confirmations).toHaveLength(2)
    expect(confirmations.map((confirmation) => confirmation.identity.authEpoch)).toEqual(epochs)
    expect(confirmations.every((confirmation) => confirmation.identity.scope === "managed-subscription")).toBe(true)
    for (const event of outcome.events) {
      assertNoSecret(event, canary)
      assertNoSecret(event, tokens[0])
      assertNoSecret(event, tokens[1])
    }
    expect(authCalls.every((call) => call.signal instanceof AbortSignal)).toBe(true)
  })

  it("works through a waiting guard without injecting legacy observed branding", async () => {
    const calls = []
    const raw = api.createOpenAIClient(
      baseConfig({ fetch: recordingFetch(textFrames("guarded-ok"), calls) }),
    )
    const guarded = createWaitingGuard(raw, { firstResponseMs: 1000, progressMs: 1000 })
    const prepared = await guarded.prepare(baseRequest())
    const events = await Array.fromAsync(prepared.stream())
    expect(events.at(-1)).toEqual({ type: "end" })
    expect(events.filter((event) => event.type === "text/chunk").map((event) => event.text).join("")).toBe(
      "guarded-ok",
    )
    expect(calls).toHaveLength(1)
    expect(JSON.stringify(prepared)).not.toMatch(/owned|passive|terminalOwner/i)
  })
})
