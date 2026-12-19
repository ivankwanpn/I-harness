import { createHash } from 'node:crypto'
import { contextReference } from './context-reference.mjs'
import { videoCapable } from './video-capability.mjs'
import { managed, onlyAccount, subscriptionFingerprint, subscriptionSelection } from './subscription-route.mjs'
import { activeContextResetForGateway } from '@ih-neo/ih-text-model'
import { systemFetch } from '@ih-neo/http-transport'
import { createOpenAICompatibleClient } from '@ih-neo/model-openai-compatible'
import {
  createAnthropicClient,
  ANTHROPIC_MESSAGES_BM25_TOOL_SEARCH,
  ANTHROPIC_MESSAGES_PROGRAMMATIC,
  ANTHROPIC_MESSAGES_REGEX_TOOL_SEARCH,
} from '@ih-neo/model-anthropic'
import { createGeminiClient } from '@ih-neo/model-gemini'
import { createBedrockClient } from '@ih-neo/model-bedrock'
import {
  createOpenAIClient as createOpenAIResponsesClient,
  OPENAI_RESPONSES_CLIENT_TOOL_SEARCH,
  OPENAI_RESPONSES_HOSTED_TOOL_SEARCH,
  OPENAI_RESPONSES_PROGRAMMATIC,
} from '@ih-neo/model-openai-responses'
import { snapshotModelData } from '@ih-neo/model-runtime'
import { createProfileModelRuntime } from './model-runtime-host.mjs'
// Offline projection of provider-runtime's public binding.reasoningEfforts, checked against both qualified runtimes.
import qualifiedEfforts from './reasoning-protocols.json' with { type: 'json' }
const invalid = (code, message, cause) =>
  Object.assign(new Error(message, { cause }), { code, publicMessage: message })
const hostedProfile = /^codex-sub-[0-9a-f]{16}$/

// Host/profile settings still spell the rc4 mode names. This composition layer
// translates them to the owning adapter's public capability names; core and the
// text-model bridge only ever see the opaque neutral token.
export const legacyToolSearchCapabilities = Object.freeze({
  hosted: OPENAI_RESPONSES_HOSTED_TOOL_SEARCH,
  client: OPENAI_RESPONSES_CLIENT_TOOL_SEARCH,
  'anthropic-server-regex': ANTHROPIC_MESSAGES_REGEX_TOOL_SEARCH,
  'anthropic-server-bm25': ANTHROPIC_MESSAGES_BM25_TOOL_SEARCH,
})
export const legacyProgrammaticCapabilities = Object.freeze({
  'openai-hosted': OPENAI_RESPONSES_PROGRAMMATIC,
  'anthropic-hosted-code-execution': ANTHROPIC_MESSAGES_PROGRAMMATIC,
})

// Production protocol table: all five protocols are Neo-owned adapters.
// Chat, Responses, Messages and Gemini receive the host-owned systemFetch;
// Bedrock uses the real AWS SDK directly and never a host/global fetch. Every
// legacy protocol entry is retired and not loadable; the plugin legacy debt
// registry is empty.
const productionProtocols = Object.freeze({
  chat: Object.freeze({
    kind: 'neo',
    protocol: 'openai-compatible',
    factory: createOpenAICompatibleClient,
  }),
  responses: Object.freeze({
    kind: 'neo',
    protocol: 'openai-responses',
    factory: createOpenAIResponsesClient,
  }),
  messages: Object.freeze({
    kind: 'neo',
    protocol: 'anthropic-messages',
    factory: createAnthropicClient,
  }),
  gemini: Object.freeze({
    kind: 'neo',
    protocol: 'gemini',
    factory: createGeminiClient,
  }),
  bedrock: Object.freeze({
    kind: 'neo',
    protocol: 'bedrock',
    factory: createBedrockClient,
  }),
})

