import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-bedrock"
import { encodeSdkCommandData } from "@ih-neo/model-wire"
import {
  assertNoSecret,
  baseConfig,
  baseRequest,
  captureFull,
  makeClient,
  pngBase64,
  readTool,
  recordingRuntime,
} from "./support.mjs"

function digest(domain, value) {
  return createHash("sha256")
    .update(`i-harness:${domain}\0`)
    .update(encodeSdkCommandData(value))
    .digest("hex")
}

async function rejectedPrepare(config, request) {
  const { runtime, calls } = recordingRuntime()
  const client = api.createBedrockClient({ ...baseConfig(), ...config }, runtime)
  let failure
  try {
    await client.prepare(request)
  } catch (error) {
    failure = error
  }
  expect(failure).toBeInstanceOf(Error)
  expect(failure.code).toBe("INVALID_ARGUMENT")
  expect(calls).toEqual([])
  return failure
}

async function rejectedStream(config, request) {
  const { client, calls } = makeClient(config)
  const events = await Array.fromAsync(client.stream(request))
  expect(calls).toEqual([])
  expect(events).toHaveLength(1)
  expect(events[0].type).toBe("error")
  expect(events[0].error.code).toBe("INVALID_ARGUMENT")
  return events[0].error
}

describe("prepared validation, capabilities and text output", () => {
  it("reports real final-protocol evidence and text-output observation for custom routes", async () => {
    const { prepared } = await captureFull({}, baseRequest({ maxOutputTokens: 256, reasoningEffort: "high" }))
    expect(prepared.validation).toEqual({
      version: 1,
      route: "bedrock",
      contract: "bedrock-v1",
      status: "partial",
      coverage: "final-protocol",
      native: "absent",
      issues: [],
      gaps: ["limit-unverified", "extension-unchecked"],
      omittedIssueCount: 0,
    })
    expect(prepared.textOutput).toEqual({ status: "allowed", reason: "ordinary-text" })
    expect(prepared.measurement.output).toEqual({
      capSupport: "supported",
      configuredCap: 256,
      effectiveCap: 256,
      minimumCap: 1,
      reasoningBudget: undefined,
      source: "request",
    })
    expect(prepared.measurement.input.coverage).toBe("complete")
    expect(prepared.retryPolicy).toEqual({ mode: "off", maxRetries: 0 })
  })

  it("observes structured output and unknown extra options without inventing allowed status", async () => {
    const structured = await captureFull(
      { options: { output_config: { format: { type: "json_schema", schema: { type: "object" } } } } },
      baseRequest(),
    )
    expect(structured.prepared.textOutput).toEqual({
      status: "blocked",
      reason: "structured-output",
    })
    expect(structured.prepared.validation.status).toBe("partial")
    expect(structured.prepared.validation.gaps).toEqual(
      expect.arrayContaining(["limit-unverified", "extension-unchecked"]),
    )
    const unknown = await captureFull({ options: { custom_wire_flag: true } }, baseRequest())
    expect(unknown.prepared.textOutput).toEqual({
      status: "unknown",
      reason: "unsupported-output-options",
    })
    const allowedReasoning = await captureFull(
      { options: { output_config: { effort: "high" } } },
      baseRequest(),
    )
    expect(allowedReasoning.prepared.textOutput).toEqual({
      status: "allowed",
      reason: "ordinary-text",
    })
  })
})

