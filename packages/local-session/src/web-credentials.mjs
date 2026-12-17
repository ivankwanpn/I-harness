import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createCredentialStore, createProviderAuthResolver } from '@ih-neo/credential-refs'
import { resolveSettingsPath } from '@ih-neo/provider-config'
import { profileRuntime } from './model.mjs'
import { localFailure } from './resource.mjs'

const envRef = 'DEEPSEEK_API_KEY'
const unavailable = () => localFailure('WEB_CREDENTIAL_UNAVAILABLE', '所選的 DeepSeek API 金鑰無法使用。')

// Match the file runtime's generated references as well as explicit aliases, including on other routes.
function slot(id) {
  const name =
    id
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_|_$/g, '') || 'PROVIDER'
  return (/^[0-9]/.test(name) ? 'PROVIDER_' : '') + name + '_API_KEY'
}

function official(url) {
  return (
    typeof url === 'string' &&
    /^https:\/\/api\.deepseek\.com(?::443)?(?:\/[^\\\s?#]*)?$/i.test(url) &&
    URL.parse(url)?.origin === 'https://api.deepseek.com'
  )
}

function officialRoute(row) {
  return (
    !row.oauthAccountId &&
    !row.oauthProvider &&
    !/^codex-sub-[0-9a-f]{16}$/i.test(row.id) &&
    ['openai-completions', 'openai-responses', 'anthropic-messages'].includes(row.protocol) &&
    official(row.baseURL) &&
    (row.modelsURL === undefined || official(row.modelsURL))
  )
}

// Only metadata crosses the settings boundary. A tool pins a reference, never a key, at mount time.
export async function webCredentials(load, profile) {
  const settingsPath = resolveSettingsPath()
  const rows = await (await profileRuntime(load, settingsPath)).directory()
  const resolver = createProviderAuthResolver(
    createCredentialStore(path.join(path.dirname(settingsPath), 'credentials.json')),
  )
  const owners = new Map()
  for (const row of rows) {
    for (const ref of [slot(row.id), row.apiKeyEnv?.toUpperCase()]) {
      if (!ref) continue
      if (!owners.has(ref)) owners.set(ref, new Set())
      owners.get(ref).add(row)
    }
  }
  const env = await resolver.describe({ kind: 'api-key-ref', ref: envRef })
  const hasEnvKey =
    env.configured === true && env.source === 'env' && [...(owners.get(envRef) ?? [])].every(officialRoute)
  const routes = new Map()
  const accounts = []
  for (const row of rows) {
    const { id, apiKeyEnv: ref, auth } = row
    if (
      !row.configured ||
      !officialRoute(row) ||
      !/^[a-zA-Z0-9][\w.-]{0,95}$/.test(id) ||
      ['auto', 'env', 'constructor', 'prototype'].includes(id) ||
      !auth?.configured ||
      !['env', 'file'].includes(auth.source) ||
      !ref ||
      owners.get(ref.toUpperCase())?.size !== 1 ||
      /^(?:IH_NEO|OPENAI|ANTHROPIC|GOOGLE|GEMINI)_API_KEY$/i.test(ref) ||
      (auth.source === 'env' && ref !== slot(id) && !/^DEEPSEEK_(?:\w+_)?API_KEY$/.test(ref))
    )
      continue
    accounts.push({ id, name: row.displayName || id })
    routes.set(id, { settingsPath, id, ref, source: auth.source, baseURL: row.baseURL })
  }
  const environment = hasEnvKey ? { settingsPath, id: 'env', ref: envRef, source: 'env' } : undefined
  function select(billing) {
    if (billing === 'env') return environment
    if (billing === 'auto')
      return (
        routes.get(profile) ?? environment ?? (routes.size === 1 ? routes.values().next().value : undefined)
      )
    return routes.get(billing)
  }
  async function resolve(billing, bound, signal) {
    signal.throwIfAborted()
    if (!bound || !isDeepStrictEqual(select(billing), bound)) throw unavailable()
    const auth = await resolver.resolve(
      { kind: 'api-key-ref', ref: bound.ref },
      { providerId: bound.id === 'env' ? 'deepseek' : bound.id, purpose: 'discovery', signal },
    )
    signal.throwIfAborted()
    if (auth?.kind !== 'api-key' || typeof auth.value !== 'string' || !auth.value.trim()) throw unavailable()
    return auth.value
  }
  return { accounts, hasEnvKey, select, resolve }
}
