import { PROVIDER_PROTOCOLS, type ProviderConfig, type ProviderNativeProgrammatic, type ProviderNativeToolSearch, type ProviderPromptCache } from "@ih-neo/provider-config"
import type {
  ModelConfigStore,
  ModelDescriptor,
  ProviderConfigModelInput,
  ProviderProfile,
  ProviderProtocol,
  ProviderRuntimeEntry,
  ProviderRuntimeAuth,
  ProtocolRegistry,
  SettingsProviderProtocol,
} from "./types.ts"
import type { ProviderAuthRef, ProviderAuthResolver } from "@ih-neo/credential-refs"
import type { ProviderConfigObservation, ProviderConfigSnapshot } from "@ih-neo/provider-config"

export interface ProviderView {
  id: string
  template?: ProviderProfile
  user?: ProviderConfig
  displayName: string
  protocol?: SettingsProviderProtocol
  baseURL?: string
  modelsURL?: string
  apiKeyEnv?: string
  catalog?: string
  headers?: Record<string, string>
  inputModalities?: ("text" | "image")[]
  maxTokensField?: "max_tokens" | "max_completion_tokens"
  usageInStream?: boolean
  promptCache?: ProviderPromptCache
  nativeToolSearch?: ProviderNativeToolSearch
  nativeProgrammatic?: ProviderNativeProgrammatic
  models: ModelDescriptor[]
  defaultModel?: string
}

export function mergeModels(
  base: readonly ModelDescriptor[],
  overrides: readonly ProviderConfigModelInput[],
): ModelDescriptor[] {
  const models = new Map<string, ModelDescriptor>()
  for (const model of base) models.set(model.id, { ...model })
  for (const model of overrides) {
    models.set(model.id, { ...models.get(model.id), ...model })
  }
  return [...models.values()]
}

export function mergeDiscoveredModels(
  manual: readonly ProviderConfigModelInput[],
  probe: readonly ModelDescriptor[],
): ProviderConfigModelInput[] {
  const models = new Map<string, ProviderConfigModelInput>()
  for (const model of manual) models.set(model.id, { ...model })
  for (const model of probe) {
    const existing = models.get(model.id)
    models.set(model.id, existing === undefined ? { ...model } : { ...model, ...existing })
  }
  return [...models.values()]
}

export function cloneModels(models: readonly ModelDescriptor[]): ModelDescriptor[] {
  return models.map((model) => ({
    ...model,
    ...(model.inputModalities !== undefined
      ? { inputModalities: [...model.inputModalities] }
      : {}),
  }))
}

export function cloneProviderConfig(config: ProviderConfig): ProviderConfig {
  return {
    ...config,
    ...(config.promptCache !== undefined ? { promptCache: { ...config.promptCache } } : {}),
    ...(config.nativeToolSearch !== undefined
      ? { nativeToolSearch: { mode: config.nativeToolSearch.mode, models: [...config.nativeToolSearch.models] } }
      : {}),
    ...(config.nativeProgrammatic !== undefined
      ? { nativeProgrammatic: { mode: config.nativeProgrammatic.mode, models: [...config.nativeProgrammatic.models] } }
      : {}),
    ...(config.models !== undefined
      ? {
          models: config.models.map((model) => ({
            ...model,
            ...(model.inputModalities !== undefined
              ? { inputModalities: [...model.inputModalities] }
              : {}),
          })),
        }
      : {}),
    ...(config.headers !== undefined ? { headers: { ...config.headers } } : {}),
    ...(config.inputModalities !== undefined
      ? { inputModalities: [...config.inputModalities] }
      : {}),
  }
}

export function cloneLlm(llm: ProviderConfigSnapshot["canonicalLlm"]): ProviderConfigSnapshot["canonicalLlm"] {
  return {
    providers: Object.fromEntries(
      Object.entries(llm.providers).map(([id, config]) => [id, cloneProviderConfig(config)]),
    ),
    defaultModel: { ...llm.defaultModel },
    ...(llm.videoAudio !== undefined ? { videoAudio: { ...llm.videoAudio } } : {}),
  }
}

function templateSettingsProtocol(
  template: ProviderProfile | undefined,
): SettingsProviderProtocol | undefined {
  if (template === undefined) return undefined
  return template.protocol === "openai-compatible" ? "openai-completions" : template.protocol
}

/** settings vocabulary -> adapter vocabulary */
export function adapterProtocol(protocol: SettingsProviderProtocol): ProviderProtocol {
  return protocol === "openai-completions" ? "openai-compatible" : protocol
}

/** adapter vocabulary -> settings vocabulary */
export function settingsProtocol(protocol: ProviderProtocol): SettingsProviderProtocol {
  return protocol === "openai-compatible" ? "openai-completions" : protocol
}

export function resolveProviderProtocol(
  _route: string,
  user?: ProviderConfig,
): SettingsProviderProtocol | undefined {
  const value = user?.protocol
  return value !== undefined && (PROVIDER_PROTOCOLS as readonly string[]).includes(value)
    ? value
    : undefined
}

