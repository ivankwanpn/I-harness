import type { CredentialStore } from "@ih-neo/credential-refs"
import type {
  ProviderConfig,
  ProviderConfigLlm,
  ProviderConfigMutationOptions,
  ProviderConfigSnapshot,
} from "@ih-neo/provider-config"
import type {
  ModelConfigStore,
  ModelDescriptor,
  ModelFields,
  ProviderConfigDefaultModel,
  ProviderConfigModelInput,
  ProviderPatch,
  ProtocolRegistry,
} from "./types.ts"
import { validatePromptCacheConfig } from "./evidence.ts"
import {
  cloneLlm,
  cloneModels,
  cloneProviderConfig,
  mergeDiscoveredModels,
  providerFromSnapshot,
} from "./profile.ts"
import {
  assertProviderId,
  PATCHABLE_PROVIDER_FIELDS,
  providerApiKeyRef,
  validateChatGptRoute,
} from "./validation.ts"

export type Serialize = <T>(work: () => Promise<T>) => Promise<T>

export interface MutationDeps {
  configStore: ModelConfigStore
  credentials: CredentialStore
  registry: ProtocolRegistry
  serialize: Serialize
  invalidateDiscovery: (id: string) => void
}

function guard(snapshot: ProviderConfigSnapshot): ProviderConfigMutationOptions {
  return { expectedRevision: snapshot.revision, expectedStamp: snapshot.stamp }
}

