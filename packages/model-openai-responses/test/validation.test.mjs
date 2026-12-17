import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-openai-responses"
import {
  assertNoSecret,
  baseConfig,
  baseRequest,
  makeClient,
  readTool,
  recordingFetch,
  streamClient,
  textFrames,
} from "./support.mjs"

const subscriptionAuth = async () => ({
  accessToken: "codex-access-synthetic",
  accountId: "account-123",
  authEpoch: "epoch-1",
})

function official(calls = [], overrides = {}) {
  return api.createOpenAIClient({
    ...baseConfig(),
    fetch: recordingFetch(textFrames(), calls),
    ...overrides,
  })
}

async function rejection(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error("expected rejection")
}

describe("final body validation and local rejection", () => {
  it("rejects model binding mismatches before transport", async () => {
    const calls = []
    const client = official(calls, { options: { model: "different-model" } })
    const error = await rejection(client.prepare(baseRequest()))
    expect(error).toMatchObject({
      code: "INVALID_ARGUMENT",
      legacyErrorEvent: true,
      modelFailure: {
        code: "INVALID_ARGUMENT",
        reason: "binding",
        validation: {
          route: "openai-responses",
          contract: "responses-v1",
          status: "invalid",
          issues: [{ rule: "binding", site: "model" }],
        },
      },
    })
    expect(error.message).toBe("Model request rejected locally: binding")
    expect(calls).toHaveLength(0)
  })

  it("enforces the official minimum output cap and route-specific caps", async () => {
    const officialClient = official()
    const short = await rejection(officialClient.prepare(baseRequest({ maxOutputTokens: 15 })))
    expect(short.modelFailure).toMatchObject({
      code: "INVALID_ARGUMENT",
      reason: "output-limit",
      validation: { issues: [{ rule: "output-range", site: "generation" }] },
    })
    expect(officialClient.prepare).toBeTypeOf("function")

    const customCalls = []
    const { client: customClient } = makeClient(
      { baseUrl: "https://gateway.example.test/v1" },
      textFrames(),
      customCalls,
    )
    const prepared = await customClient.prepare(baseRequest({ maxOutputTokens: 1 }))
    expect(prepared.measurement.output).toMatchObject({
      configuredCap: 1,
      effectiveCap: 1,
      minimumCap: 1,
      source: "request",
    })
    await Array.fromAsync(prepared.stream())
    expect(customCalls[0].body.max_output_tokens).toBe(1)

    const subscriptionCalls = []
    const subscription = api.createOpenAIClient({
      ...baseConfig(),
      apiKey: "",
      codexSubscription: true,
      resolveCodexAuth: subscriptionAuth,
      fetch: recordingFetch(textFrames(), subscriptionCalls),
    })
    const subscriptionPrepared = await subscription.prepare(
      baseRequest({ maxOutputTokens: 1 }),
    )
    expect(subscriptionPrepared.measurement.output).toMatchObject({
      capSupport: "unsupported",
      configuredCap: 1,
      effectiveCap: undefined,
      minimumCap: 1,
      source: "request",
    })
    const capped = subscriptionPrepared.withOutputCap(500)
    expect(capped.measurement.output).toMatchObject({
      configuredCap: 500,
      effectiveCap: undefined,
    })
    expect(capped.measurement.payloadIdentity).toEqual(
      subscriptionPrepared.measurement.payloadIdentity,
    )
    await Array.fromAsync(capped.stream())
    expect(subscriptionCalls[0].body.max_output_tokens).toBeUndefined()
  })

  it("rejects invalid tool output ordering and duplicate call identities", async () => {
    const orphan = official()
    const error = await rejection(
      orphan.prepare(
        baseRequest({
          messages: [{ role: "tool", toolCallId: "call_orphan", content: "result" }],
        }),
      ),
    )
    expect(error.modelFailure).toMatchObject({
      reason: "message-order",
      validation: { issues: [{ rule: "tool-group", site: "input" }] },
    })

    const duplicate = official()
    const repeated = await rejection(
      duplicate.prepare(
        baseRequest({
          messages: [
            { role: "user", content: "go" },
            {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "call_dup", name: "read", args: { path: "a" } }],
            },
            {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "call_dup", name: "read", args: { path: "b" } }],
            },
          ],
        }),
      ),
    )
    expect(repeated.modelFailure).toMatchObject({
      reason: "message-order",
      validation: { issues: expect.arrayContaining([{ rule: "tool-id", site: "input" }]) },
    })
    expect(repeated.modelFailure.validation.issues).toContainEqual({
      rule: "tool-group",
      site: "input",
    })
  })

  it("rejects malformed media and tool-choice parameters without echoing raw values", async () => {
    const canary = "sk-responses-canary-invalid-raw-value-7d1a"
    const media = official([], {
      options: {
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_image", image_url: "https://example.test/image.png", detail: canary }],
          },
        ],
      },
    })
    const mediaError = await rejection(media.prepare(baseRequest()))
    expect(mediaError.modelFailure).toMatchObject({
      code: "INVALID_ARGUMENT",
      reason: "schema",
      validation: { issues: expect.arrayContaining([{ rule: "parameter-type", site: "media" }]) },
    })
    assertNoSecret(mediaError, canary)
    assertNoSecret(mediaError.modelFailure, canary)
    expect(JSON.stringify(mediaError)).not.toContain(canary)
    expect(mediaError.message).toBe("Model request rejected locally: schema")

    const subscriptionCalls = []
    const subscription = api.createOpenAIClient({
      ...baseConfig(),
      apiKey: "",
      codexSubscription: true,
      resolveCodexAuth: subscriptionAuth,
      fetch: recordingFetch(textFrames(), subscriptionCalls),
      options: { tool_choice: { unknown: canary } },
    })
    const choiceError = await rejection(subscription.prepare(baseRequest({ tools: [readTool] })))
    expect(choiceError.modelFailure).toMatchObject({
      reason: "schema",
      validation: { issues: [{ rule: "shape", site: "tools" }] },
    })
    assertNoSecret(choiceError, canary)
    expect(subscriptionCalls).toHaveLength(0)
  })

  it("validates tool schemas as opaque but rejects malformed tool envelopes", async () => {
    const canary = "sk-responses-canary-tool-name-5e4c"
    const client = official([], {
      options: {
        tools: [
          {
            type: "function",
            name: canary,
            description: "invalid parameters type",
            parameters: "not-an-object",
          },
        ],
      },
    })
    const error = await rejection(client.prepare(baseRequest({ tools: [readTool] })))
    expect(error.modelFailure).toMatchObject({
      reason: "schema",
      validation: { issues: [{ rule: "shape", site: "tools" }] },
    })
    assertNoSecret(error, canary)
    assertNoSecret(error.modelFailure, canary)
  })
})

