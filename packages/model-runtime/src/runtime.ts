import { randomUUID } from "node:crypto"
import type { ProviderConfigObservation, ProviderConfigSnapshot } from "@ih-neo/provider-config"
import { createRuntimeAuth } from "./auth.ts"
import { createBindingClient, snapshotModelData } from "./binding.ts"
import {
  PROTOCOL_CHOICES,
  REASONING_EFFORTS_BY_PROTOCOL,
  errorMessage,
  invalidState,
  normalizeReasoningEffort,
  selectModel,
} from "./choice.ts"
import { describeSelectionFromSnapshot } from "./metadata.ts"
import { bindingConfigFingerprint } from "./evidence.ts"
import { createMutations, type Serialize } from "./mutations.ts"
import {
  authRef,
  authValue,
  cloneModels,
  describeViewAuth,
  directoryRow,
  providerFromSnapshot,
  providersFromSnapshot,
  runtimeProfile,
} from "./profile.ts"
import type {
  BuildModelClient,
  CreateModelRuntimeOptions,
  ModelConfigStore,
  ModelDescriptor,
  ModelRequest,
  ModelResolutionState,
  ModelRuntime,
  ProviderProfile,
  ProviderRuntimeEntry,
  ProviderRuntimeAuth,
  ResolveModelInput,
  SettingsProviderProtocol,
} from "./types.ts"
import {
  DEFAULT_MODEL_RETRY_LIMIT,
  DEFAULT_MODEL_WAIT,
  assertProviderId,
  normalizeModelRetryLimit,
  normalizeModelWait,
  validateChatGptRoute,
} from "./validation.ts"

function validateOptions(options: CreateModelRuntimeOptions): void {
  if (!options || typeof options !== "object") {
    throw new TypeError("createModelRuntime requires an options object")
  }
  const store = options.configStore as Partial<ModelConfigStore> | undefined
  if (
    !store ||
    typeof store.readObserved !== "function" ||
    typeof store.setLlm !== "function"
  ) {
    throw new TypeError("createModelRuntime requires a configStore with readObserved and setLlm")
  }
  const credentials = options.credentials as
    | Partial<CreateModelRuntimeOptions["credentials"]>
    | undefined
  if (
    !credentials ||
    typeof credentials.describe !== "function" ||
    typeof credentials.resolve !== "function" ||
    typeof credentials.set !== "function" ||
    typeof credentials.unset !== "function"
  ) {
    throw new TypeError("createModelRuntime requires a credential store")
  }
  const registry = options.registry as
    | Partial<CreateModelRuntimeOptions["registry"]>
    | undefined
  if (
    !registry ||
    typeof registry.list !== "function" ||
    typeof registry.get !== "function"
  ) {
    throw new TypeError("createModelRuntime requires a protocol registry with list and get")
  }
}

const routeObjectIds = new WeakMap<object, number>()
let nextRouteObjectId = 1
function routeObjectId(value: object): number {
  let id = routeObjectIds.get(value)
  if (id === undefined) {
    id = nextRouteObjectId++
    routeObjectIds.set(value, id)
  }
  return id
}

function routeIdentityValue(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (typeof value === "function") return `fn:${routeObjectId(value)}`
  if (value === null || typeof value !== "object") return value
  const previous = seen.get(value)
  if (previous !== undefined) return previous
  if (Array.isArray(value)) {
    const copy: unknown[] = []
    seen.set(value, copy)
    for (const item of value) copy.push(routeIdentityValue(item, seen))
    return copy
  }
  const copy: Record<string, unknown> = {}
  seen.set(value, copy)
  for (const key of Object.keys(value).sort())
    copy[key] = routeIdentityValue((value as Record<string, unknown>)[key], seen)
  return copy
}

