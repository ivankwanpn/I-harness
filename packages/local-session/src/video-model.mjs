import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import {
  advanceVideoResponse,
  createVideoRequest,
  decodeVideoResponse,
  inspectVideoResponse,
} from '@ih-neo/responses-video'
import { videoUsage } from '@ih-neo/model-usage'
import { effectiveInstructions } from '@ih-neo/ih-text-model'
import { systemFetch } from '@ih-neo/http-transport'
import { createCredentialStore, createProviderAuthResolver } from '@ih-neo/credential-refs'
import { resolveSettingsPath } from '@ih-neo/provider-config'
import { profileRuntime, restoreInputModel } from './model.mjs'
import { localFailure } from './resource.mjs'

const invalid = () =>
  localFailure('VIDEO_ROUTE_UNAVAILABLE', '目前連線無法使用原生影片讀取。請選擇支援的 Responses 模型。')
const changed = () => localFailure('VIDEO_ROUTE_CHANGED', '原本的影片連線已變更，本次讀取已停止。')
const routeId = (v) => /^[a-f0-9-]{36}$/.test(v)
export const isVideoInput = (id) => typeof id === 'string' && id.startsWith('video:') && routeId(id.slice(6))
import { videoCapable } from './video-capability.mjs'
function videoEndpoint(raw) {
  const url = URL.parse(raw || 'https://api.openai.com/v1')
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  )
    throw invalid()
  const base = url.pathname.replace(/\/+$/u, '')
  url.pathname = !base ? '/v1/responses' : base.endsWith('/responses') ? base : base + '/responses'
  return url.href
}

export async function videoTransport(load, selected, subscriptions) {
  const binding = selected.binding
  if (!binding || !videoCapable(selected.protocol, binding.model)) throw invalid()
  const hosted = selected.billingKind === 'subscription'
  const resolve = async () => {
    if (!binding.profile) {
      if (hosted || process.env.IH_NEO_PROTOCOL !== 'responses' || !process.env.IH_NEO_BASE_URL)
        throw invalid()
      return { endpoint: videoEndpoint(process.env.IH_NEO_BASE_URL) }
    }
    const dir = await (await profileRuntime(load)).directory()
    const row = dir.find((r) => r.id === binding.profile)
    const entry = row?.models.find((m) => m.id === binding.model)
    if (!entry || (entry.protocol ?? row.protocol) !== 'openai-responses' || !row.auth?.configured)
      throw changed()
    if (hosted) {
      if (!row.oauthAccountId || row.oauthProvider !== 'openai-codex') throw changed()
      return { endpoint: 'https://chatgpt.com/backend-api/codex/responses', account: row.oauthAccountId }
    }
    if (row.oauthAccountId || row.oauthProvider || !row.apiKeyEnv) throw invalid()
    return { endpoint: videoEndpoint(row.baseURL), ref: row.apiKeyEnv }
  }
  const route = await resolve()
  return async (body, signal) => {
    signal.throwIfAborted()
    if (binding.fingerprint) {
      const restored = await restoreInputModel(load, binding, signal)
      await restored.dispose?.()
    }
    if (!isDeepStrictEqual(route, await resolve())) throw changed()
    const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' }
    if (hosted) {
      return subscriptions.postVideo(route.account, body, signal)
    }
    if (route.ref) {
      const file = resolveSettingsPath()
      const provider = createProviderAuthResolver(
        createCredentialStore(path.join(path.dirname(file), 'credentials.json')),
      )
      const grant = await provider.resolve(
        { kind: 'api-key-ref', ref: route.ref },
        { providerId: binding.profile, purpose: 'inference', signal },
      )
      if (grant?.kind !== 'api-key' || !grant.value) throw invalid()
      headers.Authorization = 'Bearer ' + grant.value
    } else if (process.env.IH_NEO_API_KEY) headers.Authorization = 'Bearer ' + process.env.IH_NEO_API_KEY
    signal.throwIfAborted()
    return systemFetch(route.endpoint, {
      method: 'POST',
      headers,
      body,
      signal,
      redirect: 'error',
      credentials: 'omit',
    })
  }
}

const method = (call) => (call.kind === 'metadata' ? 'video_metadata' : 'video_read')
const requested = (call) =>
  call.kind === 'metadata'
    ? {}
    : {
        startSeconds: call.startSeconds,
        endSeconds: call.endSeconds,
        modalities: call.modalities,
        ...(call.frames && { frames: call.frames }),
      }

const mediaNames = new Set(['video_read', 'video_metadata'])
const videoGuidance =
  'Use the attached video for this request. Read the relevant intervals, include audio when it matters, and ground observations in timestamps. Distinguish what you saw or heard from inference.'

