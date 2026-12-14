import { createHash } from 'node:crypto'
import { localFailure } from './resource.mjs'

const digest = (text) => createHash('sha256').update(text).digest('hex')
export const subscriptionProfile = (account) => 'codex-sub-' + digest(account).slice(0, 16)
export const managed = (r) => r.oauthProvider === 'openai-codex' || Boolean(r.oauthAccountId)

// Count signed-in accounts even under old profile names. Only the official
// profile can supply models, and a catalog update must match its signed-in owner.
export function onlyAccount(rows, expectedAccountId) {
  let account = expectedAccountId
  let official
  for (const row of rows) {
    const id = row.oauthAccountId
    if (
      row.oauthProvider !== 'openai-codex' ||
      typeof id !== 'string' ||
      !id.trim() ||
      row.auth?.source !== 'oauth' ||
      row.auth.configured !== true
    )
      continue
    if (account !== undefined && account !== id)
      throw localFailure('SUBSCRIPTION_CONFLICT', '同一訂閱提供商只能連接一個帳號。請先登出原帳號。')
    account = id
    if (
      row.id === subscriptionProfile(id) &&
      row.protocol === 'openai-responses' &&
      row.auth.writable === false &&
      (row.baseURL === undefined || row.baseURL === 'https://chatgpt.com/backend-api/codex') &&
      row.modelsURL === undefined &&
      !row.apiKeyEnv &&
      !Object.keys(row.headers ?? {}).length
    )
      official ??= row
  }
  return official
}

// This identifies a selected destination, not a reusable grant. The signed-in
// provider service must still authorize every new binding and model call.
// Keep this separate from the provider's execution identity and cache evidence.
export async function subscriptionSelection(runtime, profile, model) {
  const row = onlyAccount(await runtime.directory())
  if (!row || row.id !== profile) return
  const choices = row.models.filter((m) => m.id === model)
  if (choices.length !== 1) return
  const item = choices[0]
  if (item.protocol !== undefined && item.protocol !== row.protocol) return
  const modalities = item.inputModalities ?? []
  if (!Array.isArray(modalities) || modalities.some((value) => typeof value !== 'string')) return
  return {
    account: digest(row.oauthAccountId),
    profile,
    model,
    protocol: row.protocol,
    modalities: [...new Set(modalities)].sort(),
    context: item.contextWindow ?? null,
    input: item.inputTokenLimit ?? null,
    output: item.outputTokenLimit ?? null,
    cap: item.maxTokens ?? null,
  }
}

export async function subscriptionFingerprint(runtime, before, binding, contextLimits) {
  const meta = binding.contextMetadata
  const capability = binding.budgetBinding?.capability
  if (
    !before ||
    meta?.version !== 1 ||
    meta.identityCoverage !== 'partial' ||
    meta.protocol !== 'openai-responses-subscription' ||
    meta.providerId !== before.profile ||
    meta.modelId !== before.model ||
    binding.modelId !== before.model ||
    binding.providerId !== before.profile ||
    binding.protocol !== before.protocol ||
    binding.budgetBinding.version !== 1 ||
    capability?.version !== 1 ||
    capability.route !== 'openai-responses-subscription' ||
    capability.evidenceId !== 'adapter-budget-v1:openai-responses-subscription'
  )
    return
  const after = await subscriptionSelection(runtime, before.profile, before.model)
  if (
    !after ||
    JSON.stringify(before) !== JSON.stringify(after) ||
    (meta.contextWindow !== undefined && binding.contextWindow !== meta.contextWindow) ||
    (before.context !== null && before.context !== binding.contextWindow)
  )
    return
  return digest(
    JSON.stringify([
      'neo-codex-destination/2',
      before,
      binding.reasoningEffort ?? null,
      binding.contextWindow ?? null,
      binding.maxOutputTokens ?? null,
      binding.imageInput === true,
      contextLimits.contextTokens ?? null,
      contextLimits.inputTokens ?? null,
      contextLimits.capacityDomain ?? null,
    ]),
  )
}