/** Destination-critical settings only: never wait/retry policy or secret-bearing raw objects. */
function routeIdentityOf(
  profile: ProviderProfile,
  modelId: string,
  declaredIdentity?: ProviderProfile["executionIdentity"],
): string {
  return bindingConfigFingerprint({
    modelId,
    name: profile.name,
    protocol: profile.protocol,
    baseUrl: profile.baseUrl,
    region: profile.region,
    profile: profile.profile,
    runtimeOptions:
      profile.runtimeOptions === undefined ? null : routeIdentityValue(profile.runtimeOptions),
    headers: profile.headers,
    inputModalities: profile.inputModalities,
    maxTokensField: profile.maxTokensField,
    usageInStream: profile.usageInStream,
    promptCache: profile.promptCache,
    ...(profile.nativeToolSearch !== undefined ? { nativeToolSearch: profile.nativeToolSearch } : {}),
    ...(profile.nativeProgrammatic !== undefined ? { nativeProgrammatic: profile.nativeProgrammatic } : {}),
    // API-key resolution generates a fresh random bindingLifetimeId/authEpoch
    // per resolve. Only a fixed identity declared by the route template is
    // part of the stable destination identity.
    executionIdentity: declaredIdentity ?? null,
    codexSubscription: profile.codexSubscription,
    catalog: profile.catalog,
    models: profile.models,
    defaultModel: profile.defaultModel,
  })
}