describe("native replay validation and coverage", () => {
  it("rejects native reasoning without a summary on non-DeepSeek routes", async () => {
    const calls = []
    const client = official(calls)
    const error = await rejection(
      client.prepare(
        baseRequest({
          messages: [
            { role: "user", content: "continue" },
            {
              role: "assistant",
              content: "prior",
              providerContinuation: {
                kind: "openai-responses",
                reasoningItems: [
                  {
                    id: "rs_bad",
                    type: "reasoning",
                    content: [{ type: "reasoning_text", text: "only plain content" }],
                    status: "completed",
                  },
                ],
                outputOrder: [
                  { kind: "reasoning", index: 0 },
                  { kind: "text", text: "prior" },
                ],
              },
            },
          ],
        }),
      ),
    )
    expect(error.modelFailure).toMatchObject({
      code: "INVALID_ARGUMENT",
      reason: "native-replay",
      validation: {
        status: "invalid",
        native: "unverified",
        issues: [{ rule: "native-replay", site: "native" }],
      },
    })
    expect(calls).toHaveLength(0)
  })

  it("accepts DeepSeek plain reasoning content with honest partial native coverage", async () => {
    const calls = []
    const client = api.createOpenAIClient({
      baseUrl: "https://api.deepseek.com",
      apiKey: "sk-synthetic-deepseek-replay",
      model: "deepseek-reasoner",
      providerId: "deepseek",
      fetch: recordingFetch(textFrames(), calls),
    })
    const prepared = await client.prepare(
      baseRequest({
        messages: [
          { role: "user", content: "continue" },
          {
            role: "assistant",
            content: "prior",
            providerContinuation: {
              kind: "openai-responses",
              model: "deepseek-reasoner",
              providerId: "deepseek",
              reasoningItems: [
                {
                  id: "rs_ds",
                  type: "reasoning",
                  content: [{ type: "reasoning_text", text: "deep seek thought" }],
                  status: "completed",
                },
              ],
              outputOrder: [
                { kind: "reasoning", index: 0 },
                { kind: "text", text: "prior" },
              ],
            },
          },
        ],
        reasoningEffort: "high",
      }),
    )
    expect(prepared.validation).toMatchObject({
      route: "openai-responses",
      contract: "responses-v1",
      status: "partial",
      coverage: "final-protocol",
      native: "unverified",
      gaps: expect.arrayContaining(["native-origin-unknown", "limit-unverified"]),
    })
    await Array.fromAsync(prepared.stream())
    expect(calls[0].body.input).toContainEqual(
      expect.objectContaining({
        type: "reasoning",
        content: [{ type: "reasoning_text", text: "deep seek thought" }],
      }),
    )
    expect(calls[0].body.reasoning).toEqual({ effort: "high" })
  })

  it("reports native reasoning as unverified without claiming a producer witness", async () => {
    const calls = []
    const client = official(calls)
    const prepared = await client.prepare(
      baseRequest({
        messages: [
          { role: "user", content: "continue" },
          {
            role: "assistant",
            content: "prior",
            providerContinuation: {
              kind: "openai-responses",
              model: "gpt-5.2",
              providerId: "route",
              reasoningItems: [
                {
                  id: "rs_1",
                  type: "reasoning",
                  summary: [{ type: "summary_text", text: "thought" }],
                  encrypted_content: "enc-content",
                  status: "completed",
                },
              ],
              outputOrder: [
                { kind: "reasoning", index: 0 },
                { kind: "text", text: "prior" },
              ],
            },
          },
        ],
      }),
    )
    expect(prepared.validation).toMatchObject({
      status: "partial",
      native: "unverified",
      gaps: ["native-origin-unknown"],
    })
    expect(prepared.validation.gaps).not.toContain("legacy-tool-ownership")
    expect(prepared.validation.gaps).not.toContain("protocol-contract-unavailable")
  })
})

describe("prepared text output observation", () => {
  it("blocks structured output and forced tools while reporting ordinary text as allowed", async () => {
    const cases = [
      [{ options: { text: { format: { type: "json_schema", name: "x", schema: {} } } } }, { status: "blocked", reason: "structured-output" }],
      [{ options: { tool_choice: "required" } }, { status: "blocked", reason: "forced-tool" }],
      [{ options: { tool_choice: { type: "allowed_tools", mode: "required", tools: [] } } }, { status: "blocked", reason: "forced-tool" }],
      [{ options: { text: { format: { type: "text" }, verbosity: "extreme" } } }, { status: "unknown", reason: "unsupported-output-options" }],
      [{}, { status: "allowed", reason: "ordinary-text" }],
    ]
    for (const [overrides, expected] of cases) {
      const calls = []
      const { client } = makeClient(overrides, textFrames(), calls)
      const prepared = await client.prepare(baseRequest({ tools: [readTool] }))
      expect(prepared.textOutput).toEqual(expected)
      await Array.fromAsync(prepared.stream())
      expect(calls).toHaveLength(1)
    }
  })
})
