import { createHash } from "node:crypto"
import type { ProviderConfigPromptCache } from "./types.ts"

/** Sourced numeric facts, separate from the request's generation preference. */
export type EvidenceOrigin =
  | "configured-model-row"
  | "profile-model"
  | "profile"
  | "catalog"
  | "adapter-default"
  | "explicit-route"
  | "explicit-request"

export interface NumericEvidence {
  readonly value: number
  readonly origin: EvidenceOrigin
  readonly sourceId: string
}

export interface ModelLimits {
  readonly contextTokens?: NumericEvidence
  readonly contextCeilingTokens?: NumericEvidence
  readonly inputTokens?: NumericEvidence
  readonly outputTokens?: NumericEvidence
  readonly bodyBytes?: NumericEvidence
}

export interface GenerationPolicy {
  readonly outputCap?: NumericEvidence
  readonly origin:
    | "explicit"
    | "configured"
    | "legacy-catalog-default"
    | "adapter-default"
    | "provider-managed"
    | "unspecified"
}

export type CapacityDomain = "shared-context" | "input-only"
export type UnknownReason =
  | "coupling-unverified"
  | "adapter-unavailable"
  | "metadata-missing"
  | "limit-unverified"
  | "measurement-unavailable"
  | "provider-default"
  | "not-applicable"
  | string

export type UnknownFact = { readonly kind: "unknown"; readonly reason: UnknownReason }
export type Sourced<T> =
  | { readonly kind: "known"; readonly value: T; readonly sourceId: string }
  | UnknownFact

export interface ContextBindingMetadata {
  version: 1
  providerId?: string
  modelId: string
  protocol: string
  contextWindow?: number
  maxOutputTokens?: number
  reasoningEffort?: string
  bindingConfigFingerprint?: string
  identityCoverage: "complete" | "partial"
}

export type RouteKind =
  | "openai-responses"
  | "openai-responses-subscription"
  | "openai-compatible"
  | "anthropic-messages"
  | "gemini"
  | "bedrock"

export interface RouteBudgetCapability {
  readonly version: 1
  readonly route: RouteKind
  readonly evidenceId: string
  readonly outputParameter: "required" | "optional" | "unsupported" | "unknown"
  readonly packetKind: "http-json-body" | "sdk-command-estimate"
}

export interface ModelBudgetBinding {
  readonly version: 1
  readonly metadata: Readonly<ContextBindingMetadata>
  readonly limits: ModelLimits
  readonly generation: GenerationPolicy
  readonly capability: RouteBudgetCapability
  readonly capacityDomain?: Sourced<CapacityDomain>
  readonly reasoningEffort?: import("./types.ts").ReasoningEffort
}

/** Adapter contract evidence, not a backend probe or final prepared output. */
export function describeRouteBudgetCapability(input: {
  protocol: Exclude<RouteKind, "openai-responses-subscription">
  codexSubscription?: boolean
}): RouteBudgetCapability {
  if (input.codexSubscription && input.protocol !== "openai-responses") {
    throw new Error("Codex subscription requires Responses protocol")
  }
  const route: RouteKind = input.codexSubscription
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

export const ANTHROPIC_MAX_TOKENS_FALLBACK = 128_000

export function validatePromptCacheConfig(
  value: unknown,
  path = "promptCache",
): asserts value is ProviderConfigPromptCache | undefined {
  if (value === undefined) return
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${path} must be an object`)
  }
  const config = value as Record<string, unknown>
  if (config.mode !== "off" && config.mode !== "automatic") {
    throw new Error(`${path}.mode must be "off" or "automatic"`)
  }
  if (config.retention !== undefined && config.retention !== "5m" && config.retention !== "1h") {
    throw new Error(`${path}.retention must be "5m" or "1h"`)
  }
  if (Object.keys(config).some((key) => key !== "mode" && key !== "retention")) {
    throw new Error(`${path} contains an unknown field`)
  }
}

export function canonicalFingerprintValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalFingerprintValue)
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalFingerprintValue(child)]),
    )
  }
  return value
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex")
}

export function bindingConfigFingerprint(value: unknown): string {
  return sha256Hex(JSON.stringify(canonicalFingerprintValue(value)))
}