export function providerView(
  id: string,
  template: ProviderProfile | undefined,
  user: ProviderConfig | undefined,
): ProviderView {
  const protocol =
    user?.protocol ?? templateSettingsProtocol(template) ?? resolveProviderProtocol(id, user)
  const models = mergeModels(
    template?.models?.map((modelId) => ({ id: modelId })) ?? [],
    user?.models ?? [],
  )
  return {
    id,
    ...(template !== undefined ? { template } : {}),
    ...(user !== undefined ? { user } : {}),
    displayName: user?.displayName ?? template?.displayName ?? id,
    ...(protocol !== undefined ? { protocol } : {}),
    ...(user?.baseURL !== undefined
      ? { baseURL: user.baseURL }
      : template?.baseUrl !== undefined
        ? { baseURL: template.baseUrl }
        : {}),
    ...(user?.modelsURL !== undefined ? { modelsURL: user.modelsURL } : {}),
    ...(user?.catalog !== undefined ? { catalog: user.catalog } : {}),
    ...(user?.apiKeyEnv !== undefined
      ? { apiKeyEnv: user.apiKeyEnv }
      : template?.apiKeyEnv !== undefined
        ? { apiKeyEnv: template.apiKeyEnv }
        : {}),
    ...(user?.headers !== undefined
      ? { headers: { ...user.headers } }
      : template?.headers !== undefined
        ? { headers: { ...template.headers } }
        : {}),
    ...(user?.inputModalities !== undefined
      ? { inputModalities: [...user.inputModalities] }
      : template?.inputModalities !== undefined
        ? { inputModalities: [...template.inputModalities] }
        : {}),
    ...(user?.maxTokensField !== undefined
      ? { maxTokensField: user.maxTokensField }
      : template?.maxTokensField !== undefined
        ? { maxTokensField: template.maxTokensField }
        : {}),
    ...(user?.usageInStream !== undefined
      ? { usageInStream: user.usageInStream }
      : template?.usageInStream !== undefined
        ? { usageInStream: template.usageInStream }
        : {}),
    ...(user?.promptCache !== undefined
      ? { promptCache: { ...user.promptCache } }
      : template?.promptCache !== undefined
        ? { promptCache: { ...template.promptCache } }
        : {}),
    ...(user?.nativeToolSearch !== undefined
      ? { nativeToolSearch: { mode: user.nativeToolSearch.mode, models: [...user.nativeToolSearch.models] } }
      : template?.nativeToolSearch !== undefined
        ? { nativeToolSearch: { mode: template.nativeToolSearch.mode, models: [...template.nativeToolSearch.models] } }
        : {}),
    ...(user?.nativeProgrammatic !== undefined
      ? { nativeProgrammatic: { mode: user.nativeProgrammatic.mode, models: [...user.nativeProgrammatic.models] } }
      : template?.nativeProgrammatic !== undefined
        ? { nativeProgrammatic: { mode: template.nativeProgrammatic.mode, models: [...template.nativeProgrammatic.models] } }
        : {}),
    models,
    ...(template?.defaultModel !== undefined ? { defaultModel: template.defaultModel } : {}),
  }
}

export function cardFamilyOf(view: ProviderView): string {
  return view.catalog ?? view.id
}

export function runtimeProfile(
  view: ProviderView,
  apiKey: string | undefined,
  modelModalities?: ("text" | "image")[],
  selectionProtocol?: SettingsProviderProtocol,
  modelRetryLimit = 5,
): ProviderProfile | undefined {
  const protocol = selectionProtocol ?? view.protocol
  if (protocol === undefined) return undefined
  const template: Partial<ProviderProfile> = { ...(view.template ?? {}) }
  delete template.apiKey
  delete template.inputModalities
  const modalities = modelModalities
  return {
    ...template,
    name: view.id,
    displayName: view.displayName,
    catalog: cardFamilyOf(view),
    protocol: adapterProtocol(protocol),
    retryPolicy: template.retryPolicy ?? { mode: "normal", maxRetries: modelRetryLimit },
    ...(view.baseURL !== undefined ? { baseUrl: view.baseURL } : {}),
    ...(view.apiKeyEnv !== undefined ? { apiKeyEnv: view.apiKeyEnv } : {}),
    ...(view.headers !== undefined ? { headers: { ...view.headers } } : {}),
    ...(modalities !== undefined ? { inputModalities: [...modalities] } : {}),
    ...(view.maxTokensField !== undefined ? { maxTokensField: view.maxTokensField } : {}),
    ...(view.usageInStream !== undefined ? { usageInStream: view.usageInStream } : {}),
    ...(view.promptCache !== undefined ? { promptCache: { ...view.promptCache } } : {}),
    ...(view.nativeToolSearch !== undefined
      ? { nativeToolSearch: { mode: view.nativeToolSearch.mode, models: [...view.nativeToolSearch.models] } }
      : {}),
    ...(view.nativeProgrammatic !== undefined
      ? { nativeProgrammatic: { mode: view.nativeProgrammatic.mode, models: [...view.nativeProgrammatic.models] } }
      : {}),
    models: view.models.map((model) => model.id),
    ...(apiKey !== undefined ? { apiKey } : {}),
  }
}

