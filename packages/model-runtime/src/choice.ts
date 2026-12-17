import type { ProviderProtocol, ReasoningEffort, SettingsProviderProtocol } from "./types.ts"
import type { ProviderConfigDefaultModel } from "./types.ts"
import type { ModelResolutionState } from "./types.ts"

export interface SelectedModel {
  providerId: string
  modelId: string
  protocol?: SettingsProviderProtocol
  reasoningEffort?: string
}

const REASONING_EFFORTS = new Set<ReasoningEffort>([
  "off",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
])

/** UI choices for each effective wire protocol. */
export const REASONING_EFFORTS_BY_PROTOCOL: Record<ProviderProtocol, readonly ReasoningEffort[]> = {
  "openai-responses": ["off", "low", "medium", "high", "xhigh", "max"],
  "openai-compatible": ["off", "low", "medium", "high", "xhigh", "max"],
  "anthropic-messages": ["off", "low", "medium", "high", "xhigh", "max"],
  gemini: ["off", "low", "medium", "high", "xhigh", "max"],
  bedrock: ["off", "low", "medium", "high", "xhigh", "max"],
}

/** Kept exact: the refusal names the settings protocol vocabulary. */
export const PROTOCOL_CHOICES =
  "<one of: openai-completions | openai-responses | anthropic-messages | gemini | bedrock>"

export interface SelectModelInput {
  sessionSelection?: {
    provider: string
    model: string
    protocol?: SettingsProviderProtocol
    reasoningEffort?: string
  }
  override?: string
}

export function selectModel(
  input: SelectModelInput,
  defaultModel: ProviderConfigDefaultModel,
): SelectedModel | { state: ModelResolutionState } {
  if (input.override !== undefined && input.override !== "") {
    const separator = input.override.indexOf(":")
    if (separator <= 0 || separator === input.override.length - 1) {
      return {
        state: {
          status: "invalid",
          reason: `Invalid model override "${input.override}"; expected provider:model`,
        },
      }
    }
    return {
      providerId: input.override.slice(0, separator),
      modelId: input.override.slice(separator + 1),
    }
  }
  if (input.sessionSelection !== undefined) {
    if (input.sessionSelection.provider === "" || input.sessionSelection.model === "") {
      return {
        state: { status: "invalid", reason: "Session model selection requires provider and model" },
      }
    }
    return {
      providerId: input.sessionSelection.provider,
      modelId: input.sessionSelection.model,
      ...(input.sessionSelection.protocol !== undefined
        ? { protocol: input.sessionSelection.protocol }
        : {}),
      ...(input.sessionSelection.reasoningEffort !== undefined
        ? { reasoningEffort: input.sessionSelection.reasoningEffort }
        : {}),
    }
  }
  if (defaultModel.provider === "" || defaultModel.model === "") {
    return { state: { status: "unconfigured", reason: "No model configured" } }
  }
  return {
    providerId: defaultModel.provider,
    modelId: defaultModel.model,
    ...(defaultModel.reasoningEffort !== undefined
      ? { reasoningEffort: defaultModel.reasoningEffort }
      : {}),
  }
}

export function invalidState(
  reason: string,
  providerId?: string,
  modelId?: string,
): ModelResolutionState {
  return {
    status: "invalid",
    reason,
    ...(providerId !== undefined ? { providerId } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
  }
}

export function normalizeReasoningEffort(value: string | undefined): ReasoningEffort | undefined {
  return value !== undefined && REASONING_EFFORTS.has(value as ReasoningEffort)
    ? (value as ReasoningEffort)
    : undefined
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