describe("final protocol validation", () => {
  it("rejects invalid tool specs and output limits with bounded reasons", async () => {
    const badTool = await rejectedPrepare({}, baseRequest({ tools: [{ ...readTool, name: "bad name!" }] }))
    expect(badTool.modelFailure).toMatchObject({
      code: "INVALID_ARGUMENT",
      reason: "schema",
      validation: {
        route: "bedrock",
        status: "invalid",
        issues: [{ rule: "shape", site: "tools" }],
      },
    })
    const zeroCap = await rejectedPrepare({}, baseRequest({ maxOutputTokens: 0 }))
    expect(zeroCap.modelFailure).toMatchObject({
      code: "INVALID_ARGUMENT",
      reason: "output-limit",
      validation: { issues: [{ rule: "output-range", site: "generation" }] },
    })
    const fractional = await rejectedPrepare({}, baseRequest({ maxOutputTokens: 1.5 }))
    expect(fractional.modelFailure.reason).toBe("output-limit")
  })

  it("rejects invalid tool call ids, duplicate calls, missing results and unmatched results as message-order", async () => {
    const assistant = (toolCalls) => [
      { role: "user", content: "go" },
      { role: "assistant", content: "", toolCalls },
    ]
    const invalidId = await rejectedPrepare(
      {},
      baseRequest({
        messages: assistant([{ id: "bad id!", name: "read", args: {} }]),
      }),
    )
    expect(invalidId.modelFailure).toMatchObject({
      reason: "message-order",
      validation: { issues: expect.arrayContaining([{ rule: "tool-id", site: "messages" }]) },
    })
    const duplicate = await rejectedPrepare(
      {},
      baseRequest({
        messages: assistant([
          { id: "call_1", name: "read", args: {} },
          { id: "call_1", name: "read", args: {} },
        ]),
      }),
    )
    expect(duplicate.modelFailure.reason).toBe("message-order")
    const missingResult = await rejectedPrepare(
      {},
      baseRequest({
        messages: [
          ...assistant([{ id: "call_1", name: "read", args: {} }]),
          { role: "user", content: "never resolved" },
        ],
      }),
    )
    expect(missingResult.modelFailure).toMatchObject({
      reason: "message-order",
      validation: { issues: [{ rule: "tool-group", site: "messages" }] },
    })
    const unmatched = await rejectedPrepare(
      {},
      baseRequest({
        messages: [
          { role: "user", content: "go" },
          { role: "tool", toolCallId: "unknown", content: "nope" },
        ],
      }),
    )
    expect(unmatched.modelFailure).toMatchObject({
      reason: "message-order",
      validation: { issues: [{ rule: "tool-id", site: "messages" }] },
    })
    const resultOnAssistant = await rejectedPrepare(
      {},
      baseRequest({
        messages: [
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: "x",
            // This is not representable as a normal tool result through the
            // public message union, so an earlier user tool result is used.
          },
          { role: "tool", toolCallId: "call_1", content: "nope" },
        ],
      }),
    )
    expect(resultOnAssistant.modelFailure.reason).toBe("message-order")
  })

  it("rejects media limits above twenty images per message", async () => {
    const images = Array.from({ length: 21 }, () => ({
      type: "image",
      image: { mediaType: "image/png", dataBase64: pngBase64 },
    }))
    const failure = await rejectedPrepare(
      { inputModalities: ["text", "image"] },
      baseRequest({
        messages: [{ role: "user", content: [{ type: "text", text: "many" }, ...images] }],
      }),
    )
    expect(failure.modelFailure).toMatchObject({
      reason: "media-limit",
      validation: { issues: [{ rule: "media-limit", site: "media" }] },
    })
  })

  it("accepts protocol gaps and records extension evidence without failing", async () => {
    const { prepared } = await captureFull(
      { options: { temperature: 0.5, anthropic_beta: ["interleaved-thinking-2025-05-14"] } },
      baseRequest({
        tools: [readTool],
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_1", name: "read", args: { path: "a" } }],
          },
          { role: "tool", toolCallId: "call_1", content: "ok" },
        ],
      }),
    )
    expect(prepared.validation.status).toBe("partial")
    expect(prepared.validation.issues).toEqual([])
    expect(prepared.validation.gaps).toEqual(
      expect.arrayContaining(["limit-unverified", "extension-unchecked"]),
    )
  })

  it("fails closed on invalid native replay and never echoes witness or signature canaries", async () => {
    const canary = "sk-bedrock-canary-native-5e7c"
    const validShapeWitness = (overrides = {}) => ({
      version: 1,
      messagesPrefixId: digest("converse-messages-prefix-v1", undefined),
      inputSurfaceId: "1".repeat(64),
      callsId: digest("converse-calls-v1", []),
      callCount: 0,
      ...overrides,
    })
    const signedContinuation = (witness) => ({
      kind: "bedrock",
      model: "anthropic.claude-sonnet-4-6",
      providerId: "route",
      reasoningBlocks: [{ reasoningText: { text: "secret reasoning", signature: `sig-${canary}` } }],
      contentOrder: [
        { kind: "reasoning", index: 0 },
        { kind: "text", text: "Answer." },
      ],
      producerWitness: witness,
    })
    const replayRequest = (continuation) =>
      baseRequest({
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: "Answer.",
            providerContinuation: continuation,
          },
        ],
      })

    // Raw descriptor gate rejects a non-closed witness shape before snapshot.
    const accessorWitness = { ...validShapeWitness() }
    Object.defineProperty(accessorWitness, "callsId", {
      enumerable: true,
      get() {
        return canary
      },
    })
    const ingressFailure = await rejectedPrepare({}, replayRequest(signedContinuation(accessorWitness)))
    expect(ingressFailure.modelFailure).toMatchObject({
      reason: "native-replay",
      validation: {
        native: "incompatible",
        issues: [{ rule: "native-replay", site: "native" }],
      },
    })
    expect(ingressFailure.legacyErrorEvent).toBe(true)
    assertNoSecret(ingressFailure, canary)

    const wrongPrefix = await rejectedPrepare(
      {},
      replayRequest(
        signedContinuation(
          validShapeWitness({
            messagesPrefixId: "f".repeat(64),
            inputSurfaceId: digest("converse-input-surface-v1", {
              system: ["present", [{ text: "You are concise." }]],
              tools: ["absent"],
            }),
          }),
        ),
      ),
    )
    expect(wrongPrefix.modelFailure).toMatchObject({
      reason: "native-replay",
      validation: {
        native: "incompatible",
        issues: [{ rule: "native-replay", site: "native" }],
      },
    })
    assertNoSecret(wrongPrefix, canary)

    const wrongOrder = await rejectedPrepare(
      {},
      replayRequest({
        ...signedContinuation(validShapeWitness()),
        contentOrder: [{ kind: "text", text: "Answer." }],
      }),
    )
    expect(wrongOrder.modelFailure).toMatchObject({
      reason: "native-replay",
      validation: { native: "incompatible" },
    })

    const noWitness = await captureFull(
      {},
      replayRequest({
        kind: "bedrock",
        model: "anthropic.claude-sonnet-4-6",
        providerId: "route",
        reasoningBlocks: [{ reasoningText: { text: "secret reasoning", signature: `sig-${canary}` } }],
        contentOrder: [
          { kind: "reasoning", index: 0 },
          { kind: "text", text: "Answer." },
        ],
      }),
    )
    expect(noWitness.prepared.validation.native).toBe("unverified")
    expect(noWitness.prepared.validation.status).toBe("partial")
    expect(noWitness.prepared.validation.gaps).toEqual(
      expect.arrayContaining(["native-origin-unknown"]),
    )
  })

  it("revalidates output-cap derivatives and rejects invalid caps without mutating the original", async () => {
    const { prepared } = await captureFull(
      { model: "anthropic.claude-sonnet-4-5-20250929-v1:0" },
      baseRequest({ reasoningEffort: "high" }),
    )
    expect(prepared.measurement.output.effectiveCap).toBe(8192)
    const capped = prepared.withOutputCap(4096)
    expect(capped.measurement.output.effectiveCap).toBe(4096)
    expect(capped.measurement.output.reasoningBudget).toBe(4095)
    expect(prepared.measurement.output.effectiveCap).toBe(8192)
    expect(prepared.measurement.output.reasoningBudget).toBe(8191)
    expect(capped.measurement.payloadIdentity.id).not.toBe(prepared.measurement.payloadIdentity.id)
    for (const invalid of [0, -1, 1.5, 1024, Number.MAX_SAFE_INTEGER + 1]) {
      let failure
      try {
        prepared.withOutputCap(invalid)
      } catch (error) {
        failure = error
      }
      expect(failure).toMatchObject({
        code: "INVALID_ARGUMENT",
        modelFailure: {
          reason: "output-limit",
          validation: { issues: [{ rule: "output-range", site: "generation" }] },
        },
      })
    }
    const plain = await captureFull({}, baseRequest({ maxOutputTokens: 100 }))
    expect(() => plain.prepared.withOutputCap(0)).toThrow("Model request rejected locally: output-limit")
    expect(() => plain.prepared.withOutputCap(Number.NaN)).toThrow()
    expect(plain.prepared.validation.issues).toEqual([])
  })

  it("does not echo malformed raw values in validation errors", async () => {
    const secret = "sk-bedrock-canary-bad-tool-name-92aa"
    const failure = await rejectedPrepare(
      {},
      baseRequest({ tools: [{ name: `bad name:${secret}`, description: "x", inputSchema: {} }] }),
    )
    expect(failure.message).toBe("Model request rejected locally: schema")
    assertNoSecret(failure, secret)
  })
})
