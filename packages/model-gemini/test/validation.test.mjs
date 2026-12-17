import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-gemini"
import {
  assertNoSecret,
  baseConfig,
  baseRequest,
  captureRequest,
  directCapture,
  loadVectors,
  makePngBase64,
  pngBase64,
  readTool,
  recordingFetch,
  writeTool,
} from "./support.mjs"

const framesOk = [
  { candidates: [{ index: 0, content: { parts: [{ text: "ok" }] } }] },
  { candidates: [{ index: 0, finishReason: "STOP" }] },
]

function buildClient(config = {}) {
  const calls = []
  const client = api.createGeminiClient({
    ...baseConfig(),
    fetch: recordingFetch(framesOk, calls),
    ...config,
  })
  return { client, calls }
}

async function expectRejected(config, request, expectation) {
  const { client, calls } = buildClient(config)
  const error = await client.prepare(request).then(
    () => null,
    (failure) => failure,
  )
  expect(error).toMatchObject({
    code: "INVALID_ARGUMENT",
    legacyErrorEvent: true,
    message: `Model request rejected locally: ${expectation.reason}`,
    modelFailure: {
      code: "INVALID_ARGUMENT",
      reason: expectation.reason,
      validation: {
        version: 1,
        route: "gemini",
        contract: "gemini-v1",
        status: "invalid",
        coverage: "final-protocol",
        issues: expect.arrayContaining([
          { rule: expectation.rule, site: expectation.site },
        ]),
      },
    },
  })
  expect(error.modelFailure.validation.issues).toContainEqual({
    rule: expectation.rule,
    site: expectation.site,
  })
  if (expectation.native)
    expect(error.modelFailure.validation.native).toBe(expectation.native)
  const events = await Array.fromAsync(client.stream(request))
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({
    type: "error",
    error: {
      code: "INVALID_ARGUMENT",
      legacyErrorEvent: true,
      message: error.message,
      modelFailure: expect.objectContaining({ reason: expectation.reason }),
    },
  })
  expect(calls).toHaveLength(0)
  return { error, events }
}