/** Pure injected model runtime: no process environment, filesystem or network access. */
export function createModelRuntime(options: CreateModelRuntimeOptions): ModelRuntime {
  validateOptions(options)
  const { configStore, credentials, registry } = options
  const resolvedBuildClient =
    options.buildClient ??
    (typeof registry.buildClient === "function"
      ? registry.buildClient.bind(registry)
      : undefined)
  if (typeof resolvedBuildClient !== "function") {
    throw new TypeError("createModelRuntime requires buildClient or registry.buildClient")
  }
  const buildClient: BuildModelClient = resolvedBuildClient
  const defaultWait = normalizeModelWait(options.modelWait ?? DEFAULT_MODEL_WAIT)
  const defaultLimit = normalizeModelRetryLimit(
    options.modelRetryLimit ?? DEFAULT_MODEL_RETRY_LIMIT,
  )
  const readWait = async () =>
    options.readModelWait
      ? normalizeModelWait(await options.readModelWait())
      : { ...defaultWait }
  const readLimit = async () =>
    options.readModelRetryLimit
      ? normalizeModelRetryLimit(await options.readModelRetryLimit())
      : defaultLimit
  const auth = createRuntimeAuth(options)
  const runtimeId = randomUUID()

  let mutationTail: Promise<void> = Promise.resolve()
  const serialize: Serialize = (work) => {
    const next = mutationTail.then(work, work)
    mutationTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const discovered = new Map<string, ModelDescriptor[]>()
  const invalidateDiscovery = (id: string) => {
    discovered.delete(id)
  }
  const mutations = createMutations({
    configStore,
    credentials,
    registry,
    serialize,
    invalidateDiscovery,
  })

  async function readSnapshot(): Promise<ProviderConfigSnapshot> {
    return (await configStore.readObserved()).snapshot
  }

  async function directory(): Promise<ProviderRuntimeEntry[]> {
    const snapshot = await readSnapshot()
    const selectedDefault = snapshot.canonicalLlm.defaultModel
    const videoAudio = snapshot.llm.videoAudio
    const rows: ProviderRuntimeEntry[] = []
    for (const view of providersFromSnapshot(snapshot, registry).values()) {
      const ref = authRef(view)
      const authInfo: ProviderRuntimeAuth =
        ref === undefined
          ? { configured: false, writable: true }
          : await describeViewAuth(auth, view)
      rows.push(directoryRow(view, authInfo, selectedDefault, videoAudio))
    }
    return rows
  }

  async function describeModelBindingMetadata(input: ResolveModelInput) {
    const snapshot = await readSnapshot()
    return describeSelectionFromSnapshot(snapshot, registry, input, defaultLimit)?.metadata
  }

  async function resolveModel(input: ResolveModelInput): Promise<ModelResolutionState> {
    const snapshot = await readSnapshot()
    const selection = selectModel(input, snapshot.llm.defaultModel)
    if ("state" in selection) return selection.state
    const { providerId, modelId } = selection
    const view = providerFromSnapshot(snapshot, providerId, registry)
    if (view === undefined) {
      return invalidState(`Unknown provider "${providerId}"`, providerId, modelId)
    }
    const reasoningEffort = normalizeReasoningEffort(selection.reasoningEffort)
    if (selection.reasoningEffort !== undefined && reasoningEffort === undefined) {
      return invalidState(
        `Invalid reasoning effort "${selection.reasoningEffort}"`,
        providerId,
        modelId,
      )
    }
    const initialWait = await readWait()
    const initialLimit = await readLimit()
    const described = describeSelectionFromSnapshot(snapshot, registry, input, initialLimit)
    try {
      validateChatGptRoute(
        view.user ?? {},
        selection.protocol ?? view.user?.models?.find((model) => model.id === modelId)?.protocol,
      )
    } catch (error) {
      return invalidState(errorMessage(error), providerId, modelId)
    }
    if (
      view.user?.oauthAccountId &&
      !view.models.some((model) => model.id === modelId)
    ) {
      return invalidState(
        "Codex subscription model is not in this account's current catalog. Refresh Coding Plans models.",
        providerId,
        modelId,
      )
    }
    const ref = authRef(view)
    if (ref === undefined) {
      return {
        status: "unconfigured",
        reason: `No API key configured for provider "${providerId}"`,
      }
    }
    let resolvedAuth
    try {
      resolvedAuth = await auth.resolve(ref, { providerId, purpose: "inference" })
    } catch (error) {
      return invalidState(
        `Failed to resolve authentication for provider "${providerId}": ${errorMessage(error)}`,
        providerId,
        modelId,
      )
    }
    if (resolvedAuth === undefined) {
      return {
        status: "unconfigured",
        reason: `No API key configured for provider "${providerId}"`,
      }
    }
    let apiKey: string | undefined
    if (resolvedAuth.kind === "ambient") {
      if (view.protocol !== "bedrock" || ref.kind !== "ambient") {
        return invalidState(
          `Ambient authentication is only supported for Bedrock provider "${providerId}"`,
          providerId,
          modelId,
        )
      }
    } else {
      apiKey = authValue(resolvedAuth)
      if (apiKey === undefined) {
        return {
          status: "unconfigured",
          reason: `No usable credential configured for provider "${providerId}"`,
        }
      }
    }
    const userModel = view.user?.models?.find((model) => model.id === modelId)
    const listedModel = view.models.find((model) => model.id === modelId)
    const modelModalities =
      userModel?.inputModalities ??
      listedModel?.inputModalities ??
      (listedModel ? view.inputModalities : undefined)
    const sourceProfile = described
      ? { ...described.profile, ...(apiKey !== undefined ? { apiKey } : {}) }
      : runtimeProfile(
          view,
          apiKey,
          modelModalities,
          selection.protocol ?? userModel?.protocol,
          initialLimit,
        )
    const profile = sourceProfile && snapshotModelData(sourceProfile)
    if (
      profile &&
      resolvedAuth.kind !== "ambient" &&
      (resolvedAuth.kind === "api-key" || resolvedAuth.authEpoch)
    ) {
      const authEpoch =
        resolvedAuth.kind === "api-key" ? randomUUID() : resolvedAuth.authEpoch!
      profile.executionIdentity = Object.freeze({
        version: 1,
        runtimeId,
        bindingLifetimeId: randomUUID(),
        authEpoch,
        scope: resolvedAuth.kind === "api-key" ? "binding-credential" : "managed-subscription",
        coldCompatible: false,
      })
    }
    if (profile && ref.kind === "oauth-account-ref" && options.codex) {
      profile.codexSubscription = true
      profile.baseUrl = "https://chatgpt.com/backend-api/codex"
      profile.resolveCodexAuth = (signal) => options.codex!.token(ref.accountId, signal)
    }
    if (profile === undefined) {
      return invalidState(
        `provider "${providerId}" declares no protocol, so "${modelId}" cannot be sent; set one with: i-harness provider set ${providerId} --protocol ${PROTOCOL_CHOICES}`,
        providerId,
        modelId,
      )
    }
    const budgetBinding = described?.budgetBinding
    const contextWindow = budgetBinding?.limits.contextTokens?.value
    const maxOutputTokens = budgetBinding?.generation.outputCap?.value
    const configuredSearch = profile.nativeToolSearch
    const listedSearchModel = Array.isArray(configuredSearch?.models) &&
      configuredSearch.models.every((value) => typeof value === "string" && value.length > 0) &&
      configuredSearch.models.includes(modelId)
    const nativeToolSearch =
      configuredSearch &&
      listedSearchModel &&
      profile.protocol === "openai-responses" &&
      !profile.codexSubscription &&
      (configuredSearch.mode === "hosted" || configuredSearch.mode === "client") &&
      (profile.baseUrl === undefined || /^https:\/\/api\.openai\.com(?:\/v1)?\/?$/.test(profile.baseUrl))
        ? Object.freeze({ mode: configuredSearch.mode })
        : configuredSearch &&
          listedSearchModel &&
          profile.protocol === "anthropic-messages" &&
          resolvedAuth.kind === "api-key" &&
          !profile.codexSubscription &&
          (configuredSearch.mode === "anthropic-server-regex" || configuredSearch.mode === "anthropic-server-bm25") &&
          /^https:\/\/api\.anthropic\.com\/?$/.test(profile.baseUrl ?? "https://api.anthropic.com")
          ? Object.freeze({ mode: configuredSearch.mode })
          : undefined
    const configuredProgrammatic = profile.nativeProgrammatic
    const listedProgrammaticModel =
      configuredProgrammatic &&
      Array.isArray(configuredProgrammatic.models) &&
      configuredProgrammatic.models.every((value) => typeof value === "string" && value.length > 0) &&
      configuredProgrammatic.models.includes(modelId)
    const nativeProgrammatic =
      listedProgrammaticModel && configuredProgrammatic.mode === "openai-hosted" &&
      profile.protocol === "openai-responses" && resolvedAuth.kind === "api-key" && !profile.codexSubscription &&
      (profile.baseUrl === undefined || /^https:\/\/api\.openai\.com(?:\/v1)?\/?$/.test(profile.baseUrl))
        ? Object.freeze({ mode: configuredProgrammatic.mode })
        : listedProgrammaticModel && configuredProgrammatic.mode === "anthropic-hosted-code-execution" &&
            profile.protocol === "anthropic-messages" && resolvedAuth.kind === "api-key" && !profile.codexSubscription &&
            /^https:\/\/api\.anthropic\.com\/?$/.test(profile.baseUrl ?? "https://api.anthropic.com")
          ? Object.freeze({ mode: configuredProgrammatic.mode })
          : undefined
    try {
      const client = await createBindingClient(
        { initialWait, initialLimit, readWait, readLimit },
        buildClient,
        profile,
        view,
        modelId,
      )
      if (nativeToolSearch)
        Object.defineProperty(client, "nativeToolSearch", {
          value: nativeToolSearch,
          enumerable: false,
          configurable: false,
          writable: false,
        })
      if (nativeProgrammatic)
        Object.defineProperty(client, "nativeProgrammatic", {
          value: nativeProgrammatic,
          enumerable: false,
          configurable: false,
          writable: false,
        })
      const binding = {
          ...(described
            ? { contextMetadata: described.metadata, budgetBinding: described.budgetBinding }
            : {}),
          client,
          providerId,
          modelId,
          label:
            view.displayName === "" || view.displayName === providerId
              ? `${providerId}:${modelId}`
              : `${view.displayName} · ${modelId}`,
          protocol: profile.protocol,
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          reasoningEfforts: [...REASONING_EFFORTS_BY_PROTOCOL[profile.protocol]],
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          ...(profile.inputModalities?.includes("image") ? { imageInput: true as const } : {}),
          ...(nativeToolSearch ? { nativeToolSearch } : {}),
          ...(nativeProgrammatic ? { nativeProgrammatic } : {}),
      }
      Object.defineProperty(binding, "routeIdentity", {
        value: routeIdentityOf(
          profile,
          modelId,
          resolvedAuth.kind === "ambient" ? view.template?.executionIdentity : undefined,
        ),
        enumerable: false,
        configurable: false,
        writable: false,
      })
      return {
        status: "ready",
        binding,
      }
    } catch (error) {
      return invalidState(
        `Failed to build model "${providerId}:${modelId}": ${errorMessage(error)}`,
        providerId,
        modelId,
      )
    }
  }

  async function probeRouteModels(
    snapshot: ProviderConfigSnapshot,
    id: string,
    probeOptions: { signal?: AbortSignal; protocol?: SettingsProviderProtocol },
  ): Promise<ModelDescriptor[]> {
    probeOptions.signal?.throwIfAborted()
    const view = providerFromSnapshot(snapshot, id, registry)
    if (view === undefined) throw new Error(`provider "${id}" is not configured`)
    if (view.user?.oauthAccountId) {
      validateChatGptRoute(view.user, probeOptions.protocol)
      if (!options.codex) throw new Error("Codex account service unavailable")
      if (typeof options.codex.models !== "function") {
        throw new Error(
          "Codex subscription model discovery is unavailable in this account service; refresh the linked Coding Plans catalog instead",
        )
      }
      const models = await options.codex.models(view.user.oauthAccountId)
      probeOptions.signal?.throwIfAborted()
      return models
    }
    if (view.protocol === "bedrock") {
      throw new Error(
        "Discovery is not available for this provider; add a model ID manually.",
      )
    }
    const ref = authRef(view)
    if (ref === undefined) throw new Error(`No API key configured for provider "${id}"`)
    const resolvedAuth = await auth.resolve(ref, {
      providerId: id,
      purpose: "discovery",
      ...(probeOptions.signal !== undefined ? { signal: probeOptions.signal } : {}),
    })
    const apiKey = authValue(resolvedAuth)
    if (apiKey === undefined) throw new Error(`No API key configured for provider "${id}"`)
    probeOptions.signal?.throwIfAborted()
    const probeProtocol = probeOptions.protocol ?? view.protocol
    if (probeProtocol === undefined) {
      throw new Error(
        `provider "${id}" declares no protocol, so its models cannot be discovered; set one with: i-harness provider set ${id} --protocol ${PROTOCOL_CHOICES}`,
      )
    }
    if (typeof registry.probeModels !== "function") {
      throw new Error(`No model probe available for provider "${id}"`)
    }
    const models = await registry.probeModels(id, {
      ...(probeOptions.signal !== undefined ? { signal: probeOptions.signal } : {}),
      ...(view.modelsURL !== undefined
        ? { modelsURL: view.modelsURL }
        : view.baseURL !== undefined
          ? { baseURL: view.baseURL }
          : {}),
      apiKey,
      protocol: probeProtocol,
      ...(view.headers !== undefined ? { headers: view.headers } : {}),
    })
    probeOptions.signal?.throwIfAborted()
    return cloneModels(models)
  }

  async function probeModels(
    id: string,
    probeOptions: { signal?: AbortSignal; protocol?: SettingsProviderProtocol } = {},
  ): Promise<ModelDescriptor[]> {
    assertProviderId(id)
    const snapshot = await readSnapshot()
    return probeRouteModels(snapshot, id, probeOptions)
  }

  async function discoverModels(
    id: string,
    discoveryOptions: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<ModelDescriptor[]> {
    assertProviderId(id)
    if (!discoveryOptions.force) {
      const cached = discovered.get(id)
      if (cached !== undefined) return cloneModels(cached)
    }
    const snapshot = await readSnapshot()
    const probed = await probeRouteModels(snapshot, id, discoveryOptions)
    discoveryOptions.signal?.throwIfAborted()
    if (probed.length === 0) {
      const latest = await readSnapshot()
      const current = cloneModels(providerFromSnapshot(latest, id, registry)?.models ?? [])
      discovered.set(id, cloneModels(current))
      return current
    }
    const merged = await mutations.addModelRows(id, probed)
    discovered.set(id, cloneModels(merged))
    return cloneModels(merged)
  }

  return {
    directory,
    resolveModel,
    describeModelBindingMetadata,
    upsertProvider: mutations.upsertProvider,
    createProvider: mutations.createProvider,
    patchProvider: mutations.patchProvider,
    removeProvider: mutations.removeProvider,
    setApiKey: mutations.setApiKey,
    clearApiKey: mutations.clearApiKey,
    probeModels,
    addModels: mutations.addModels,
    replaceSubscriptionModels: mutations.replaceSubscriptionModels,
    setModel: mutations.setModel,
    removeModel: mutations.removeModel,
    discoverModels,
    setDefaultModel: mutations.setDefaultModel,
    setVideoAudioModel: mutations.setVideoAudioModel,
  }
}

export type { ModelRequest }