export async function readConfigSnapshot(
  store: ModelConfigStore,
): Promise<ProviderConfigObservation> {
  return store.readObserved()
}

export function providersFromSnapshot(
  snapshot: ProviderConfigSnapshot,
  registry: ProtocolRegistry,
): Map<string, ProviderView> {
  const userProviders = snapshot.llm.providers
  const views = new Map<string, ProviderView>()
  for (const template of registry.list()) {
    const user = userProviders[template.name]
    views.set(template.name, providerView(template.name, template, user))
  }
  for (const [id, user] of Object.entries(userProviders)) {
    if (!views.has(id)) views.set(id, providerView(id, undefined, user))
  }
  return views
}

export function providerFromSnapshot(
  snapshot: ProviderConfigSnapshot,
  id: string,
  registry: ProtocolRegistry,
): ProviderView | undefined {
  const user = snapshot.llm.providers[id]
  const template = registry.get(id)
  if (user === undefined && template === undefined) return undefined
  return providerView(id, template, user)
}

export function authRef(view: ProviderView): ProviderAuthRef | undefined {
  if (view.user?.oauthAccountId) {
    return { kind: "oauth-account-ref", accountId: view.user.oauthAccountId }
  }
  if (view.apiKeyEnv !== undefined) return { kind: "api-key-ref", ref: view.apiKeyEnv }
  if (view.protocol === "bedrock") return { kind: "ambient" }
  return undefined
}

export function authValue(
  auth:
    | { kind: "api-key"; value: string }
    | { kind: "bearer"; accessToken: string }
    | { kind: "ambient" }
    | undefined,
): string | undefined {
  if (auth?.kind === "api-key") return auth.value.trim() === "" ? undefined : auth.value
  if (auth?.kind === "bearer") return auth.accessToken.trim() === "" ? undefined : auth.accessToken
  return undefined
}

export async function describeViewAuth(
  auth: ProviderAuthResolver,
  view: ProviderView,
): Promise<ProviderRuntimeAuth> {
  const ref = authRef(view)
  if (ref === undefined) return { configured: false, writable: true }
  return { ...(await auth.describe(ref)) }
}

/** Directory projection builder, kept pure for reuse/testing. */
export function directoryRow(
  view: ProviderView,
  authInfo: ProviderRuntimeAuth,
  canonicalDefault: ProviderConfigSnapshot["canonicalLlm"]["defaultModel"],
  videoAudio: ProviderConfigSnapshot["llm"]["videoAudio"],
): ProviderRuntimeEntry {
  const models = cloneModels(view.models).map((model) => {
    const modalities = model.inputModalities ?? view.inputModalities
    return {
      ...model,
      ...(modalities !== undefined ? { inputModalities: [...modalities] } : {}),
      ...(view.user?.oauthProvider === "openai-codex"
        ? { protocol: "openai-responses" as const }
        : {}),
    }
  })
  return {
    id: view.id,
    displayName: view.displayName,
    ...(view.user?.oauthAccountId !== undefined
      ? { oauthAccountId: view.user.oauthAccountId }
      : {}),
    ...(view.user?.oauthProvider !== undefined ? { oauthProvider: view.user.oauthProvider } : {}),
    ...(view.baseURL !== undefined ? { baseURL: view.baseURL } : {}),
    ...(view.modelsURL !== undefined ? { modelsURL: view.modelsURL } : {}),
    ...(view.apiKeyEnv !== undefined ? { apiKeyEnv: view.apiKeyEnv } : {}),
    ...(view.protocol !== undefined ? { protocol: view.protocol } : {}),
    configured: view.user !== undefined,
    auth: { ...authInfo },
    models,
    ...(view.defaultModel !== undefined ? { defaultModel: view.defaultModel } : {}),
    ...(videoAudio?.provider === view.id ? { videoAudioModel: videoAudio.model } : {}),
    ...(canonicalDefault.provider === view.id && canonicalDefault.model
      ? {
          selectedDefaultModel: canonicalDefault.model,
          ...(canonicalDefault.reasoningEffort !== undefined
            ? { selectedDefaultReasoningEffort: canonicalDefault.reasoningEffort }
            : {}),
        }
      : {}),
    discovery: view.protocol === "bedrock" ? "manual-only" : "available",
    cardFamily: cardFamilyOf(view),
    ...(view.catalog !== undefined ? { catalog: view.catalog } : {}),
    ...(view.promptCache !== undefined ? { promptCache: { ...view.promptCache } } : {}),
    ...(view.nativeToolSearch !== undefined
      ? { nativeToolSearch: { mode: view.nativeToolSearch.mode, models: [...view.nativeToolSearch.models] } }
      : {}),
    ...(view.nativeProgrammatic !== undefined
      ? { nativeProgrammatic: { mode: view.nativeProgrammatic.mode, models: [...view.nativeProgrammatic.models] } }
      : {}),
  }
}