describe("prepared validation, capabilities and text output", () => {
  it("reports real evidence and text-output observation for official and custom routes", async () => {
    const official = await captureRequest(
      { baseUrl: undefined, model: "gemini-3.8-flash" },
      baseRequest(),
    )
    expect(official.prepared.validation).toEqual({
      version: 1,
      route: "gemini",
      contract: "gemini-v1",
      status: "partial",
      coverage: "final-protocol",
      native: "absent",
      issues: [],
      gaps: ["limit-unverified"],
      omittedIssueCount: 0,
    })
    expect(official.prepared.textOutput).toEqual({
      status: "allowed",
      reason: "ordinary-text",
    })
    expect(official.prepared.measurement.payloadIdentity.id).toMatch(/^[a-f0-9]{64}$/)

    const unknown = await captureRequest(
      { options: { future_option: "value" } },
      baseRequest(),
    )
    expect(unknown.prepared.validation).toEqual({
      version: 1,
      route: "gemini",
      contract: "gemini-v1",
      status: "partial",
      coverage: "final-protocol",
      native: "absent",
      issues: [],
      gaps: ["limit-unverified", "extension-unchecked", "protocol-contract-unavailable"],
      omittedIssueCount: 0,
    })
    expect(unknown.prepared.textOutput).toEqual({
      status: "unknown",
      reason: "unsupported-output-options",
    })

    const structured = await captureRequest(
      {
        baseUrl: undefined,
        model: "gemini-3.8-flash",
        options: { generationConfig: { responseMimeType: "application/json" } },
      },
      baseRequest(),
    )
    expect(structured.prepared.textOutput).toEqual({
      status: "blocked",
      reason: "structured-output",
    })
    expect(structured.prepared.validation.issues).toEqual([])

    const schema = await captureRequest(
      {
        baseUrl: undefined,
        model: "gemini-3.8-flash",
        options: {
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: { type: "object" },
          },
        },
      },
      baseRequest(),
    )
    expect(schema.prepared.textOutput).toEqual({
      status: "blocked",
      reason: "structured-output",
    })
    expect(schema.prepared.validation.gaps).toContain("extension-unchecked")

    const forced = await captureRequest(
      {
        baseUrl: undefined,
        model: "gemini-3.8-flash",
        options: { toolConfig: { functionCallingConfig: { mode: "ANY" } } },
      },
      baseRequest(),
    )
    expect(forced.prepared.textOutput).toEqual({
      status: "blocked",
      reason: "forced-tool",
    })
    expect(forced.prepared.validation.issues).toEqual([])

    const numericForced = await captureRequest(
      {
        baseUrl: undefined,
        model: "gemini-3.8-flash",
        options: { toolConfig: { functionCallingConfig: { mode: 2 } } },
      },
      baseRequest(),
    )
    expect(numericForced.prepared.textOutput).toEqual({
      status: "blocked",
      reason: "forced-tool",
    })

    const auto = await captureRequest(
      {
        baseUrl: undefined,
        model: "gemini-3.8-flash",
        options: {
          toolConfig: {
            functionCallingConfig: { mode: "AUTO", allowedFunctionNames: ["read"] },
          },
        },
      },
      baseRequest(),
    )
    expect(auto.prepared.textOutput).toEqual({
      status: "allowed",
      reason: "ordinary-text",
    })
  })

  it("applies official capability rows without guessing custom gateway families", async () => {
    const missingSignatureRequest = {
      systemPrompt: "",
      tools: [readTool],
      messages: [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_1", name: "read", args: { path: "a" } }],
        },
        { role: "tool", toolCallId: "call_1", content: "ok" },
      ],
    }
    const { error } = await expectRejected(
      { baseUrl: undefined, model: "gemini-3.8-flash" },
      missingSignatureRequest,
      {
        reason: "native-replay",
        rule: "native-replay",
        site: "native",
      },
    )
    expect(error.modelFailure.validation.gaps).toContain("native-contract-unavailable")

    const custom = await captureRequest(
      { model: "gemini-3.8-flash" },
      missingSignatureRequest,
    )
    expect(custom.prepared.validation.issues).toEqual([])
    expect(custom.prepared.validation.native).toBe("absent")

    await expectRejected(
      {
        baseUrl: undefined,
        model: "gemini-4-argon",
        options: { generationConfig: { thinkingConfig: { thinkingLevel: "minimal" } } },
      },
      baseRequest(),
      { reason: "schema", rule: "parameter-conflict", site: "generation" },
    )
    await expectRejected(
      {
        baseUrl: undefined,
        model: "gemini-4-argon",
        options: {
          generationConfig: {
            thinkingConfig: { thinkingBudget: 100, thinkingLevel: "high" },
          },
        },
      },
      baseRequest(),
      { reason: "schema", rule: "parameter-conflict", site: "generation" },
    )
    const customThinking = await captureRequest(
      {
        model: "gemini-4-argon",
        options: {
          generationConfig: {
            thinkingConfig: { thinkingBudget: 100, thinkingLevel: "high" },
          },
        },
      },
      baseRequest(),
    )
    expect(customThinking.prepared.validation.issues).toEqual([])
  })
})