export function createMutations(deps: MutationDeps) {
  const { configStore, credentials, registry, serialize, invalidateDiscovery } = deps

  async function readSnapshot(): Promise<ProviderConfigSnapshot> {
    return (await configStore.readObserved()).snapshot
  }

  async function persistLlm(
    baseSnapshot: ProviderConfigSnapshot,
    next: ProviderConfigLlm,
  ): Promise<ProviderConfigSnapshot> {
    return configStore.setLlm(next, guard(baseSnapshot))
  }

  async function addModelRowsCore(
    snapshot: ProviderConfigSnapshot,
    id: string,
    rows: readonly ProviderConfigModelInput[],
  ): Promise<ModelDescriptor[]> {
    const additions: ProviderConfigModelInput[] = rows.map((row) => {
      const modelId = row.id.trim()
      if (modelId === "") throw new Error("a model row needs a non-empty id")
      return { ...row, id: modelId }
    })
    if (additions.length === 0) throw new Error("addModels needs at least one row")
    const llm = cloneLlm(snapshot.canonicalLlm)
    const current = llm.providers[id]
    if (current?.oauthAccountId) validateChatGptRoute({ ...current, models: additions })
    const models = mergeDiscoveredModels(current?.models ?? [], additions)
    const next: ProviderConfigLlm = {
      ...llm,
      providers: { ...llm.providers, [id]: { ...(current ?? {}), models } },
      defaultModel: { ...llm.defaultModel },
    }
    const persisted = await persistLlm(snapshot, next)
    invalidateDiscovery(id)
    return cloneModels(providerFromSnapshot(persisted, id, registry)?.models ?? models)
  }

  async function addModelRows(
    id: string,
    rows: readonly ProviderConfigModelInput[],
  ): Promise<ModelDescriptor[]> {
    return serialize(async () => addModelRowsCore(await readSnapshot(), id, rows))
  }

  return {
    addModelRows,

    async upsertProvider(id: string, config: ProviderConfig): Promise<void> {
      await serialize(async () => {
        assertProviderId(id)
        validateChatGptRoute(config)
        validatePromptCacheConfig(config.promptCache)
        const snapshot = await readSnapshot()
        const llm = cloneLlm(snapshot.canonicalLlm)
        const next: ProviderConfigLlm = {
          ...llm,
          providers: { ...llm.providers, [id]: cloneProviderConfig(config) },
          defaultModel: { ...llm.defaultModel },
        }
        await persistLlm(snapshot, next)
        invalidateDiscovery(id)
      })
    },

    async createProvider(
      id: string,
      fields: Omit<ProviderConfig, "inputModalities">,
    ): Promise<void> {
      await serialize(async () => {
        assertProviderId(id)
        const rawFields = fields as ProviderConfig & Record<string, unknown>
        validateChatGptRoute(fields)
        validatePromptCacheConfig(fields.promptCache)
        if (Object.hasOwn(fields, "inputModalities")) {
          throw new Error("Input modality belongs to a model")
        }
        const snapshot = await readSnapshot()
        const llm = cloneLlm(snapshot.canonicalLlm)
        if (llm.providers[id] !== undefined) throw new Error(`provider "${id}" already exists`)
        const next: ProviderConfigLlm = {
          ...llm,
          providers: { ...llm.providers, [id]: cloneProviderConfig({ ...rawFields }) },
          defaultModel: { ...llm.defaultModel },
        }
        await persistLlm(snapshot, next)
        invalidateDiscovery(id)
      })
    },

    async patchProvider(id: string, patch: ProviderPatch): Promise<void> {
      await serialize(async () => {
        assertProviderId(id)
        if (patch.promptCache !== null) validatePromptCacheConfig(patch.promptCache)
        if (Object.hasOwn(patch, "inputModalities")) {
          throw new Error("Input modality belongs to a model")
        }
        const snapshot = await readSnapshot()
        const llm = cloneLlm(snapshot.canonicalLlm)
        const current = llm.providers[id]
        if (current === undefined) throw new Error(`provider "${id}" is not configured`)
        const next: ProviderConfig = { ...current }
        const nextRecord = next as unknown as Record<string, unknown>
        for (const key of PATCHABLE_PROVIDER_FIELDS) {
          if (!(key in patch)) continue
          const value = (patch as Record<string, unknown>)[key]
          if (value === undefined) continue
          if (value === null) delete nextRecord[key]
          else nextRecord[key] = value
        }
        validateChatGptRoute(next)
        const nextLlm: ProviderConfigLlm = {
          ...llm,
          providers: { ...llm.providers, [id]: cloneProviderConfig(next) },
          defaultModel: { ...llm.defaultModel },
        }
        await persistLlm(snapshot, nextLlm)
        invalidateDiscovery(id)
      })
    },

    async removeProvider(id: string): Promise<void> {
      await serialize(async () => {
        assertProviderId(id)
        let snapshot = await readSnapshot()
        if (configStore.dropLegacyTuiProvider) {
          snapshot = await configStore.dropLegacyTuiProvider(id, guard(snapshot))
        }
        const llm = cloneLlm(snapshot.canonicalLlm)
        const hadCanonical = Object.hasOwn(llm.providers, id)
        if (!hadCanonical && llm.defaultModel.provider !== id) {
          invalidateDiscovery(id)
          return
        }
        if (hadCanonical) delete llm.providers[id]
        const defaultModel =
          llm.defaultModel.provider === id
            ? { provider: "", model: "" }
            : { ...llm.defaultModel }
        await persistLlm(snapshot, {
          ...llm,
          providers: { ...llm.providers },
          defaultModel,
        })
        invalidateDiscovery(id)
      })
    },

    async setApiKey(id: string, value: string): Promise<void> {
      await serialize(async () => {
        assertProviderId(id)
        const observed = await configStore.readObserved()
        const snapshot = observed.snapshot
        const view = providerFromSnapshot(snapshot, id, registry)
        if (view?.user?.oauthAccountId) {
          throw new Error("ChatGPT plan routes use account authorization, not API keys")
        }
        if (view === undefined) throw new Error(`No provider route "${id}"`)
        const ref = providerApiKeyRef(id)
        await credentials.set(ref, value)
        const latest = (await configStore.readObserved()).snapshot
        const llm = cloneLlm(latest.canonicalLlm)
        const current = llm.providers[id]
        await persistLlm(latest, {
          ...llm,
          providers: { ...llm.providers, [id]: { ...(current ?? {}), apiKeyEnv: ref } },
          defaultModel: { ...llm.defaultModel },
        })
        invalidateDiscovery(id)
      })
    },

    async clearApiKey(id: string): Promise<void> {
      await serialize(async () => {
        const initial = await readSnapshot()
        const initialView = providerFromSnapshot(initial, id, registry)
        if (initialView?.user?.oauthAccountId) {
          throw new Error("Sign out of the ChatGPT account in Coding Plans")
        }
        assertProviderId(id)
        const ref = initialView?.apiKeyEnv
        if (ref !== undefined) await credentials.unset(ref)
        const latest = await readSnapshot()
        const llm = cloneLlm(latest.canonicalLlm)
        const current = llm.providers[id]
        if (current === undefined || current.apiKeyEnv === undefined) return
        const { apiKeyEnv: _apiKeyEnv, ...withoutRef } = current
        const nextProviders = { ...llm.providers }
        if (Object.keys(withoutRef).length === 0) delete nextProviders[id]
        else nextProviders[id] = withoutRef
        await persistLlm(latest, {
          ...llm,
          providers: nextProviders,
          defaultModel: { ...llm.defaultModel },
        })
        invalidateDiscovery(id)
      })
    },

    async addModels(
      id: string,
      rows: readonly ProviderConfigModelInput[],
    ): Promise<ModelDescriptor[]> {
      return serialize(async () => {
        assertProviderId(id)
        const snapshot = await readSnapshot()
        if (providerFromSnapshot(snapshot, id, registry) === undefined) {
          throw new Error(`provider "${id}" is not configured`)
        }
        return addModelRowsCore(snapshot, id, rows)
      })
    },

    async replaceSubscriptionModels(
      id: string,
      accountId: string,
      rows: readonly ProviderConfigModelInput[],
    ): Promise<void> {
      await serialize(async () => {
        const snapshot = await readSnapshot()
        const llm = cloneLlm(snapshot.canonicalLlm)
        const current = llm.providers[id]
        if (
          !current ||
          current.oauthAccountId !== accountId ||
          current.oauthProvider !== "openai-codex"
        ) {
          throw new Error("Subscription account route did not match")
        }
        validateChatGptRoute(current)
        if (rows.some((row) => typeof row.id !== "string" || !row.id.trim())) {
          throw new Error("Invalid subscription model catalog")
        }
        await persistLlm(snapshot, {
          ...llm,
          providers: {
            ...llm.providers,
            [id]: { ...current, models: rows.map((row) => ({ ...row })) },
          },
        })
        invalidateDiscovery(id)
      })
    },

    async setModel(
      id: string,
      modelId: string,
      fields: ModelFields,
    ): Promise<ModelDescriptor[]> {
      return serialize(async () => {
        assertProviderId(id)
        const snapshot = await readSnapshot()
        if (providerFromSnapshot(snapshot, id, registry) === undefined) {
          throw new Error(`provider "${id}" is not configured`)
        }
        const llm = cloneLlm(snapshot.canonicalLlm)
        const current = llm.providers[id]
        const models = current?.models ?? []
        const existing = models.find((model) => model.id === modelId)
        if (existing === undefined) {
          throw new Error(`provider "${id}" has no model "${modelId}"; add it first`)
        }
        const next: ProviderConfigModelInput & Record<string, unknown> = { ...existing }
        for (const [key, value] of Object.entries(fields)) {
          if (value === undefined) continue
          if (value === null) delete next[key]
          else next[key] = value
        }
        const merged = models.map((model) =>
          model.id === modelId ? { ...next } : { ...model },
        )
        if (current?.oauthAccountId) validateChatGptRoute({ ...current, models: merged })
        const persisted = await persistLlm(snapshot, {
          ...llm,
          providers: { ...llm.providers, [id]: { ...(current ?? {}), models: merged } },
          defaultModel: { ...llm.defaultModel },
        })
        invalidateDiscovery(id)
        return cloneModels(providerFromSnapshot(persisted, id, registry)?.models ?? merged)
      })
    },

    async removeModel(id: string, modelId: string): Promise<ModelDescriptor[]> {
      return serialize(async () => {
        assertProviderId(id)
        const snapshot = await readSnapshot()
        const llm = cloneLlm(snapshot.canonicalLlm)
        const current = llm.providers[id]
        if (current === undefined) throw new Error(`provider "${id}" is not configured`)
        const models = current.models ?? []
        if (!models.some((model) => model.id === modelId)) {
          throw new Error(`provider "${id}" has no model "${modelId}"`)
        }
        const merged = models
          .filter((model) => model.id !== modelId)
          .map((model) => ({ ...model }))
        const persisted = await persistLlm(snapshot, {
          ...llm,
          providers: { ...llm.providers, [id]: { ...current, models: merged } },
          defaultModel: { ...llm.defaultModel },
        })
        invalidateDiscovery(id)
        return cloneModels(providerFromSnapshot(persisted, id, registry)?.models ?? merged)
      })
    },

    async setDefaultModel(selection: ProviderConfigDefaultModel): Promise<void> {
      await serialize(async () => {
        const snapshot = await readSnapshot()
        const llm = cloneLlm(snapshot.canonicalLlm)
        await persistLlm(snapshot, {
          ...llm,
          providers: { ...llm.providers },
          defaultModel: { ...selection },
        })
      })
    },

    async setVideoAudioModel(
      selection: { provider: string; model: string } | null,
    ): Promise<void> {
      await serialize(async () => {
        const snapshot = await readSnapshot()
        if (selection !== null) {
          const view = providerFromSnapshot(snapshot, selection.provider, registry)
          if (view?.user?.oauthAccountId) {
            throw new Error("ChatGPT plan does not support direct audio input")
          }
          if (
            !selection.provider.trim() ||
            !selection.model.trim() ||
            selection.model.length > 256
          ) {
            throw new Error("Invalid video audio model")
          }
          if (!view || !["openai-completions", "openai-responses"].includes(view.protocol ?? "")) {
            throw new Error("Select an OpenAI Chat-compatible provider for video audio")
          }
        }
        const next = cloneLlm(snapshot.canonicalLlm)
        if (selection !== null) {
          next.videoAudio = { provider: selection.provider, model: selection.model }
        } else {
          delete next.videoAudio
        }
        await persistLlm(snapshot, next)
      })
    },
  }
}

export type CoreMutations = ReturnType<typeof createMutations>