function controls(protocol) {
  return {
    protocol: protocol ?? null,
    reasoningEfforts: Object.hasOwn(qualifiedEfforts, protocol) ? [...qualifiedEfforts[protocol]] : [],
  }
}
function checkEffort(value, allowed) {
  if (value !== undefined && !allowed?.includes(value))
    throw invalid('REASONING_EFFORT_UNAVAILABLE', '此協議未宣告所選的思考強度。')
}

export function hasDirectModelRoute(env = process.env) {
  return Boolean(env.IH_NEO_BASE_URL || env.IH_NEO_PROTOCOL === 'bedrock' || env.IH_NEO_PROTOCOL === 'gemini')
}
function routeUrl(base) {
  let url
  try {
    url = new URL(base)
  } catch {
    throw invalid('INVALID_BASE_URL', 'Invalid model base URL.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw invalid('INVALID_BASE_URL', 'Expected an HTTP(S) model base URL with no embedded credentials.')
  return url
}
function configuration(model) {
  const protocol = process.env.IH_NEO_PROTOCOL || 'chat'
  if (!Object.hasOwn(productionProtocols, protocol))
    throw invalid(
      'INVALID_PROTOCOL',
      'Choose one of: ' + Object.keys(productionProtocols).join(', ') + '.',
    )
  const imageInput = process.env.IH_NEO_IMAGE_INPUT === '1'
  const baseUrl =
    process.env.IH_NEO_BASE_URL ||
    (protocol === 'gemini' ? 'https://generativelanguage.googleapis.com' : undefined)
  if (!model || (!baseUrl && protocol !== 'bedrock'))
    throw invalid('MODEL_NOT_CONFIGURED', 'Set IH_NEO_BASE_URL and IH_NEO_MODEL before sending a prompt.')
  const url = baseUrl ? routeUrl(baseUrl) : undefined
  const requestedCache = process.env.IH_NEO_PROMPT_CACHE ?? 'default'
  if (!['default', 'automatic', 'off'].includes(requestedCache))
    throw invalid('INVALID_PROMPT_CACHE_MODE', 'Choose default, automatic or off for IH_NEO_PROMPT_CACHE.')
  const officialOpenAI =
    url?.origin === 'https://api.openai.com' && (protocol === 'responses' || protocol === 'chat')
  const cacheMode = requestedCache === 'default' && officialOpenAI ? 'automatic' : requestedCache
  if (protocol === 'bedrock') {
    const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
      profile = process.env.AWS_PROFILE || undefined
    const endpoint = url?.href
    const route = createHash('sha256')
      .update(JSON.stringify([protocol, region, profile, endpoint ?? null]))
      .digest('hex')
    return {
      protocol,
      fingerprint:
        !url || url.search || url.hash
          ? null
          : createHash('sha256')
              .update(JSON.stringify([route, model, imageInput]))
              .digest('hex'),
      config: {
        model,
        region,
        providerId: 'neo-' + route.slice(0, 16),
        ...(profile && { profile }),
        ...(endpoint && { runtimeOptions: { endpoint } }),
        ...(imageInput && { inputModalities: ['text', 'image'] }),
      },
    }
  }
  const providerId =
    'neo-' +
    createHash('sha256')
      .update(protocol + '\0' + url.href)
      .digest('hex')
      .slice(0, 24)
  return {
    protocol,
    fingerprint:
      url.search || url.hash
        ? null
        : createHash('sha256')
            .update(
              protocol +
                '\0' +
                url.href +
                '\0' +
                model +
                (imageInput ? '\0image' : '') +
                (requestedCache === 'default' ? '' : '\0cache:' + requestedCache),
            )
            .digest('hex'),
    config: {
      baseUrl,
      model,
      providerId,
      apiKey: process.env.IH_NEO_API_KEY ?? (protocol === 'gemini' ? (process.env.GEMINI_API_KEY ?? '') : ''),
      ...(cacheMode !== 'default' && { promptCache: { mode: cacheMode } }),
      ...(imageInput && { inputModalities: ['text', 'image'] }),
    },
  }
}

// Chat-compatible endpoints declare support by opting in. The native Chat adapter accepts
// the key through its public options. Each prepared request keeps its own immutable config.
function directClient(factory, { protocol, config }) {
  const client = factory(config)
  if (protocol !== 'chat' || config.promptCache?.mode !== 'automatic') return client
  function scoped(request) {
    const intent = request.promptCache
    if (intent?.mode === 'off' || !intent?.key) return client
    return factory({ ...config, options: { ...config.options, prompt_cache_key: intent.key } })
  }
  return {
    stream: (request) => scoped(request).stream(request),
    ...(client.prepare && { prepare: (request) => scoped(request).prepare(request) }),
  }
}

export async function profileRuntime(load, selectedSettingsPath) {
  return createProfileModelRuntime(load, selectedSettingsPath)
}

/** A local presentation directory. No connection, credentials, headers or account details leave the host. */
export async function modelDirectory(load, launch) {
  const rows = await (await profileRuntime(load)).directory()
  const subscription = onlyAccount(rows)
  const choices = []
  // A removed subscription must not reappear through the launch fallback.
  let launchIsSubscription = hostedProfile.test(launch?.profile)
  let preferred = null
  for (const row of rows) {
    if (managed(row)) {
      if (row.id === launch?.profile) launchIsSubscription = true
      if (row !== subscription) continue
    }
    if (!row.configured && !row.auth?.configured) continue
    const ids = new Set()
    const add = (id, label, modelProtocol, modalities) => {
      if (typeof id !== 'string' || !id.trim() || ids.has(id)) return
      ids.add(id)
      choices.push({
        profile: row.id,
        model: id,
        providerLabel: row.displayName || row.id,
        label: label || id,
        ...(videoCapable(modelProtocol ?? row.protocol, id) && { videoInput: true }),
        ...(modalities?.includes('image') && { imageInput: true }),
        ...controls(
          (modelProtocol ?? row.protocol) === 'openai-completions'
            ? 'openai-compatible'
            : (modelProtocol ?? row.protocol),
        ),
      })
    }
    for (const model of row.models) add(model.id, model.name, model.protocol, model.inputModalities)
    if (launch?.profile === row.id && !row.oauthAccountId) add(launch.model)
    if (row.selectedDefaultModel && (!row.oauthAccountId || ids.has(row.selectedDefaultModel))) {
      add(row.selectedDefaultModel)
      preferred = { profile: row.id, model: row.selectedDefaultModel }
      const selected = choices.find((c) => c.profile === row.id && c.model === row.selectedDefaultModel)
      if (selected?.reasoningEfforts.includes(row.selectedDefaultReasoningEffort))
        preferred.reasoningEffort = row.selectedDefaultReasoningEffort
    }
  }
  if (
    launch &&
    !launchIsSubscription &&
    !choices.some((c) => c.profile === launch.profile && c.model === launch.model)
  ) {
    const protocol =
      launch.profile === null
        ? productionProtocols[process.env.IH_NEO_PROTOCOL || 'chat']?.protocol
        : undefined
    choices.unshift({
      ...launch,
      providerLabel: launch.profile ?? '啟動設定',
      label: launch.model,
      ...(videoCapable(protocol, launch.model) && { videoInput: true }),
      ...(launch.profile === null && process.env.IH_NEO_IMAGE_INPUT === '1' && { imageInput: true }),
      ...controls(protocol),
    })
  }
  return { choices, preferred }
}

/** Profile mode delegates credential resolution to the explicitly selected IH runtime. */
export async function selectModel(
  load,
  { profile, model = process.env.IH_NEO_MODEL, maxOutputTokens, reasoningEffort },
) {
  if (typeof model !== 'string' || !model.trim())
    throw invalid('MODEL_NOT_CONFIGURED', 'Select a model with --model or IH_NEO_MODEL.')
  let client,
    protocol,
    effort,
    cap,
    contextLimits,
    billingKind,
    activeContextReset,
    modelExtension,
    directCacheMode,
    fingerprint,
    imageInput = false
  let buildFreshClient
  if (profile !== undefined) {
    if (typeof profile !== 'string' || !profile.trim())
      throw invalid('INVALID_PROFILE', 'Select a named IH provider profile.')
    const runtime = await profileRuntime(load)
    const hosted = hostedProfile.test(profile)
    const before = hosted ? await subscriptionSelection(runtime, profile, model) : undefined
    const state = await runtime.resolveModel({
      sessionSelection: {
        provider: profile,
        model,
        ...(reasoningEffort !== undefined && { reasoningEffort }),
      },
    })
    if (state.status !== 'ready')
      throw invalid(
        'PROFILE_MODEL_UNAVAILABLE',
        'The requested IH profile and model could not be resolved.',
        state,
      )
    const bound = state.binding
    // A provider can advertise extra execution modes. The host only sends
    // levels implemented by the selected protocol, including stored defaults.
    checkEffort(bound.reasoningEffort, controls(bound.protocol).reasoningEfforts)
    checkEffort(reasoningEffort, bound.reasoningEfforts)
    if (reasoningEffort !== undefined && bound.reasoningEffort !== reasoningEffort)
      throw invalid('REASONING_EFFORT_MISMATCH', '供應商綁定傳回的思考強度與送出選擇不符。')
    if (bound.providerId !== profile || bound.modelId !== model)
      throw invalid(
        'PROFILE_SELECTION_MISMATCH',
        'The resolved provider or model did not match the selection.',
      )
    client = bound.client
    protocol = bound.protocol
    imageInput = bound.imageInput === true
    const exposedCapability = client.extensions?.[0]?.capability
    modelExtension = typeof exposedCapability === 'string' && exposedCapability.length ? { capability: exposedCapability } : undefined
    const meta = bound.contextMetadata
    fingerprint =
      meta?.identityCoverage === 'complete' && /^[0-9a-f]{64}$/.test(meta.bindingConfigFingerprint)
        ? meta.bindingConfigFingerprint
        : null
    effort = bound.reasoningEffort
    cap = bound.maxOutputTokens
    const evidence = bound.budgetBinding
    activeContextReset = activeContextResetForGateway({
      source: 'named-profile',
      protocol,
      budgetBinding: evidence,
    })
    // This capability comes from the selected runtime. Profile names and model aliases do not prove a subscription.
    const c = evidence?.capability
    if (
      protocol === 'openai-responses' &&
      evidence?.version === 1 &&
      c?.version === 1 &&
      c.route === 'openai-responses-subscription' &&
      c.evidenceId === 'adapter-budget-v1:openai-responses-subscription'
    )
      billingKind = 'subscription'
    contextLimits = {
      contextTokens: bound.contextWindow ?? evidence?.limits?.contextTokens?.value,
      inputTokens: evidence?.limits?.inputTokens?.value,
      capacityDomain: evidence?.capacityDomain?.kind === 'known' ? evidence.capacityDomain.value : undefined,
    }
    if (billingKind === 'subscription' && hosted) {
      fingerprint = await subscriptionFingerprint(runtime, before, bound, contextLimits)
      if (!fingerprint) throw invalid('SUBSCRIPTION_CHANGED', '訂閱帳號或可用模型已變更，請重新整理。')
    }
    buildFreshClient = async () => {
      const freshState = await runtime.resolveModel({
        sessionSelection: {
          provider: profile,
          model,
          ...(reasoningEffort !== undefined && { reasoningEffort }),
        },
      })
      if (freshState.status !== 'ready')
        throw invalid('PROFILE_MODEL_UNAVAILABLE', 'The requested IH profile and model could not be resolved.', freshState)
      const fresh = freshState.binding
      const boundMeta = bound.contextMetadata
      const freshMeta = fresh.contextMetadata
      const completeVerified =
        boundMeta?.identityCoverage === 'complete' &&
        typeof boundMeta.bindingConfigFingerprint === 'string' &&
        /^[0-9a-f]{64}$/.test(boundMeta.bindingConfigFingerprint) &&
        freshMeta?.identityCoverage === 'complete' &&
        freshMeta.bindingConfigFingerprint === boundMeta.bindingConfigFingerprint
      // A partial/undefined metadata fingerprint must not let a changed
      // Bedrock region/profile/runtimeOptions/executionIdentity silently pass.
      // Require the destination-critical route identity captured by the
      // runtime, and require complete metadata fingerprints to agree when present.
      const routeVerified =
        typeof bound.routeIdentity === 'string' &&
        bound.routeIdentity.length > 0 &&
        fresh.routeIdentity === bound.routeIdentity
      const sameBinding =
        fresh.providerId === bound.providerId &&
        fresh.modelId === bound.modelId &&
        fresh.protocol === bound.protocol &&
        fresh.reasoningEffort === bound.reasoningEffort &&
        routeVerified &&
        (boundMeta?.identityCoverage !== 'complete' || completeVerified)
      if (!sameBinding) {
        await fresh.client.dispose?.()
        throw invalid('MODEL_BINDING_CHANGED', 'The configured route differs from the selected model binding.')
      }
      return fresh.client
    }
  } else {
    const conf = configuration(model)
    const adapter = productionProtocols[conf.protocol]
    protocol = adapter.protocol
    directCacheMode = conf.config.promptCache?.mode
    imageInput = conf.config.inputModalities?.includes('image') === true
    checkEffort(reasoningEffort, controls(adapter.protocol).reasoningEfforts)
    effort = reasoningEffort
    fingerprint = conf.fingerprint
    const directConfig =
      adapter.protocol === 'bedrock'
        ? { ...conf.config }
        : { ...conf.config, fetch: systemFetch }
    const buildDirect = () =>
      directClient(adapter.factory, { protocol: conf.protocol, config: { ...directConfig } })
    client = buildDirect()
    buildFreshClient = async () => buildDirect()
    activeContextReset = activeContextResetForGateway({
      source: 'direct',
      protocol: adapter.protocol,
    })
  }
  const limit = maxOutputTokens === undefined ? cap : Math.min(maxOutputTokens, cap ?? maxOutputTokens)
  const prepareActiveContextReference =
    activeContextReset === 'stateless'
      ? contextReference(load, protocol, model, limit, directCacheMode, effort)
      : undefined
  const options = (request) => ({
    ...request,
    ...(load.signal && {
      signal: request.signal ? AbortSignal.any([request.signal, load.signal]) : load.signal,
    }),
    ...(effort !== undefined && { reasoningEffort: effort }),
    ...(limit !== undefined && { maxOutputTokens: limit }),
  })
  const validate = (request) => client.validateBeforeSnapshot?.(request)
  const rejectedStream = (error, request) =>
    (async function* () {
      if (request?.signal?.aborted || !(error instanceof Error) || !error.legacyErrorEvent)
        throw error
      yield { type: 'error', error }
    })()
  const bindingInfo = Object.freeze({
    version: reasoningEffort === undefined ? 1 : 2,
    ...(reasoningEffort !== undefined && { reasoningEffort }),
    profile: profile ?? null,
    model,
    fingerprint,
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
  })
  const baseResult = {
    binding: bindingInfo,
    contextLimits,
    effectiveGeneration: Object.freeze({
      ...(effort !== undefined && { reasoningEffort: effort }),
      ...(limit !== undefined && { maxOutputTokens: limit }),
    }),
    ...(activeContextReset && { activeContextReset }),
    ...(prepareActiveContextReference && { prepareActiveContextReference }),
    ...(billingKind && { billingKind }),
    protocol,
    imageInput,
    ...(client.extensions?.length && { extensions: client.extensions }),
    ...(typeof client.retainProviderContinuation === 'function' && {
      retainProviderContinuation: (continuation) => client.retainProviderContinuation(continuation),
    }),
    ...(modelExtension && { modelExtension }),
  }
  if (typeof client.dispose !== 'function') {
    return {
      ...baseResult,
      stream: (request) => {
        try {
          validate(request)
        } catch (error) {
          return rejectedStream(error, request)
        }
        return client.stream(options(request))
      },
      ...(typeof client.prepare === 'function' && {
        async prepare(request) {
          validate(request)
          return client.prepare(options(request))
        },
      }),
    }
  }

  // Host-owned resource lifecycle for selectable clients (currently the real
  // AWS SDK Bedrock adapter). The initial client is reserved for the first
  // operation; every stream/finalized prepared operation disposes its owner
  // exactly once, and later operations transparently build a fresh owner from
  // the same captured route rather than touching a disposed SDK.
  let closed = false
  let closing
  const liveOwners = new Set([client])
  const unusedReservations = new Set()
  const activeOperations = new Set()
  let idleOwner = client
  const disposedError = () =>
    invalid('MODEL_CLIENT_DISPOSED', 'The selected model client has been disposed.')
  function beginOperation() {
    let resolve
    const gate = { done: new Promise((done) => { resolve = done }), resolve: undefined }
    gate.resolve = resolve
    activeOperations.add(gate)
    return () => {
      activeOperations.delete(gate)
      gate.resolve()
    }
  }
  async function acquireOwner() {
    if (closed) throw disposedError()
    if (idleOwner) {
      const owner = idleOwner
      idleOwner = null
      return owner
    }
    // A prepared request that was inspected but never streamed no longer owns
    // a live SDK once the next operation begins. Its old handle can still be
    // streamed later by transparently re-preparing on a fresh owner.
    if (unusedReservations.size) {
      const stale = [...unusedReservations]
      unusedReservations.clear()
      for (const reservation of stale) {
        const owner = reservation.owner
        reservation.owner = null
        reservation.basePrepared = null
        if (owner) await releaseOwner(owner)
      }
    }
    const owner = await buildFreshClient()
    if (closed) {
      await owner.dispose?.()
      throw disposedError()
    }
    liveOwners.add(owner)
    return owner
  }
  async function releaseOwner(owner) {
    liveOwners.delete(owner)
    await owner.dispose?.()
  }
  function applyCap(prepared, capOverride) {
    if (!capOverride || typeof prepared.withOutputCap !== 'function') return prepared
    return prepared.withOutputCap(capOverride.value)
  }
  function wrapOwnedPrepared(prepared, capturedRequest, capOverride, reservation) {
    const api = {
      async *stream(control) {
        if (closed) throw disposedError()
        let activeOwner, activePrepared, endOperation
        if (reservation.owner) {
          unusedReservations.delete(reservation)
          activeOwner = reservation.owner
          reservation.owner = null
          const base = reservation.basePrepared
          reservation.basePrepared = null
          activePrepared = applyCap(base, capOverride)
          endOperation = beginOperation()
        } else {
          activeOwner = await acquireOwner()
          if (closed) {
            await releaseOwner(activeOwner).catch(() => {})
            throw disposedError()
          }
          endOperation = beginOperation()
          try {
            activeOwner.validateBeforeSnapshot?.(capturedRequest)
            const base = await activeOwner.prepare(capturedRequest)
            if (closed) throw disposedError()
            activePrepared = applyCap(base, capOverride)
          } catch (error) {
            await releaseOwner(activeOwner).catch(() => {})
            endOperation()
            throw error
          }
        }
        try {
          yield* activePrepared.stream(control)
        } finally {
          try {
            await releaseOwner(activeOwner)
          } finally {
            endOperation()
          }
        }
      },
      withOutputCap(nextCap) {
        const derived =
          typeof prepared.withOutputCap === 'function'
            ? prepared.withOutputCap(nextCap)
            : prepared
        return wrapOwnedPrepared(derived, capturedRequest, { value: nextCap }, reservation)
      },
    }
    const wrapped = Object.create(Object.getPrototypeOf(prepared))
    for (const key of Reflect.ownKeys(prepared)) {
      if (key === 'stream' || key === 'withOutputCap') continue
      const descriptor = Object.getOwnPropertyDescriptor(prepared, key)
      if (descriptor) Object.defineProperty(wrapped, key, descriptor)
    }
    Object.defineProperty(wrapped, 'stream', {
      value: api.stream,
      enumerable: true,
      configurable: false,
      writable: false,
    })
    if (typeof prepared.withOutputCap === 'function')
      Object.defineProperty(wrapped, 'withOutputCap', {
        value: api.withOutputCap,
        enumerable: true,
        configurable: false,
        writable: false,
      })
    return wrapped
  }
  async function createOwnedPrepared(request) {
    if (!buildFreshClient) throw disposedError()
    if (closed) throw disposedError()
    const owner = await acquireOwner()
    if (closed) {
      await releaseOwner(owner).catch(() => {})
      throw disposedError()
    }
    const endOperation = beginOperation()
    let captured
    try {
      owner.validateBeforeSnapshot?.(request)
      captured = snapshotModelData(options(request))
      const prepared = await owner.prepare(captured)
      if (closed) throw disposedError()
      const reservation = {
        owner,
        basePrepared: prepared,
      }
      unusedReservations.add(reservation)
      return wrapOwnedPrepared(prepared, captured, undefined, reservation)
    } catch (error) {
      await releaseOwner(owner).catch(() => {})
      throw error
    } finally {
      endOperation()
    }
  }
  async function* streamOwned(request) {
    if (closed) throw disposedError()
    const owner = await acquireOwner()
    if (closed) {
      await releaseOwner(owner).catch(() => {})
      throw disposedError()
    }
    const endOperation = beginOperation()
    try {
      try {
        owner.validateBeforeSnapshot?.(request)
      } catch (error) {
        if (request?.signal?.aborted || !(error instanceof Error) || !error.legacyErrorEvent)
          throw error
        yield { type: 'error', error }
        return
      }
      yield* owner.stream(options(request))
    } finally {
      try {
        await releaseOwner(owner)
      } finally {
        endOperation()
      }
    }
  }
  async function disposeSelected() {
    if (closing) return closing
    closed = true
    idleOwner = null
    closing = (async () => {
      while (activeOperations.size) {
        await Promise.allSettled([...activeOperations].map((operation) => operation.done))
      }
      const owners = [...liveOwners]
      const results = await Promise.allSettled(
        owners.map((owner) => Promise.resolve().then(() => owner.dispose?.())),
      )
      const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'Selected model cleanup failed')
    })()
    closing.catch(() => {})
    return closing
  }
  const selected = {
    ...baseResult,
    stream: (request) => streamOwned(request),
    ...(typeof client.prepare === 'function' && {
      prepare: (request) => createOwnedPrepared(request),
    }),
  }
  Object.defineProperty(selected, 'dispose', {
    value: disposeSelected,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return selected
}

export async function restoreInputModel(load, binding, signal) {
  signal.throwIfAborted()
  if (!binding.fingerprint)
    throw invalid(
      'MODEL_BINDING_UNVERIFIABLE',
      'The original model route cannot be verified after a restart.',
    )
  const client = await selectModel(load, {
    profile: binding.profile ?? undefined,
    model: binding.model,
    maxOutputTokens: binding.maxOutputTokens,
    reasoningEffort: binding.reasoningEffort,
  })
  try {
    signal.throwIfAborted()
    if (client.binding.fingerprint !== binding.fingerprint)
      throw invalid(
        'MODEL_BINDING_CHANGED',
        'The configured route differs from the route saved with this input.',
      )
    return client
  } catch (error) {
    await client.dispose?.().catch(() => {})
    throw error
  }
}
