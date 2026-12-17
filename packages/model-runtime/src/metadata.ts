import {
  ANTHROPIC_MAX_TOKENS_FALLBACK,
  bindingConfigFingerprint,
  describeRouteBudgetCapability,
  type CapacityDomain,
  type ContextBindingMetadata,
  type GenerationPolicy,
  type ModelBudgetBinding,
  type ModelLimits,
  type RouteBudgetCapability,
  type Sourced,
} from "./evidence.ts"
import { resolveEffectiveModelContextEvidence } from "./catalog.ts"
import { normalizeReasoningEffort, selectModel, type SelectModelInput } from "./choice.ts"
import {
  providerFromSnapshot,
  runtimeProfile,
  type ProviderView,
} from "./profile.ts"
import type { ProviderConfigSnapshot } from "@ih-neo/provider-config"
import type {
  ProtocolRegistry,
  ReasoningEffort,
} from "./types.ts"
import type { ProviderConfigDefaultModel } from "./types.ts"

const KNOWN_PROFILE_KEYS = new Set([
  "name",
  "displayName",
  "protocol",
  "baseUrl",
  "apiKey",
  "apiKeyEnv",
  "headers",
  "retryPolicy",
  "modelWait",
  "resolveCodexAuth",
  "codexSubscription",
  "models",
  "defaultModel",
  "catalog",
  "inputModalities",
  "maxTokensField",
  "usageInStream",
  "promptCache",
  "contextWindow",
  "maxContextWindow",
  "modelContexts",
])

export interface DescribedSelection {
  selection: { providerId: string; modelId: string; protocol?: import("./types.ts").SettingsProviderProtocol; reasoningEffort?: string }
  view: ProviderView
  profile: import("./types.ts").ProviderProfile
  metadata: ContextBindingMetadata
  budgetBinding: ModelBudgetBinding
}

/** Effective profile/context fold used by execution, with no auth/client/UI work. */
export function describeSelectionFromSnapshot(
  snapshot: ProviderConfigSnapshot,
  registry: ProtocolRegistry,
  input: SelectModelInput,
  modelRetryLimit = 5,
): DescribedSelection | undefined {
  const selection = selectModel(input, snapshot.llm.defaultModel)
  if ("state" in selection) return undefined
  const view = providerFromSnapshot(snapshot, selection.providerId, registry)
  if (!view) return undefined
  const userModel = view.user?.models?.find((row) => row.id === selection.modelId)
  const listed = view.models.find((row) => row.id === selection.modelId)
  const modalities =
    userModel?.inputModalities ??
    listed?.inputModalities ??
    (listed ? view.inputModalities : undefined)
  const profile = runtimeProfile(
    view,
    undefined,
    modalities,
    selection.protocol ?? userModel?.protocol,
    modelRetryLimit,
  )
  if (!profile) return undefined
  if (view.user?.oauthAccountId) {
    profile.codexSubscription = true
    profile.baseUrl = "https://chatgpt.com/backend-api/codex"
  }
  if (profile.codexSubscription && profile.protocol !== "openai-responses") return undefined
  const effective = resolveEffectiveModelContextEvidence({
    profile,
    modelId: selection.modelId,
    ...(userModel ? { userModel } : {}),
  })
  const limits = effective?.limits ?? {}
  const generation: GenerationPolicy = effective?.generation.outputCap
    ? effective.generation
    : profile.protocol === "anthropic-messages"
      ? {
          origin: "adapter-default",
          outputCap: {
            value: ANTHROPIC_MAX_TOKENS_FALLBACK,
            origin: "adapter-default",
            sourceId: "anthropic-fallback-v1",
          },
        }
      : { origin: profile.codexSubscription ? "provider-managed" : "unspecified" }
  const capability = describeRouteBudgetCapability(profile)
  const contextWindow = limits.contextTokens?.value
  const maxOutputTokens = generation.outputCap?.value
  const reasoningEffort = normalizeReasoningEffort(selection.reasoningEffort)
  if (selection.reasoningEffort !== undefined && reasoningEffort === undefined) return undefined
  let partial = (!!view.headers && Object.keys(view.headers).length > 0) || !!view.user?.oauthAccountId
  let endpoint = profile.baseUrl
  if (endpoint) {
    try {
      const url = new URL(endpoint)
      if (url.username || url.password || url.search || url.hash) {
        partial = true
        endpoint = undefined
      }
    } catch {
      partial = true
      endpoint = undefined
    }
  }
  if (Object.keys(profile).some((key) => !KNOWN_PROFILE_KEYS.has(key))) partial = true
  const content = {
    schema: 1,
    provider: selection.providerId,
    model: selection.modelId,
    protocol: profile.codexSubscription ? "openai-responses-subscription" : profile.protocol,
    endpoint,
    catalog: profile.catalog,
    contextWindow,
    maxOutputTokens,
    reasoningEffort,
    inputModalities: profile.inputModalities,
    maxTokensField: profile.maxTokensField,
    usageInStream: profile.usageInStream,
    promptCache: profile.promptCache,
    limits,
    generation,
    capability,
  }
  const metadata: ContextBindingMetadata = {
    version: 1,
    providerId: selection.providerId,
    modelId: selection.modelId,
    protocol: content.protocol,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    identityCoverage: partial ? "partial" : "complete",
    ...(partial ? {} : { bindingConfigFingerprint: bindingConfigFingerprint(content) }),
  }
  const budgetBinding: ModelBudgetBinding = {
    version: 1,
    metadata,
    limits,
    generation,
    capability,
    capacityDomain: { kind: "unknown", reason: "coupling-unverified" },
    ...(reasoningEffort ? { reasoningEffort } : {}),
  }
  return { selection, view, profile, metadata, budgetBinding }
}

/** Select without mutating; used by resolveModel after its own fresh read. */
export function describeSelection(
  snapshot: ProviderConfigSnapshot,
  registry: ProtocolRegistry,
  input: SelectModelInput,
  modelRetryLimit = 5,
): DescribedSelection | undefined {
  return describeSelectionFromSnapshot(snapshot, registry, input, modelRetryLimit)
}

export type { RouteBudgetCapability, Sourced, CapacityDomain, ModelLimits, ReasoningEffort }
export type { ProviderConfigDefaultModel }
