import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-anthropic"
import { encodedProjectionDigest } from "@ih-neo/model-wire"
import {
  assertNoSecret,
  baseRequest,
  captureRequest,
  directCapture,
  fixtureFrames,
  loadVectors,
  readTool,
  recordingFetch,
  sse,
} from "./support.mjs"

async function buildClient(config = {}, frames = [{ type: "message_stop" }]) {
  const calls = []
  const client = api.createAnthropicClient({
    apiKey: "sk-ant-synthetic-validation",
    model: "claude-sonnet-4-6",
    fetch: recordingFetch(frames, calls),
    ...config,
  })
  return { client, calls }
}

async function expectRejected(config, request, expectation) {
  const { client, calls } = await buildClient(config)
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
        route: "anthropic-messages",
        contract: "anthropic-v1",
        status: "invalid",
        coverage: "final-protocol",
        native: expectation.native ?? "absent",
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
  expect(events[0].error.modelFailure.validation.issues).toContainEqual({
    rule: expectation.rule,
    site: expectation.site,
  })
  expect(calls).toHaveLength(0)
  return { error, events }
}

describe("prepared validation and text output observation", () => {
  it("accepts ordinary input with real evidence and reports unchecked extensions", async () => {
    const unknown = await directCapture(
      { model: "claude-sonnet-4-6", options: { future_option: "value" } },
      baseRequest(),
    )
    expect(unknown.prepared.validation).toEqual({
      version: 1,
      route: "anthropic-messages",
      contract: "anthropic-v1",
      status: "partial",
      coverage: "final-protocol",
      native: "absent",
      issues: [],
      gaps: ["extension-unchecked", "limit-unverified"],
      omittedIssueCount: 0,
    })
    expect(unknown.prepared.textOutput).toEqual({
      status: "unknown",
      reason: "unsupported-output-options",
    })
    expect(unknown.prepared.measurement.payloadIdentity.id).toMatch(/^[a-f0-9]{64}$/)
    expect(unknown.prepared.measurement.packet.bodyBytes).toBe(
      Buffer.byteLength(unknown.serialized),
    )

    const structured = await directCapture(
      {
        model: "claude-sonnet-4-6",
        options: {
          output_config: { format: { type: "json_schema", schema: { type: "object" } } },
        },
      },
      baseRequest(),
    )
    expect(structured.prepared.textOutput).toEqual({
      status: "blocked",
      reason: "structured-output",
    })
    expect(structured.prepared.validation).toMatchObject({
      status: "partial",
      issues: [],
    })
    expect(structured.prepared.validation.gaps).toEqual(
      expect.arrayContaining(["extension-unchecked", "limit-unverified"]),
    )

    const forced = await directCapture(
      { model: "claude-sonnet-4-6", options: { tool_choice: { type: "any" } } },
      baseRequest(),
    )
    expect(forced.prepared.textOutput).toEqual({
      status: "blocked",
      reason: "forced-tool",
    })
    expect(forced.prepared.validation).toMatchObject({
      status: "partial",
      issues: [],
      gaps: ["limit-unverified"],
    })
    expect(forced.body.tool_choice).toEqual({ type: "any" })
  })

  it("records missing capability contracts for custom gateways and empty transcripts", async () => {
    const custom = await captureRequest(
      { model: "custom-model", options: { thinking: { type: "between_tools" } } },
      baseRequest(),
    )
    expect(custom.prepared.validation).toEqual({
      version: 1,
      route: "anthropic-messages",
      contract: "anthropic-v1",
      status: "partial",
      coverage: "final-protocol",
      native: "absent",
      issues: [],
      gaps: ["limit-unverified", "protocol-contract-unavailable"],
      omittedIssueCount: 0,
    })
    expect(custom.prepared.textOutput).toEqual({ status: "allowed", reason: "ordinary-text" })

    const empty = await directCapture(
      { model: "claude-sonnet-4-6" },
      baseRequest({ messages: [] }),
    )
    expect(empty.prepared.validation).toMatchObject({
      status: "partial",
      native: "absent",
      issues: [],
    })
    expect(empty.prepared.validation.gaps).toEqual(
      expect.arrayContaining(["limit-unverified", "protocol-contract-unavailable"]),
    )
    expect(empty.body.messages).toEqual([])
  })

  it("rejects grammar, ordering, tool and parameter defects through the real validator", async () => {
    const cases = [
      {
        name: "assistant tool call followed by prose",
        config: { model: "claude-sonnet-4-6" },
        request: baseRequest({
          tools: [readTool],
          messages: [
            { role: "user", content: "q" },
            {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "c1", name: "read", args: {} }],
            },
            { role: "user", content: "no result" },
          ],
        }),
        reason: "message-order",
        rule: "tool-group",
        site: "messages",
      },
      {
        name: "orphan tool result",
        config: { model: "claude-sonnet-4-6" },
        request: baseRequest({
          tools: [readTool],
          messages: [
            { role: "user", content: "q" },
            { role: "tool", toolCallId: "c1", content: "orphan" },
          ],
        }),
        reason: "message-order",
        rule: "tool-id",
        site: "messages",
      },
      {
        name: "duplicate tool call id",
        config: { model: "claude-sonnet-4-6" },
        request: baseRequest({
          tools: [readTool],
          messages: [
            { role: "user", content: "q" },
            {
              role: "assistant",
              content: "",
              toolCalls: [
                { id: "same", name: "read", args: {} },
                { id: "same", name: "read", args: {} },
              ],
            },
          ],
        }),
        reason: "message-order",
        rule: "tool-id",
        site: "messages",
      },
      {
        name: "invalid tool schema name",
        config: { model: "claude-sonnet-4-6" },
        request: baseRequest({
          tools: [{ name: "bad name", description: "", inputSchema: {} }],
        }),
        reason: "schema",
        rule: "shape",
        site: "tools",
      },
      {
        name: "invalid metadata user id",
        config: { model: "claude-sonnet-4-6", options: { metadata: { user_id: 7 } } },
        request: baseRequest(),
        reason: "schema",
        rule: "parameter-type",
        site: "request",
      },
      {
        name: "out of range temperature",
        config: { model: "claude-sonnet-4-6", options: { temperature: 2 } },
        request: baseRequest(),
        reason: "schema",
        rule: "parameter-type",
        site: "generation",
      },
      {
        name: "invalid stop sequences",
        config: { model: "claude-sonnet-4-6", options: { stop_sequences: [1] } },
        request: baseRequest(),
        reason: "schema",
        rule: "parameter-type",
        site: "generation",
      },
      {
        name: "invalid service tier",
        config: { model: "claude-sonnet-4-6", options: { service_tier: "fast" } },
        request: baseRequest(),
        reason: "schema",
        rule: "parameter-type",
        site: "request",
      },
      {
        name: "non object output config",
        config: { model: "claude-sonnet-4-6", options: { output_config: "bad" } },
        request: baseRequest(),
        reason: "schema",
        rule: "parameter-type",
        site: "generation",
      },
      {
        name: "named tool choice without name",
        config: { model: "claude-sonnet-4-6", options: { tool_choice: { type: "tool" } } },
        request: baseRequest(),
        reason: "schema",
        rule: "shape",
        site: "tools",
      },
      {
        name: "invalid cache control shape",
        config: {
          model: "claude-sonnet-4-6",
          options: { cache_control: { type: "wrong" } },
        },
        request: baseRequest(),
        reason: "schema",
        rule: "shape",
        site: "request",
      },
      {
        name: "non record thinking",
        config: { model: "claude-sonnet-4-6", options: { thinking: "adaptive" } },
        request: baseRequest(),
        reason: "schema",
        rule: "parameter-type",
        site: "generation",
      },
    ]
    for (const item of cases) {
      const { error } = await expectRejected(item.config, item.request, item)
      expect(error.modelFailure.validation.status, item.name).toBe("invalid")
    }
  })

  it("rejects thinking mode and effort conflicts against closed official capabilities", async () => {
    const cases = [
      {
        name: "enabled mode unsupported by family",
        config: {
          model: "claude-sonnet-5",
          options: { thinking: { type: "enabled", budget_tokens: 1024 } },
        },
        request: baseRequest(),
        reason: "schema",
        rule: "parameter-conflict",
        site: "generation",
      },
      {
        name: "adaptive mode with budget tokens",
        config: {
          model: "claude-sonnet-4-6",
          options: { thinking: { type: "adaptive", budget_tokens: 5 } },
        },
        request: baseRequest(),
        reason: "schema",
        rule: "parameter-conflict",
        site: "generation",
      },
      {
        name: "enabled budget below 1024",
        config: {
          model: "claude-sonnet-4-5",
          options: { thinking: { type: "enabled", budget_tokens: 512 } },
        },
        request: baseRequest(),
        reason: "schema",
        rule: "parameter-type",
        site: "generation",
      },
      {
        name: "enabled budget not below max tokens",
        config: {
          model: "claude-sonnet-4-5",
          options: {
            max_tokens: 2000,
            thinking: { type: "enabled", budget_tokens: 2000 },
          },
        },
        request: baseRequest(),
        reason: "schema",
        rule: "parameter-conflict",
        site: "generation",
      },
      {
        name: "limited disabled mode with xhigh effort",
        config: {
          model: "claude-opus-5",
          options: {
            thinking: { type: "disabled" },
            output_config: { effort: "xhigh" },
          },
        },
        request: baseRequest(),
        reason: "schema",
        rule: "parameter-conflict",
        site: "generation",
      },
      {
        name: "forced tool with non adaptive forced mode",
        config: {
          model: "claude-fable-5-1",
          options: { tool_choice: { type: "any" } },
        },
        request: baseRequest({ reasoningEffort: "low" }),
        reason: "schema",
        rule: "parameter-conflict",
        site: "tools",
      },
      {
        name: "manual thinking continuing a tool turn without a leading thinking block",
        config: {
          model: "claude-sonnet-4-5",
          options: {
            max_tokens: 4000,
            thinking: { type: "enabled", budget_tokens: 1024 },
          },
        },
        request: baseRequest({
          tools: [readTool],
          messages: [
            { role: "user", content: "q" },
            {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "c1", name: "read", args: {} }],
            },
            { role: "tool", toolCallId: "c1", content: "ok" },
          ],
        }),
        reason: "native-replay",
        rule: "native-replay",
        site: "native",
        native: "incompatible",
      },
    ]
    for (const item of cases) {
      await expectRejected(item.config, item.request, item)
    }
  })

  it("rejects malformed native witness ingress and witness mode changes with safe errors", async () => {
    const canary = "sk-ant-canary-witness-5d9a"
    const invalidWitness = await expectRejected(
      { model: "claude-sonnet-4-6", apiKey: canary },
      baseRequest({
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: "history",
            providerContinuation: {
              kind: "anthropic",
              model: "claude-sonnet-4-6",
              producerWitness: {
                version: 1,
                thinkingConfigId: "a".repeat(64),
                effortConfigId: "b".repeat(64),
                interleavedBeta: false,
                mode: "adaptive",
                interleaving: "disabled",
                extra: canary,
              },
            },
          },
        ],
      }),
      {
        reason: "native-replay",
        rule: "native-replay",
        site: "native",
        native: "incompatible",
      },
    )
    assertNoSecret(invalidWitness.error, canary)
    assertNoSecret(invalidWitness.events[0], canary)

    const vectors = loadVectors()
    const manual = vectors.manualReplay
    const request = JSON.parse(JSON.stringify(manual.request))
    request.reasoningEffort = "off"
    const mismatch = await expectRejected(manual.config, request, {
      reason: "native-replay",
      rule: "native-replay",
      site: "native",
      native: "incompatible",
    })
    expect(mismatch.error.modelFailure.validation.gaps).toEqual(
      expect.arrayContaining(["limit-unverified", "native-origin-unknown"]),
    )
  })

  it("does not echo raw request canaries in local validation errors", async () => {
    const canary = "sk-ant-canary-request-value-8f3b"
    const { error, events } = await expectRejected(
      {
        model: "claude-sonnet-4-6",
        apiKey: canary,
        options: { metadata: { user_id: { nested: [canary] } } },
      },
      baseRequest(),
      {
        reason: "schema",
        rule: "parameter-type",
        site: "request",
      },
    )
    assertNoSecret(error, canary)
    assertNoSecret(events[0], canary)
    assertNoSecret(error.modelFailure, canary)
  })

  it("rejects invalid output caps before transport and enforces managed thinking minimums", async () => {
    const { client, calls } = await buildClient({ model: "claude-sonnet-4-5" })
    const request = baseRequest({
      reasoningEffort: "medium",
      maxOutputTokens: 1024,
    })
    const thinkingFailure = await client.prepare(request).then(
      () => null,
      (error) => error,
    )
    expect(thinkingFailure).toMatchObject({
      code: "INVALID_ARGUMENT",
      legacyErrorEvent: true,
      message: "anthropic thinking requires max_tokens above 1024",
      modelFailure: {
        code: "INVALID_ARGUMENT",
        message: "anthropic thinking requires max_tokens above 1024",
        reason: "output-limit",
      },
    })
    expect(thinkingFailure.modelFailure.validation).toBeUndefined()
    const thinkingEvents = await Array.fromAsync(client.stream(request))
    expect(thinkingEvents).toHaveLength(1)
    expect(thinkingEvents[0]).toMatchObject({
      type: "error",
      error: {
        code: "INVALID_ARGUMENT",
        message: "anthropic thinking requires max_tokens above 1024",
        modelFailure: expect.objectContaining({ reason: "output-limit" }),
      },
    })
    expect(calls).toHaveLength(0)

    const zeroRequest = baseRequest({ maxOutputTokens: 0 })
    const zeroFailure = await client.prepare(zeroRequest).then(
      () => null,
      (error) => error,
    )
    expect(zeroFailure).toMatchObject({
      code: "INVALID_ARGUMENT",
      legacyErrorEvent: true,
      message: "Model request rejected locally: output-limit",
      modelFailure: expect.objectContaining({
        reason: "output-limit",
        validation: expect.objectContaining({
          status: "invalid",
          issues: [{ rule: "output-range", site: "generation" }],
        }),
      }),
    })
    const zeroEvents = await Array.fromAsync(client.stream(zeroRequest))
    expect(zeroEvents[0]).toMatchObject({
      type: "error",
      error: { code: "INVALID_ARGUMENT", modelFailure: expect.objectContaining({ reason: "output-limit" }) },
    })
    expect(calls).toHaveLength(0)

    const capture = await directCapture(
      { model: "claude-sonnet-4-5", options: { max_tokens: 4096 } },
      baseRequest({ reasoningEffort: "medium", maxOutputTokens: 4096 }),
    )
    expect(capture.prepared.measurement.output).toEqual({
      capSupport: "supported",
      configuredCap: 4096,
      effectiveCap: 4096,
      minimumCap: 1025,
      reasoningBudget: 4095,
      source: "request",
    })
    for (const cap of [1024, 0, -1, 1.5]) {
      expect(() => capture.prepared.withOutputCap(cap)).toThrow(
        expect.objectContaining({
          code: "INVALID_ARGUMENT",
          legacyErrorEvent: true,
          modelFailure: expect.objectContaining({
            reason: "output-limit",
            validation: expect.objectContaining({
              status: "invalid",
              issues: [{ rule: "output-range", site: "generation" }],
            }),
          }),
        }),
      )
    }
    const capped = capture.prepared.withOutputCap(1025)
    expect(capped.measurement.output).toEqual({
      capSupport: "supported",
      configuredCap: 1025,
      effectiveCap: 1025,
      minimumCap: 1025,
      reasoningBudget: 1024,
      source: "request",
    })
    expect(capped.validation).toMatchObject({ status: "partial", issues: [] })
    await Array.fromAsync(capped.stream())
    expect(capture.calls[1].body.max_tokens).toBe(1025)
    expect(capture.calls[1].body.thinking).toEqual({
      type: "enabled",
      budget_tokens: 1024,
    })
    expect(capped.measurement.packet.bodyBytes).toBe(
      Buffer.byteLength(capture.calls[1].serialized),
    )
    expect(capped.measurement.payloadIdentity.id).toBe(
      encodedProjectionDigest("http-json-body", capture.calls[1].serialized),
    )
    const reset = capture.prepared.withOutputCap(undefined)
    expect(reset.measurement.output).toEqual({
      capSupport: "supported",
      configuredCap: 4096,
      effectiveCap: 4096,
      minimumCap: 1025,
      reasoningBudget: 4095,
      source: "route",
    })
    await Array.fromAsync(reset.stream())
    expect(capture.calls[2].body.max_tokens).toBe(4096)
    expect(capture.calls[2].body.thinking).toEqual({
      type: "enabled",
      budget_tokens: 4095,
    })
  })

  it("falls back to visible order when continuation order metadata is stale", async () => {
    const vectors = loadVectors()
    const request = JSON.parse(JSON.stringify(vectors.manualReplay.request))
    request.reasoningEffort = "off"
    request.messages[1].providerContinuation.contentOrder = [
      { kind: "reasoning", index: 9 },
    ]
    const { body, prepared } = await directCapture(vectors.manualReplay.config, request)
    const assistant = body.messages[1]
    expect(assistant.content.map((block) => block.type)).toEqual([
      "text",
      "tool_use",
      "tool_use",
    ])
    expect(assistant.content).toEqual([
      { type: "text", text: "after tools" },
      {
        type: "tool_use",
        id: "toolu_a",
        name: "write",
        input: { path: "c.txt", value: 2 },
      },
      { type: "tool_use", id: "toolu_b", name: "read", input: { path: "d.txt" } },
    ])
    expect(prepared.validation).toMatchObject({
      status: "partial",
      native: "unverified",
      issues: [],
    })
  })
})
