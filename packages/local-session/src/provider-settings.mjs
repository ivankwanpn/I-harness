import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { profileRuntime } from './model.mjs'
import { localFailure, withResource } from './resource.mjs'
import { providerCatalog, persistable } from './catalog-transport.mjs'
const protocols = ['openai-completions', 'openai-responses', 'anthropic-messages', 'gemini', 'bedrock']
const validId = (v) =>
  typeof v === 'string' &&
  /^[a-zA-Z0-9][\w.-]{0,95}$/.test(v) &&
  !['constructor', 'prototype', '__proto__'].includes(v)
const fail = (code, msg) => {
  throw localFailure(code, msg)
}
const sha = (s) => createHash('sha256').update(JSON.stringify(s)).digest('hex')
function endpoint(raw, forSave = false) {
  if (!raw) return null
  try {
    const u = new URL(raw)
    if (u.username || u.password || u.search || u.hash || !['http:', 'https:'].includes(u.protocol))
      throw Error()
    if (forSave && u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
      throw Error()
    return u.href
  } catch {
    if (forSave)
      fail('INVALID_PROVIDER_ENDPOINT', '請使用 HTTPS 或本機 HTTP 端點，網址不可含金鑰或查詢參數。')
    return null
  }
}
// The shipped file runtime derives this reference for setApiKey. Check every
// projected row, including inherited defaults and custom environment references.
// Keep these references host-only. A mismatch must never overwrite another profile.
function credentialSlot(id) {
  const normalized =
    id
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_|_$/g, '') || 'PROVIDER'
  return (/^[0-9]/.test(normalized) ? 'PROVIDER_' : '') + normalized + '_API_KEY'
}
function writable(row) {
  // An environment value shadows file writes even before the first file binding.
  return row.auth?.writable !== false && !process.env[credentialSlot(row.id)]?.trim()
}
function credentialConflicts(rows) {
  const owners = new Map()
  for (const row of rows) {
    const generated = row.oauthProvider || row.oauthAccountId ? undefined : credentialSlot(row.id)
    for (const slot of [generated, row.apiKeyEnv?.toUpperCase()]) {
      if (!slot) continue
      owners.set(slot, owners.has(slot) && owners.get(slot) !== row.id ? null : row.id)
    }
  }
  return (id) => {
    const key = credentialSlot(id)
    return owners.has(key) && owners.get(key) !== id
  }
}
const sharedSlot = '這個連線 ID 與其他連線共用金鑰名稱。請使用不同的連線 ID，原設定會保留。'
// The runtime replaces its credential document atomically. Bind revisions to file
// identity, never the value, its hash, or its length. No sidecar counter is needed.
async function credentialGeneration(settingsPath) {
  try {
    const s = await stat(path.join(path.dirname(settingsPath), 'credentials.json'), { bigint: true })
    return [s.dev, s.ino, s.mtimeNs, s.ctimeNs].join('/')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    fail('PROVIDER_KEY_UNAVAILABLE', '無法核對金鑰設定，請重新讀取。')
  }
}
function project(row, generation, conflict = false) {
  const models = (row.models ?? []).map((m) => ({ id: m.id, name: m.name ?? m.id })),
    url = endpoint(row.baseURL),
    hasValidId = validId(row.id)
  return {
    id: row.id,
    name: row.displayName || row.id,
    protocol: row.protocol,
    url,
    models,
    configured: !!row.configured,
    ...(!hasValidId && { readOnlyReason: '此連線 ID 只能檢視，請另建符合命名規則的連線。' }),
    renameWritable: hasValidId && !!row.renameWritable,
    credential: row.auth?.configured === true,
    credentialWritable: hasValidId && !conflict && writable(row),
    ...(conflict && { credentialIssue: sharedSlot }),
    subscription: row.oauthProvider === 'openai-codex' || !!row.oauthAccountId,
    defaultModel: row.selectedDefaultModel ?? null,
    revision: sha([
      row.id,
      row.displayName,
      row.protocol,
      row.baseURL ?? null,
      row.modelsURL ?? null,
      row.models,
      row.oauthAccountId ? null : generation,
      row.apiKeyEnv ?? null,
      row.auth?.writable ?? null,
      row.oauthProvider ?? null,
      row.oauthAccountId ?? null,
      models,
      row.auth?.configured,
      row.configured,
      row.renameWritable,
      row.selectedDefaultModel ?? null,
    ]),
  }
}
const readModels = (ids) => {
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.some((v) => typeof v !== 'string' || !v.trim() || v.trim() !== v || v.length > 256)
  )
    fail('MODEL_ID_INVALID', '請輸入模型識別碼。')
  return [...new Set(ids)].map((id) => ({ id }))
}
export function providerSettings(load) {
  const offers = new Map()
  const running = new Map()
  async function readRows(r, settingsPath) {
    const rows = await r.directory()
    // The directory includes migrated TUI entries. patchProvider only accepts
    // providers present in the public store's canonical LLM mutation base.
    const { SettingsStore } = await load('settings')
    const store = SettingsStore && new SettingsStore({ path: settingsPath })
    await store?.load()
    const providers = store?.getSectionMutationBase?.('llm')?.providers ?? {}
    return rows.map((row) => ({
      ...row,
      catalogHeaders: providers[row.id]?.headers,
      renameWritable:
        !!row.configured && !row.oauthProvider && !row.oauthAccountId && Object.hasOwn(providers, row.id),
    }))
  }
  async function projectDirectory(r, settingsPath) {
    const generation = await credentialGeneration(settingsPath)
    const rows = await readRows(r, settingsPath)
    if (generation !== (await credentialGeneration(settingsPath)))
      fail('PROVIDER_CHANGED', '讀取時金鑰設定已更新，請重新讀取。')
    const conflict = credentialConflicts(rows)
    return {
      protocols,
      rows: rows.map((row) =>
        project(row, generation, !(row.oauthProvider || row.oauthAccountId) && conflict(row.id)),
      ),
    }
  }
  async function list() {
    const settingsPath = (await load('settings')).resolveSettingsPath()
    return projectDirectory(await profileRuntime(load, settingsPath), settingsPath)
  }
  async function discover({ id, revision }) {
    if (!validId(id) || typeof revision !== 'string') fail('INVALID_PROVIDER_ID', '請先選擇一個連線。')
    const settingsPath = (await load('settings')).resolveSettingsPath()
    const runtime = await profileRuntime(load, settingsPath)
    async function current() {
      const before = await credentialGeneration(settingsPath)
      const rows = await readRows(runtime, settingsPath)
      const row = rows.find((r) => r.id === id)
      if (
        !row ||
        project(row, before).revision !== revision ||
        before !== (await credentialGeneration(settingsPath))
      )
        fail('PROVIDER_CHANGED', '連線已變更，請重新讀取。')
      if (credentialConflicts(rows)(id)) fail('PROVIDER_KEY_CONFLICT', sharedSlot)
      return row
    }
    const row = await current()
    if (!protocols.includes(row.protocol) || row.oauthProvider || row.oauthAccountId)
      fail('CATALOG_UNAVAILABLE', '請使用對應的模型管理入口。')
    const controller = new AbortController()
    running.get(id)?.abort()
    running.set(id, controller)
    offers.delete(id)
    const signal = load.signal ? AbortSignal.any([load.signal, controller.signal]) : controller.signal
    try {
      const models = await providerCatalog(load, row, settingsPath, signal)
      await current()
      signal.throwIfAborted()
      const version = sha([id, revision, models])
      offers.set(id, { revision, version, models, expires: Date.now() + 600000 })
      return { version, models: structuredClone(models) }
    } finally {
      if (running.get(id) === controller) running.delete(id)
    }
  }
  async function change(input) {
    const p = structuredClone(input)
    if (!p || !validId(p.id)) fail('INVALID_PROVIDER_ID', '連線 ID 只能使用字母、數字、點、底線及連字號。')
    // Every Neo window using the same credentials directory shares this outer
    // lease. The runtime retains its own per-call locks on the two files.
    const settingsPath = (await load('settings')).resolveSettingsPath()
    const locks = await load('fs-lock')
    const lease = await locks
      .acquireSessionLock({
        lockPath: path.join(path.dirname(settingsPath), '.neo-provider-changes.lock'),
        deadlineMs: 10000,
      })
      .catch((e) => {
        if (e instanceof locks.SessionLockConflictError)
          fail('PROVIDER_BUSY', '另一個視窗正在更新連線，請稍後再試。')
        throw e
      })
    let cleanup,
      keyMayHaveChanged = false
    async function writeKey(r, generation) {
      try {
        await r.setApiKey(p.id, p.value)
        keyMayHaveChanged = true
      } catch (error) {
        // The file may have been published before binding its reference failed.
        // Compare while we still hold the lease, before another window can write.
        const current = await credentialGeneration(settingsPath).catch(() => undefined)
        keyMayHaveChanged = generation !== current
        throw error
      }
    }
    async function close() {
      try {
        await lease.release()
      } catch {
        cleanup = localFailure('PROVIDER_RELEASE_FAILED', '無法確認已釋放連線設定鎖。')
        throw cleanup
      }
    }
    try {
      return await withResource({ close }, async () => {
        load.signal?.throwIfAborted()
        const r = await profileRuntime(load, settingsPath)
        await apply(r, p, settingsPath, writeKey)
        return projectDirectory(r, settingsPath)
      })
    } catch (error) {
      if (!keyMayHaveChanged) throw error
      const warning = localFailure(
        'PROVIDER_KEY_UNCONFIRMED',
        '金鑰檔可能已更新，但無法確認連線設定。請重新讀取並核對，系統不會自動重送金鑰。',
      )
      if (!cleanup) throw warning
      throw Object.assign(new AggregateError([warning, cleanup], warning.message, { cause: warning }), {
        code: warning.code,
        publicMessage: warning.publicMessage,
        cleanupCode: cleanup.code,
      })
    }
  }
  async function apply(r, p, settingsPath, writeKey) {
    const generation = await credentialGeneration(settingsPath)
    const rows = await readRows(r, settingsPath),
      row = rows.find((v) => v.id === p.id)
    if (p.action === 'create') {
      if (row) fail('PROVIDER_ALREADY_EXISTS', '這個連線 ID 已存在。請選擇既有連線，或使用其他 ID。')
      if (credentialConflicts(rows)(p.id)) fail('PROVIDER_KEY_CONFLICT', sharedSlot)
      if (
        !protocols.includes(p.protocol) ||
        typeof p.name !== 'string' ||
        !p.name.trim() ||
        p.name.length > 128
      )
        fail('PROVIDER_FIELDS_INVALID', '請核對顯示名稱與協議。')
      const baseURL = endpoint(p.url, true),
        models = Array.isArray(p.models) && !p.models.length ? [] : readModels(p.models)
      if (!baseURL && !['bedrock', 'gemini'].includes(p.protocol))
        fail('INVALID_PROVIDER_ENDPOINT', '此協議需要端點網址。')
      await r.createProvider(p.id, {
        displayName: p.name.trim(),
        protocol: p.protocol,
        ...(baseURL && { baseURL }),
        models,
      })
    } else {
      if (!row || p.revision !== project(row, generation).revision)
        fail('PROVIDER_CHANGED', '連線或金鑰設定已更新，請重新讀取。')
      if (row.oauthAccountId || row.oauthProvider)
        fail('BILLING_IS_SUBSCRIPTION', '訂閱帳號請從 Coding Plan 管理。')
      if (p.action === 'credential') {
        if (credentialConflicts(rows)(p.id)) fail('PROVIDER_KEY_CONFLICT', sharedSlot)
        if (!writable(row)) fail('PROVIDER_KEY_READ_ONLY', '金鑰由執行環境管理，無法從這裡變更。')
        if (
          typeof p.value !== 'string' ||
          !p.value.trim() ||
          p.value.length > 16384 ||
          /[\r\n\0]/.test(p.value)
        )
          fail('CREDENTIAL_INVALID', '請輸入有效的 API 金鑰。')
        await writeKey(r, generation)
      } else if (p.action === 'catalog') {
        const offer = offers.get(p.id)
        if (
          !offer ||
          offer.revision !== p.revision ||
          offer.version !== p.version ||
          Date.now() >= offer.expires
        )
          fail('CATALOG_CHANGED', '清單已更新，請重新取得可用模型。')
        const byId = new Map(offer.models.map((model) => [model.id, model]))
        const chosen = readModels(p.models)
        if (chosen.some(({ id }) => !byId.has(id))) fail('MODEL_ID_INVALID', '只能加入本次清單提供的模型。')
        const existing = new Set(row.models.map((item) => item.id))
        const additions = chosen
          .filter(({ id }) => !existing.has(id))
          .map(({ id }) => persistable(byId.get(id)))
        if (additions.length) await r.addModels(p.id, additions)
        offers.delete(p.id)
      } else if (p.action === 'models') await r.addModels(p.id, readModels(p.models))
      else if (p.action === 'default') {
        if (!row.models.some((m) => m.id === p.model))
          fail('MODEL_ID_INVALID', '請選擇這條連線已登記的模型。')
        await r.setDefaultModel({ provider: p.id, model: p.model })
      } else if (p.action === 'rename') {
        if (!row.renameWritable) fail('PROVIDER_RENAME_READ_ONLY', '這個連線的顯示名稱為唯讀，原設定會保留。')
        if (typeof p.name !== 'string' || !p.name.trim() || p.name.length > 128)
          fail('PROVIDER_FIELDS_INVALID', '請輸入顯示名稱。')
        await r.patchProvider(p.id, { displayName: p.name.trim() })
      } else fail('PROVIDER_CHANGE_INVALID', '不支援這項連線操作。')
    }
  }
  return { list, change, discover }
}
