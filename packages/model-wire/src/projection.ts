import {
  encodedProjectionDigest,
  projectionFingerprint,
  semanticProjectionDigest,
  stringifyJsonData,
} from "./json.ts"

export type InputComponent =
  | "system"
  | "toolSchemas"
  | "visibleText"
  | "toolArguments"
  | "toolResults"
  | "replayedReasoning"
  | "opaqueContinuation"
  | "images"
  | "otherInput"
  | "framing"

export interface ComponentFacts {
  textUtf8Bytes: number
  structuredBytes: number
  binaryBytes: number
  imageCount: number
  blockCount: number
  heuristicTokens: number
}

export interface SemanticInputIdentityV2 {
  readonly version: 2
  readonly schema: "projected-input-v2"
  readonly pricingVersion: "projected-pricing-v2"
  readonly bindingId: string
  readonly shapeId: string
  readonly semanticId: string
}

export interface ProjectedInputFacts {
  version: 1
  protocol: string
  providerId?: string
  modelId: string
  expectedModelId?: string
  bindingFingerprint: string
  shapeFingerprint: string
  inputFingerprint: string
  readonly semanticIdentity?: SemanticInputIdentityV2
  /** Zero-based final message unit containing a locally unpriced block. */
  readonly lastUnpricedUnit?: number
  units: readonly {
    fingerprint: string
    role?: "user" | "assistant" | "tool"
    heuristicTokens: number
    readonly sourceAssistantOrdinal?: number
    readonly replayedReasoningTokens?: number
    readonly semanticId?: string
  }[]
  components: Readonly<Record<InputComponent, ComponentFacts>>
  coverage: "complete" | "neutral-only" | "incomplete"
  uncertainties: readonly string[]
  overriddenInputFields: readonly ("model" | "system" | "messages" | "tools")[]
}

export interface PayloadIdentityV2 {
  readonly version: 2
  readonly kind: "http-json-body" | "sdk-command-estimate"
  readonly id: string
}

export interface PreparedRequestMeasurement {
  readonly payloadIdentity?: PayloadIdentityV2
  projectionId: string
  input: ProjectedInputFacts
  output: {
    capSupport: "supported" | "unsupported" | "unknown"
    configuredCap?: number
    effectiveCap?: number
    minimumCap: number
    reasoningBudget?: number
    source: "request" | "route" | "adapter-default" | "provider-default"
  }
  packet: {
    sizeKind: "http-json-body" | "sdk-command-estimate" | "neutral-envelope-estimate"
    bodyBytes?: number
    sdkCommandBytesEstimate?: number
    inlineBinaryBytes: number
    cacheMetadataBytes: number
    signatureBytes: number
  }
}

export interface RouteBudgetCapability {
  readonly version: 1
  readonly route:
    | "openai-responses"
    | "openai-responses-subscription"
    | "openai-compatible"
    | "anthropic-messages"
    | "gemini"
    | "bedrock"
  readonly evidenceId: string
  readonly outputParameter: "required" | "optional" | "unsupported" | "unknown"
  readonly packetKind: "http-json-body" | "sdk-command-estimate"
}

export function describeRouteBudgetCapability(input: {
  protocol: Exclude<RouteBudgetCapability["route"], "openai-responses-subscription">
  codexSubscription?: boolean
}): RouteBudgetCapability {
  if (input.codexSubscription && input.protocol !== "openai-responses") {
    throw new Error("Codex subscription requires Responses protocol")
  }
  const route: RouteBudgetCapability["route"] = input.codexSubscription
    ? "openai-responses-subscription"
    : input.protocol
  return {
    version: 1,
    route,
    evidenceId: `adapter-budget-v1:${route}`,
    outputParameter: input.codexSubscription
      ? "unsupported"
      : route === "anthropic-messages"
        ? "required"
        : "optional",
    packetKind: route === "bedrock" ? "sdk-command-estimate" : "http-json-body",
  }
}