// Build from the core's ordered message projection, including tool receipts and
// any accepted steering. Replace only this live input's media calls with their
// private wire forms. A previous turn contributes text receipts, never media.
function inputsFor(r, first, batches) {
  const input = []
  const current = r.historyMessageCount ?? 0
  for (const [index, msg] of r.messages.entries()) {
    if (index === current && msg.role === 'user') {
      input.push(first)
      continue
    }
    if (msg.role === 'tool') {
      const batch = index > current && batches.get(msg.callId)
      if (batch?.media) continue
      input.push({
        type: 'function_call_output',
        call_id: msg.callId,
        output: msg.errorCode ? msg.errorCode + ': ' + msg.content : msg.content,
      })
      continue
    }
    const calls = msg.role === 'assistant' ? msg.toolCalls : undefined
    if (calls?.length) {
      const batch = index > current && batches.get(calls[0].id)
      if (batch) {
        if (calls.length !== batch.ids.length || calls.some((c, i) => batch.ids[i] !== c.id)) throw changed()
        input.push(...batch.items)
      } else {
        if (msg.content) input.push({ role: msg.role, content: msg.content })
        for (const call of calls)
          input.push({
            type: 'function_call',
            name: call.name,
            call_id: call.id,
            arguments: call.argumentsJson,
          })
      }
    } else if (msg.content) input.push({ role: msg.role, content: msg.content })
  }
  if (!input.includes(first)) throw changed()
  return input
}

function receivedFunctions(response, offered) {
  const items = response?.output
  if (!Array.isArray(items) || !items.some((i) => i?.type === 'function_call')) return
  const names = new Set(offered.map((t) => t.name))
  const calls = []
  for (const item of items) {
    if (item?.type === 'reasoning' || item?.type === 'compaction') continue
    if (item?.type === 'message' && !item.content?.some?.((p) => p?.type === 'refusal')) continue
    if (
      item?.type !== 'function_call' ||
      !names.has(item.name) ||
      typeof item.call_id !== 'string' ||
      !item.call_id ||
      typeof item.arguments !== 'string' ||
      calls.some((c) => c.id === item.call_id)
    )
      throw invalid()
    calls.push({ id: item.call_id, name: item.name, argumentsJson: item.arguments })
  }
  return calls
}
function videoFailure(e) {
  if (e?.code === 'VIDEO_ROUTE_CHANGED' || e?.code === 'MODEL_BINDING_CHANGED') return e
  if (['context_length_exceeded', 'context_window_exceeded'].includes(e?.providerCode))
    return localFailure('VIDEO_CONTEXT_LIMIT', '輸入已超出模型容量。請縮短對話或影片範圍。')
  if (
    e?.httpStatus === 413 ||
    ['audio_too_large', 'image_too_large', 'video_too_large', 'payload_too_large'].includes(e?.providerCode)
  )
    return localFailure('VIDEO_MEDIA_LIMIT', '影音片段超出供應商的大小限制。')
  if ([401, 403].includes(e?.httpStatus))
    return localFailure('VIDEO_AUTH_REQUIRED', '請核對這個連線的登入與存取權。')
  if (
    [404, 415].includes(e?.httpStatus) ||
    ['unsupported_parameter', 'unsupported_value', 'unsupported_tool', 'model_not_found'].includes(
      e?.providerCode,
    )
  )
    return invalid()
  return localFailure('VIDEO_PROVIDER_FAILED', '影片請求未完成。未改用其他服務或重新送出。')
}