describe("final protocol validation", () => {
  it("rejects malformed generation, request, content and tool fields with bounded reasons", async () => {
    const cases = [
      {
        name: "zero output cap",
        config: { options: { generationConfig: { maxOutputTokens: 0 } } },
        reason: "output-limit",
        rule: "output-range",
        site: "generation",
      },
      {
        name: "temperature range",
        config: { options: { generationConfig: { temperature: 3 } } },
        reason: "schema",
        rule: "parameter-type",
        site: "generation",
      },
      {
        name: "too many stop sequences",
        config: {
          options: {
            generationConfig: { stopSequences: ["1", "2", "3", "4", "5", "6"] },
          },
        },
        reason: "schema",
        rule: "parameter-type",
        site: "generation",
      },
      {
        name: "schema plain mime conflict",
        config: {
          options: {
            generationConfig: {
              responseMimeType: "text/plain",
              responseSchema: { type: "object" },
            },
          },
        },
        reason: "schema",
        rule: "parameter-conflict",
        site: "generation",
      },
      {
        name: "thinking budget below -1",
        config: { options: { generationConfig: { thinkingConfig: { thinkingBudget: -2 } } } },
        reason: "schema",
        rule: "parameter-type",
        site: "generation",
      },
      {
        name: "unknown thinking level",
        config: {
          options: { generationConfig: { thinkingConfig: { thinkingLevel: "turbo" } } },
        },
        reason: "schema",
        rule: "parameter-type",
        site: "generation",
      },
      {
        name: "invalid int32 string",
        config: { options: { generationConfig: { maxOutputTokens: "not-int" } } },
        reason: "schema",
        rule: "parameter-type",
        site: "generation",
      },
      {
        name: "invalid safety settings",
        config: { options: { safetySettings: [1] } },
        reason: "schema",
        rule: "shape",
        site: "request",
      },
      {
        name: "invalid labels",
        config: { options: { labels: { env: 7 } } },
        reason: "schema",
        rule: "shape",
        site: "request",
      },
      {
        name: "invalid cached content",
        config: { options: { cachedContent: 5 } },
        reason: "schema",
        rule: "shape",
        site: "input",
      },
      {
        name: "invalid system instruction",
        config: { options: { systemInstruction: { parts: [{ text: 1 }] } } },
        reason: "schema",
        rule: "shape",
        site: "input",
      },
      {
        name: "model binding override",
        config: { options: { model: "other-model" } },
        reason: "binding",
        rule: "binding",
        site: "model",
      },
      {
        name: "continuation token unsupported",
        config: { options: { continuationToken: "token" } },
        reason: "unsupported-parameter",
        rule: "unsupported-parameter",
        site: "native",
      },
      {
        name: "invalid tools shape",
        config: { options: { tools: "bad" } },
        reason: "schema",
        rule: "shape",
        site: "tools",
      },
      {
        name: "conflicting tool schema fields",
        config: {
          options: {
            tools: [
              {
                functionDeclarations: [
                  {
                    name: "ok",
                    parameters: { type: "object" },
                    parametersJsonSchema: { type: "object" },
                  },
                ],
              },
            ],
          },
        },
        reason: "schema",
        rule: "parameter-conflict",
        site: "tools",
      },
      {
        name: "non-blocking tool behavior",
        config: {
          options: {
            tools: [{ functionDeclarations: [{ name: "ok", behavior: "NON_BLOCKING" }] }],
          },
        },
        reason: "unsupported-parameter",
        rule: "unsupported-parameter",
        site: "native",
      },
      {
        name: "invalid raw contents type",
        config: { options: { contents: "bad" } },
        reason: "schema",
        rule: "shape",
        site: "messages",
      },
      {
        name: "invalid raw content role",
        config: {
          options: { contents: [{ role: "system", parts: [{ text: "bad" }] }] },
        },
        reason: "schema",
        rule: "shape",
        site: "messages",
      },
      {
        name: "orphan function response",
        config: {
          options: {
            contents: [
              {
                role: "user",
                parts: [{ functionResponse: { id: "c1", name: "read", response: {} } }],
              },
            ],
          },
        },
        reason: "message-order",
        rule: "tool-id",
        site: "messages",
      },
      {
        name: "function call args not object",
        config: {
          options: {
            contents: [
              {
                role: "model",
                parts: [{ functionCall: { id: "call_1", name: "read", args: "bad" } }],
              },
            ],
          },
        },
        reason: "schema",
        rule: "shape",
        site: "messages",
      },
      {
        name: "invalid tool calling enum",
        config: {
          options: {
            toolConfig: { functionCallingConfig: { mode: "BOGUS" } },
          },
        },
        reason: "schema",
        rule: "parameter-type",
        site: "generation",
      },
    ]
    for (const item of cases) {
      const { error } = await expectRejected(item.config, baseRequest(), item)
      assertNoSecret(error, "sk-gemini-synthetic-test-key")
    }
  })

  it("accepts protocol gaps and records extension/uncertainty evidence without failing", async () => {
    const structuredUnknownMime = await captureRequest(
      {
        options: {
          generationConfig: { responseMimeType: "text/csv" },
        },
      },
      baseRequest(),
    )
    expect(structuredUnknownMime.prepared.validation.gaps).toContain("extension-unchecked")
    expect(structuredUnknownMime.prepared.textOutput).toEqual({
      status: "unknown",
      reason: "unsupported-output-options",
    })

    const remote = await directCapture(
      {
        options: {
          contents: [
            {
              role: "user",
              parts: [
                {
                  fileData: {
                    mimeType: "image/png",
                    fileUri: "gs://synthetic-bucket/image.png",
                  },
                },
              ],
            },
          ],
        },
      },
      baseRequest(),
      framesOk,
    )
    expect(remote.prepared.validation.issues).toEqual([])
    expect(remote.prepared.validation.gaps).toContain("remote-input-unavailable")
    expect(remote.prepared.measurement.input.coverage).toBe("incomplete")
    expect(remote.prepared.measurement.input.uncertainties).toEqual(
      expect.arrayContaining([
        "server-referenced-context-unavailable",
        "external-image-token-cost",
        "image-token-cost",
      ]),
    )
    expect(remote.prepared.measurement.input.overriddenInputFields).toContain("messages")

    const nonImageMedia = await directCapture(
      {
        options: {
          contents: [
            {
              role: "user",
              parts: [
                { inlineData: { mimeType: "application/pdf", data: "AA==" } },
              ],
            },
          ],
        },
      },
      baseRequest(),
      framesOk,
    )
    expect(nonImageMedia.prepared.validation.issues).toEqual([])
    expect(nonImageMedia.prepared.measurement.input.coverage).toBe("incomplete")
    expect(nonImageMedia.prepared.measurement.input.uncertainties).toContain(
      "inline-media-unpriced",
    )
    expect(nonImageMedia.prepared.measurement.input.overriddenInputFields).toContain(
      "messages",
    )
  })

  it("fails closed on invalid native replay and never echoes signature canaries", async () => {
    const signatureCanary = "sk-gemini-canary-native-signature-92ac"
    const droppedOpaque = {
      systemPrompt: "",
      tools: [],
      messages: [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: "",
          providerContinuation: {
            kind: "gemini",
            model: "gemini-3.8-flash",
            providerId: "other-route",
            callSignatures: [signatureCanary],
          },
        },
      ],
    }
    const { error } = await expectRejected({}, droppedOpaque, {
      reason: "native-replay",
      rule: "native-replay",
      site: "native",
      native: "incompatible",
    })
    expect(error.message).toBe("Model request rejected locally: native-replay")
    expect(error.cause).toBeUndefined()
    assertNoSecret(error, signatureCanary)
    assertNoSecret(error.modelFailure, signatureCanary)

    const preservedSource = {
      systemPrompt: "",
      tools: [],
      messages: [
        { role: "user", content: "q" },
        {
          role: "assistant",
          content: "hi",
          providerContinuation: {
            kind: "gemini",
            model: "gemini-3.8-flash",
            providerId: "route",
            callSignatures: [],
            textSignature: "sig-raw-text",
          },
        },
      ],
    }
    const normal = await directCapture(
      {
        baseUrl: undefined,
        model: "gemini-3.8-flash",
        providerId: "route",
      },
      preservedSource,
      framesOk,
    )
    expect(normal.prepared.validation.native).toBe("preserved")
    expect(normal.body.contents[1]).toEqual({
      role: "model",
      parts: [{ text: "hi", thoughtSignature: "sig-raw-text" }],
    })

    const rawOverride = await directCapture(
      {
        baseUrl: undefined,
        model: "gemini-3.8-flash",
        providerId: "route",
        options: {
          contents: [
            { role: "user", parts: [{ text: "q" }] },
            { role: "model", parts: [{ text: "hi", thoughtSignature: "sig-raw-text" }] },
          ],
        },
      },
      preservedSource,
      framesOk,
    )
    expect(rawOverride.prepared.validation.issues).toEqual([])
    expect(rawOverride.prepared.validation.native).toBe("unverified")
    expect(rawOverride.prepared.validation.gaps).toContain("native-origin-unknown")

    const rawUnknownSignature = await directCapture(
      {
        baseUrl: undefined,
        model: "gemini-3.8-flash",
        providerId: "route",
        options: {
          contents: [
            {
              role: "user",
              parts: [{ text: "q", thoughtSignature: "unrelated-signature" }],
            },
          ],
        },
      },
      preservedSource,
      framesOk,
    )
    expect(rawUnknownSignature.prepared.validation.issues).toEqual([])
    expect(rawUnknownSignature.prepared.validation.native).toBe("unverified")
  })

  it("rejects accessor, inherited and non-enumerable producer witnesses before snapshot", async () => {
    const witness = {
      version: 1,
      thinkingConfigId: "a".repeat(64),
      effortConfigId: "b".repeat(64),
      interleavedBeta: false,
      mode: "adaptive",
      interleaving: "disabled",
    }
    const makeRequest = (continuation) => ({
      systemPrompt: "S",
      tools: [],
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: "history", providerContinuation: continuation },
      ],
    })
    const variants = [
      {
        kind: "gemini",
        model: "gemini-3.8-flash",
        providerId: "route",
        callSignatures: [],
        get producerWitness() {
          return witness
        },
      },
      Object.assign(Object.create({ producerWitness: witness }), {
        kind: "gemini",
        model: "gemini-3.8-flash",
        providerId: "route",
        callSignatures: [],
      }),
      (() => {
        const value = {
          kind: "gemini",
          model: "gemini-3.8-flash",
          providerId: "route",
          callSignatures: [],
        }
        Object.defineProperty(value, "producerWitness", {
          value: witness,
          enumerable: false,
          writable: true,
          configurable: true,
        })
        return value
      })(),
      {
        kind: "gemini",
        model: "gemini-3.8-flash",
        providerId: "route",
        callSignatures: [],
        producerWitness: witness,
      },
    ]
    for (const continuation of variants) {
      await expectRejected({ baseUrl: undefined, model: "gemini-3.8-flash" }, makeRequest(continuation), {
        reason: "native-replay",
        rule: "native-replay",
        site: "native",
        native: "incompatible",
      })
    }
  })

  it("revalidates output-cap derivatives and rejects invalid caps without mutating the original", async () => {
    const vector = loadVectors().aliasGenerationCap.oracle
    const calls = []
    const client = api.createGeminiClient({
      ...vector.config,
      fetch: recordingFetch(loadVectors().aliasGenerationCap.response, calls),
    })
    const prepared = await client.prepare(vector.request)
    expect(prepared.measurement.output).toMatchObject({
      capSupport: "supported",
      configuredCap: 512,
      effectiveCap: 512,
      minimumCap: 1,
      reasoningBudget: 8192,
      source: "request",
    })
    for (const cap of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      let failure
      try {
        prepared.withOutputCap(cap)
      } catch (error) {
        failure = error
      }
      expect(failure).toMatchObject({
        code: "INVALID_ARGUMENT",
        legacyErrorEvent: true,
        message: "Model request rejected locally: output-limit",
        modelFailure: {
          code: "INVALID_ARGUMENT",
          reason: "output-limit",
          validation: {
            status: "invalid",
            issues: [{ rule: "output-range", site: "generation" }],
          },
        },
      })
    }
    const reset = prepared.withOutputCap(undefined)
    expect(reset.measurement.output).toMatchObject({
      capSupport: "supported",
      configuredCap: 900,
      effectiveCap: 900,
      minimumCap: 1,
      reasoningBudget: 8192,
      source: "route",
    })
    expect(reset.validation.issues).toEqual([])
    expect(prepared.measurement.output.effectiveCap).toBe(512)
    expect(prepared.measurement.payloadIdentity.id).not.toBe(
      reset.measurement.payloadIdentity.id,
    )
    expect(prepared.measurement.input.inputFingerprint).toBe(
      reset.measurement.input.inputFingerprint,
    )
  })

  it("does not echo malformed raw values in validation errors", async () => {
    const canary = "sk-gemini-canary-invalid-raw-value-48cf"
    const { error } = await expectRejected(
      {
        options: {
          generationConfig: {
            maxOutputTokens: `not-int-${canary}`,
            responseSchema: { type: canary },
          },
        },
      },
      baseRequest(),
      { reason: "schema", rule: "parameter-type", site: "generation" },
    )
    assertNoSecret(error, canary)
    assertNoSecret(error.modelFailure, canary)
    expect(JSON.stringify(error)).not.toContain(canary)
  })
})