// Han, kana and Hangul ranges used by projected-pricing-v2, including
// supplementary ideographs. Preserve the established price for other scripts.
const isCjk = (codePoint: number): boolean =>
  (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
  (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
  (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
  (codePoint >= 0x20000 && codePoint <= 0x2fa1f)

/** Price one text block. The prepared projection already measured its bytes. */
export function estimateUtf8Text(
  text: string,
  asciiCharsPerToken: number,
  utf8Bytes = Buffer.byteLength(text),
): number {
  if (utf8Bytes === text.length) return Math.ceil(utf8Bytes / asciiCharsPerToken)
  let ascii = 0
  let cjkDiscount = 0
  for (let index = 0; index < text.length; index++) {
    const codePoint = text.codePointAt(index)!
    if (codePoint < 128) {
      ascii++
      continue
    }
    // A CJK code point costs one token instead of three or four UTF-8 bytes.
    if (isCjk(codePoint)) cjkDiscount += codePoint > 0xffff ? 3 : 2
    if (codePoint > 0xffff) index++
  }
  return Math.ceil(ascii / asciiCharsPerToken) + utf8Bytes - ascii - cjkDiscount
}

export function priceProjectedText(text: string): number {
  return estimateUtf8Text(text, 3)
}

export function priceProjectedBytes(text: string, utf8Bytes: number): number {
  return estimateUtf8Text(text, 3, utf8Bytes)
}

export function semanticInputIdentity(
  binding: unknown,
  shape: unknown,
  input: unknown,
  units: readonly { semanticId?: string }[],
): SemanticInputIdentityV2 {
  const bindingId = semanticProjectionDigest("binding", {
    adapterRevision: "effective-input-v2",
    binding,
  })
  const shapeId = semanticProjectionDigest("shape", {
    bindingId,
    nativeReplayPolicy: "adapter-projected-native-v1",
    shape,
  })
  const semanticId = semanticProjectionDigest("input", {
    bindingId,
    shapeId,
    units: units.map((unit) => unit.semanticId),
    input,
  })
  return {
    version: 2,
    schema: "projected-input-v2",
    pricingVersion: "projected-pricing-v2",
    bindingId,
    shapeId,
    semanticId,
  }
}

const categories: readonly InputComponent[] = [
  "system",
  "toolSchemas",
  "visibleText",
  "toolArguments",
  "toolResults",
  "replayedReasoning",
  "opaqueContinuation",
  "images",
  "otherInput",
  "framing",
]

/**
 * Pure Neo-owned projection counter ported from the legacy token-meter subset
 * needed by protocol adapters. It performs no I/O and keeps the same component
 * names, pricing version, heuristics and v2 semantic digest domain.
 */
export class ProjectionCounter {
  private readonly pricingVersion?: "projected-pricing-v2"
  private readonly assistantOrder?: "one-unit-per-assistant"

  constructor(
    pricingVersion?: "projected-pricing-v2",
    assistantOrder?: "one-unit-per-assistant",
  ) {
    this.pricingVersion = pricingVersion
    this.assistantOrder = assistantOrder
  }

  readonly components = Object.fromEntries(
    categories.map((key) => [
      key,
      { textUtf8Bytes: 0, structuredBytes: 0, binaryBytes: 0, imageCount: 0, blockCount: 0, heuristicTokens: 0 },
    ]),
  ) as Record<InputComponent, ComponentFacts>
  readonly uncertainties = new Set<string>()
  readonly units: {
    fingerprint: string
    role?: "user" | "assistant" | "tool"
    heuristicTokens: number
    sourceAssistantOrdinal?: number
    replayedReasoningTokens?: number
    semanticId?: string
  }[] = []
  inlineBinaryBytes = 0
  cacheMetadataBytes = 0
  signatureBytes = 0
  private unpricedBlocksInUnits = 0
  private lastUnpricedUnit?: number
  private nextAssistantOrdinal = 0

  private unpricedBlocks(): number {
    return this.components.images.blockCount + this.components.opaqueContinuation.blockCount
  }

  private total(): number {
    return categories.reduce((sum, key) => sum + this.components[key].heuristicTokens, 0)
  }

  text(category: InputComponent, value: unknown): void {
    if (value === undefined) return
    const text = typeof value === "string" ? value : (stringifyJsonData(value) ?? "")
    const facts = this.components[category]
    const bytes = Buffer.byteLength(text)
    facts.textUtf8Bytes += bytes
    facts.blockCount++
    facts.heuristicTokens += priceProjectedBytes(text, bytes) + 4
  }

  structured(category: InputComponent, value: unknown): void {
    if (value === undefined) return
    const text = stringifyJsonData(value) ?? ""
    const facts = this.components[category]
    const bytes = Buffer.byteLength(text)
    facts.structuredBytes += bytes
    facts.blockCount++
    facts.heuristicTokens += priceProjectedBytes(text, bytes) + 4
  }

  opaque(value: unknown): void {
    const bytes =
      value instanceof Uint8Array
        ? value.byteLength
        : Buffer.byteLength(typeof value === "string" ? value : (stringifyJsonData(value) ?? ""))
    const facts = this.components.opaqueContinuation
    facts.binaryBytes += bytes
    facts.blockCount++
    facts.heuristicTokens += Math.ceil(bytes / 2) + 4
    this.uncertainties.add("opaque-continuation-token-cost")
  }

  image(value: unknown): void {
    const bytes =
      value instanceof Uint8Array
        ? value.byteLength
        : typeof value === "string"
          ? Buffer.byteLength(value, "base64")
          : 0
    const facts = this.components.images
    facts.binaryBytes += bytes
    facts.imageCount++
    facts.blockCount++
    facts.heuristicTokens += Math.max(2048, Math.ceil(bytes / 256))
    this.inlineBinaryBytes += bytes
    this.uncertainties.add("image-token-cost")
  }

  unit(
    value: unknown,
    role: "user" | "assistant" | "tool" | undefined,
    visit: () => void,
    sourceAssistantOrdinal?: number,
  ): void {
    if (this.assistantOrder && role === "assistant") sourceAssistantOrdinal = this.nextAssistantOrdinal++
    const replayBefore = this.components.replayedReasoning.heuristicTokens
    const start = this.total()
    const unpricedBefore = this.unpricedBlocks()
    this.components.framing.blockCount++
    this.components.framing.heuristicTokens += 12
    visit()
    const addedUnpriced = this.unpricedBlocks() - unpricedBefore
    if (addedUnpriced > 0) {
      this.unpricedBlocksInUnits += addedUnpriced
      this.lastUnpricedUnit = this.units.length
    }
    const semanticId = this.pricingVersion ? semanticProjectionDigest("unit", value) : undefined
    const replayedReasoningTokens = this.components.replayedReasoning.heuristicTokens - replayBefore
    this.units.push({
      fingerprint: semanticId ?? projectionFingerprint(value),
      ...(semanticId ? { semanticId } : {}),
      ...(role ? { role } : {}),
      heuristicTokens: this.total() - start,
      ...(sourceAssistantOrdinal !== undefined && replayedReasoningTokens > 0
        ? { sourceAssistantOrdinal, replayedReasoningTokens }
        : {}),
    })
  }

  /** Only invoke on protocol blocks, never schemas/tool argument objects. */
  metadata(value: Record<string, unknown>): void {
    for (const key of [
      "cache_control",
      "cachePoint",
      "prompt_cache_breakpoint",
      "prompt_cache_key",
      "prompt_cache_retention",
      "prompt_cache_options",
      "cachedContent",
    ])
      if (value[key] !== undefined)
        this.cacheMetadataBytes += Buffer.byteLength(stringifyJsonData(value[key])!)
    for (const key of ["signature", "thoughtSignature"])
      if (typeof value[key] === "string") {
        const bytes = Buffer.byteLength(value[key])
        this.signatureBytes += bytes
        // A signature is opaque bytes, but pricing it heuristically cannot hide
        // the rest of the request: keep the uncertainty, not the block.
        this.uncertainties.add("signature-token-cost")
        const facts = this.components.opaqueContinuation
        facts.textUtf8Bytes += bytes
        facts.blockCount++
        facts.heuristicTokens += Math.ceil(bytes / 2) + 4
      }
  }

  finish(
    identity: {
      protocol: string
      providerId?: string
      modelId: string
      expectedModelId?: string
    },
    input: unknown,
    shape: unknown,
    overrides: ProjectedInputFacts["overriddenInputFields"] = [],
    coverage: ProjectedInputFacts["coverage"] = "complete",
  ): ProjectedInputFacts {
    const semanticIdentity = this.pricingVersion
      ? semanticInputIdentity(identity, shape, input, this.units)
      : undefined
    const needsProviderPricing =
      this.uncertainties.has("image-token-cost") ||
      this.uncertainties.has("opaque-continuation-token-cost")
    return {
      version: 1,
      ...identity,
      bindingFingerprint: projectionFingerprint(identity),
      shapeFingerprint: semanticIdentity
        ? projectionFingerprint([
            "projection-compat-v2",
            semanticIdentity.shapeId,
            semanticIdentity.pricingVersion,
          ])
        : projectionFingerprint(shape),
      inputFingerprint: semanticIdentity?.semanticId ?? projectionFingerprint(input),
      ...(semanticIdentity ? { semanticIdentity } : {}),
      ...(semanticIdentity &&
      needsProviderPricing &&
      coverage === "complete" &&
      this.lastUnpricedUnit !== undefined &&
      this.unpricedBlocksInUnits === this.unpricedBlocks()
        ? { lastUnpricedUnit: this.lastUnpricedUnit }
        : {}),
      units: this.units,
      components: this.components,
      coverage,
      uncertainties: [...this.uncertainties],
      overriddenInputFields: overrides,
    }
  }
}