// A local video is bound to one input for the lifetime of its window. The raw
// response history and media never enter journal facts, diagnostics or tool text.
export function videoModel({ client, sessionId, inputId, scope, prompt, read, send }) {
  if (
    !isVideoInput(inputId) ||
    !videoCapable(client.protocol, client.binding.model) ||
    typeof read !== 'function' ||
    typeof send !== 'function'
  )
    throw invalid()
  const videoId = inputId.slice(6),
    model = client.binding.model
  const subscription = client.billingKind === 'subscription'
  const key = createHash('sha256')
    .update(JSON.stringify(['ih-video', scope, sessionId, client.binding.profile, model]))
    .digest('hex')
  let request = createVideoRequest({ prompt, model, videoId }),
    pending
  const generation = client.effectiveGeneration ?? client.binding
  const batches = new Map()
  const limits = { maxInlineBytes: 128 * 1024 * 1024 }
  const checks = new Map()
  const tools = ['video_metadata', 'video_read'].map((name) => ({
    definition: {
      name,
      description: 'Inspect only the attached video for this message.',
      inputSchema: { type: 'object' },
    },
    effect: 'read',
    requiresLiveAdmission: false,
    async execute(args, ctx) {
      const call = checks.get(ctx.callId)
      if (
        !call ||
        method(call) !== name ||
        sessionId !== ctx.sessionId ||
        inputId !== ctx.inputId ||
        !isDeepStrictEqual(args, requested(call)) ||
        !pending
      )
        throw localFailure('VIDEO_READ_STALE', '影片讀取要求已過期。')
      checks.delete(ctx.callId)
      const data = await read(call, ctx.signal)
      ctx.signal.throwIfAborted()
      if (!data)
        return {
          errorCode: 'VIDEO_READ_UNAVAILABLE',
          content: 'Unable to decode the requested media. Try a smaller time range.',
        }
      pending.parts.set(ctx.callId, data)
      return {
        content: JSON.stringify(
          call.kind === 'metadata'
            ? {
                durationSeconds: data.durationSeconds,
                width: data.width,
                height: data.height,
                hasAudio: data.hasAudio,
                sourceFps: data.sourceFps,
              }
            : {
                startSeconds: call.startSeconds,
                endSeconds: call.endSeconds,
                frames: data.frames?.length ?? 0,
                audio: !!data.audio,
              },
        ),
      }
    },
  }))
  const instructions = (r) => [effectiveInstructions('', r), videoGuidance].filter(Boolean).join('\n\n')
  async function prepare(r) {
    if (r.sessionId !== sessionId || r.inputId !== inputId) throw changed()
    r.signal.throwIfAborted()
    if (pending) {
      const packet = pending
      const next = await advanceVideoResponse(request, packet.response, {
        signal: r.signal,
        limits,
        read: (call) => packet.parts.get(call.callId) ?? null,
      })
      if (next.kind !== 'continue') throw changed()
      const batch = { media: true, ids: packet.ids, items: next.request.input.slice(request.input.length) }
      for (const id of batch.ids) batches.set(id, batch)
      pending = undefined
      checks.clear()
      request = next.request
    }

    const functions = (r.tools ?? []).filter((t) => !mediaNames.has(t.name))
    const offered = functions.map(({ name, description, inputSchema }) => ({
      type: 'function',
      name,
      description,
      parameters: inputSchema,
      strict: false,
    }))
    const body = JSON.stringify({
      ...request,
      stream: true,
      instructions: instructions(r),
      input: inputsFor(r, request.input[0], batches),
      tools: r.toolBudgetExhausted ? [] : [...request.tools, ...offered],
      ...(process.env.IH_NEO_PROMPT_CACHE !== 'off' && { prompt_cache_key: key }),
      ...(generation.reasoningEffort && {
        reasoning: { effort: generation.reasoningEffort === 'off' ? 'none' : generation.reasoningEffort },
      }),
      ...(!subscription && generation.maxOutputTokens && { max_output_tokens: generation.maxOutputTokens }),
    })
    let issued = false
    return {
      measurement: { coverage: 'incomplete', bodyBytes: Buffer.byteLength(body) },
      async generate(emit) {
        if (issued) throw changed()
        issued = true
        r.signal.throwIfAborted()
        r.onActivity?.('requesting')
        let response
        try {
          const raw = await send(body, r.signal)
          r.onActivity?.('receiving')
          response = await decodeVideoResponse(raw, r.signal)
        } catch (e) {
          if (e?.usage) r.onUsage?.({ attempt: 1, usage: videoUsage(e) })
          r.signal.throwIfAborted()
          throw videoFailure(e)
        }
        r.onUsage?.({ attempt: 1, usage: videoUsage(response) })
        const regular = receivedFunctions(response, offered)
        if (regular) {
          if (r.toolBudgetExhausted || regular.some((c) => batches.has(c.id))) throw invalid()
          const batch = { media: false, ids: regular.map((c) => c.id), items: response.output }
          for (const id of batch.ids) batches.set(id, batch)
          return { type: 'tools', calls: regular }
        }
        const step = inspectVideoResponse(request, response, limits)
        if (step.kind === 'refusal') throw localFailure('MODEL_REFUSED', '模型拒絕本次影片要求。')
        if (step.kind === 'final') {
          // Further user steering can continue past this completed response.
          emit(step.text)
          return { type: 'end' }
        }
        if (!step.calls?.length || r.toolBudgetExhausted || step.calls.some((c) => batches.has(c.callId)))
          throw invalid()
        const calls = step.calls.map((call) => {
          checks.set(call.callId, call)
          return { id: call.callId, name: method(call), argumentsJson: JSON.stringify(requested(call)) }
        })
        pending = { response, parts: new Map(), ids: calls.map((c) => c.id) }
        return { type: 'tools', calls }
      },
    }
  }
  return { tools, prepare, instructions, generate: async (r, emit) => (await prepare(r)).generate(emit) }
}
