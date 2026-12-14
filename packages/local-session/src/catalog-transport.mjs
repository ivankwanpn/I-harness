import path from 'node:path'
import {
  catalogTargets,
  parseCatalogPage,
  nextCatalogUrl,
  mergeCatalog,
  codexCatalogVersion,
} from '@ih-neo/model-catalog'
import { localFailure } from './resource.mjs'

export { codexCatalogVersion }
const fail = (code, message) => {
  throw localFailure(code, message)
}
const invalid = () => fail('CATALOG_INVALID', '供應商傳回的模型清單不完整，已保留目前的模型。')
const empty = () => fail('CATALOG_EMPTY', '這個連線沒有回報可用模型，已保留目前清單。')
const deadline = (signal) => AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(20000)])
function safeTarget(raw) {
  const url = URL.parse(raw)
  return (
    url &&
    !url.username &&
    !url.password &&
    !url.hash &&
    (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))
  )
}

// Keep catalog I/O independent of inference. Never listen to a response URL for pagination,
// echo a server error body or retry credentials at a different origin.
async function fetchRows(protocol, targets, headers, send, signal, account) {
  if (
    !targets.length ||
    targets.some((t) => !safeTarget(t) || new URL(t).origin !== new URL(targets[0]).origin)
  )
    fail('CATALOG_ENDPOINT', '請核對供應商的模型清單網址。')
  const seen = new Set()
  let budget = 16 * 1024 * 1024
  for (const target of targets) {
    let url = target,
      models = []
    while (url) {
      signal.throwIfAborted()
      if (seen.has(url)) invalid()
      seen.add(url)
      const response = await send(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal,
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        if ([404, 405].includes(response.status) && url === target && target !== targets.at(-1)) break
        if ([401, 403].includes(response.status))
          fail('CATALOG_ACCESS', '供應商未授權讀取模型清單，請檢查連線。')
        if (response.status === 429) fail('CATALOG_BUSY', '供應商暫時限制請求，請稍後再試。')
        fail('CATALOG_UNAVAILABLE', '無法讀取供應商模型清單，請核對端點。')
      }
      if (response.redirected || !response.body || (response.url && response.url !== url)) invalid()
      const chunks = []
      for await (const bytes of response.body) {
        signal.throwIfAborted()
        budget -= bytes.byteLength
        if (budget < 0) fail('CATALOG_SIZE', '模型清單過大，未套用部分結果。')
        chunks.push(bytes)
      }
      let data
      try {
        data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
      } catch {
        invalid()
      }
      if (account && data?.account_id !== undefined && data.account_id !== account)
        fail('SUBSCRIPTION_CHANGED', '回傳的訂閱帳號與選擇不同。')
      const input =
        protocol === 'openai-codex'
          ? (data?.models ?? data?.data ?? data?.items)
          : (data?.data ?? data?.models)
      if (
        !data ||
        data.error ||
        data.success === false ||
        data.ok === false ||
        data.__type !== undefined ||
        (Array.isArray(data.errors) ? data.errors.length : data.errors) ||
        [data.type, data.object, data.status, data.code, data.statusCode].some(
          (value) =>
            Number(value) >= 400 ||
            (typeof value === 'string' &&
              /(?:^|_)(error|failed|failure|denied|forbidden|unauthorized)$/i.test(value.trim())),
        ) ||
        (!Array.isArray(input) &&
          !(protocol === 'openai-codex' && (Array.isArray(data) || (input && typeof input === 'object'))))
      )
        invalid()
      const page = parseCatalogPage(protocol, data)
      if (protocol === 'anthropic-messages' && data.has_more === true && !page.next) invalid()
      if (protocol === 'gemini' && data.nextPageToken != null && data.nextPageToken !== '' && !page.next)
        invalid()
      for (const entry of page.models) models.push(entry)
      if (!page.next) return mergeCatalog([], models)
      url = nextCatalogUrl(protocol, url, page.next)
      if (!url || new URL(url).origin !== new URL(target).origin) invalid()
    }
  }
  return []
}

function cleanError(error, signal) {
  if (error?.publicMessage) throw error
  if (signal?.aborted) fail('CATALOG_CANCELLED', '已停止讀取模型清單，原設定仍保留。')
  if (error?.name === 'TimeoutError') fail('CATALOG_TIMEOUT', '讀取供應商模型清單逾時，請稍後再試。')
  fail('CATALOG_UNAVAILABLE', '無法取得模型清單，請檢查連線和協議。')
}
export function persistable(model) {
  const { id, name, contextWindow } = model
  const inputModalities = model.inputModalities?.filter((key) => key === 'text' || key === 'image')
  return {
    id,
    name,
    ...(contextWindow && { contextWindow }),
    ...(inputModalities?.length && { inputModalities }),
  }
}

export async function codexCatalog(load, manager, id, cancel) {
  const signal = deadline(cancel)
  try {
    const [target] = catalogTargets({ protocol: 'openai-codex' })
    if (target !== 'https://chatgpt.com/backend-api/codex/models?client_version=' + codexCatalogVersion)
      invalid()
    const { systemFetch } = await load('http-transport')
    const auth = await manager.token(id, signal)
    if (!auth?.accessToken || !auth.accountId) fail('CATALOG_ACCESS', '請重新登入訂閱帳號。')
    const rows = await fetchRows(
      'openai-codex',
      [target],
      {
        Accept: 'application/json',
        Authorization: 'Bearer ' + auth.accessToken,
        'ChatGPT-Account-Id': auth.accountId,
        version: codexCatalogVersion,
        originator: 'i-harness',
      },
      systemFetch,
      signal,
      auth.accountId,
    )
    signal.throwIfAborted()
    if (!rows.length) empty()
    return rows
  } catch (e) {
    cleanError(e, cancel)
  }
}

async function awsModels(signal) {
  const { BedrockClient, ListFoundationModelsCommand } = await import('@aws-sdk/client-bedrock')
  const client = new BedrockClient({
    region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
    maxAttempts: 1,
    ignoreConfiguredEndpointUrls: true,
  })
  try {
    const page = await client.send(new ListFoundationModelsCommand({ byOutputModality: 'TEXT' }), {
      abortSignal: signal,
    })
    return parseCatalogPage('bedrock', page).models
  } finally {
    client.destroy()
  }
}
export async function providerCatalog(load, row, settingsPath, cancel) {
  if (row.oauthProvider || row.oauthAccountId) fail('BILLING_IS_SUBSCRIPTION', '訂閱請從 Coding Plan 更新。')
  const signal = deadline(cancel)
  try {
    const protocol = row.protocol
    if (protocol === 'bedrock') {
      if (row.baseURL || row.modelsURL)
        fail('CATALOG_ENDPOINT', '自訂 Bedrock 推理端點無法推定控制端，請手動輸入模型。')
      return await awsModels(signal)
    }
    const targets = catalogTargets({ protocol, baseURL: row.baseURL, modelsURL: row.modelsURL })
    if (!targets.length || targets.some((t) => !safeTarget(t)))
      fail('CATALOG_ENDPOINT', '請使用 HTTPS 或本機的模型清單網址。')
    const headers = new Headers()
    for (const [key, value] of Object.entries(row.catalogHeaders ?? {})) {
      if (
        !/^(?:authorization|cookie|proxy-authorization|host|origin|referer|x-api-key|x-goog-api-key|connection|content-length|transfer-encoding)$/i.test(
          key,
        )
      )
        headers.set(key, value)
    }
    headers.set('accept', 'application/json')
    if (protocol === 'anthropic-messages') headers.set('anthropic-version', '2023-06-01')
    if (row.apiKeyEnv) {
      const { createCredentialStore, createProviderAuthResolver } = await load('credentials')
      const resolver = createProviderAuthResolver(
        createCredentialStore(path.join(path.dirname(settingsPath), 'credentials.json')),
      )
      const auth = await resolver.resolve(
        { kind: 'api-key-ref', ref: row.apiKeyEnv },
        { providerId: row.id, purpose: 'discovery', signal },
      )
      if (auth?.kind !== 'api-key' || !auth.value?.trim())
        fail('CATALOG_ACCESS', '請先設定這個連線的 API 金鑰。')
      if (protocol === 'anthropic-messages') headers.set('x-api-key', auth.value)
      else if (protocol === 'gemini') headers.set('x-goog-api-key', auth.value)
      else headers.set('authorization', 'Bearer ' + auth.value)
    }
    const { systemFetch } = await load('http-transport')
    const list = await fetchRows(protocol, targets, headers, systemFetch, signal)
    signal.throwIfAborted()
    return list
  } catch (e) {
    cleanError(e, cancel)
  }
}
