import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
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
const projectModel = (m) => ({ id: m.id, name: m.name ?? m.id })
function project(row, generation, conflict = false) {
  const models = (row.models ?? []).map(projectModel),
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
    ...(row.removal && { removal: row.removal }),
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
      // Hidden overrides (including prompt cache settings) also belong to the
      // configuration the user saw before confirming a removal.
      row.savedProvider,
      row.auth?.configured,
      row.configured,
      row.renameWritable,
      row.removal,
      row.videoAudioModel,
      row.selectedDefaultModel ?? null,
      row.selectedDefaultReasoningEffort,
    ]),
  }
}
const validModelId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 256 && id.trim() === id
const readModels = (ids) => {
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => !validModelId(id)))
    fail('MODEL_ID_INVALID', '請輸入模型識別碼。')
  return [...new Set(ids)].map((id) => ({ id }))
}
const modelFields = [
  'id',
  'name',
  'contextWindow',
  'inputTokenLimit',
  'outputTokenLimit',
  'maxTokens',
  'protocol',
  'inputModalities',
]
const controlCharacters = /[\u0000-\u001f\u007f]/
const canEditModels = (store, mutateSection) =>
  typeof mutateSection === 'function' &&
  typeof store?.loadObserved === 'function' &&
  typeof store.getSectionMutationBase === 'function' &&
  typeof store.getSectionRevision === 'function'
// Only canonical providers and model rows are writable. The directory also
// includes migrated TUI entries, templates and inherited input modalities.
function attachSettings(row, llm, editable, conflict) {
  const providers = llm?.providers ?? {}
  const saved = Object.hasOwn(providers, row.id) ? providers[row.id] : undefined
  const subscription =
    row.oauthProvider || row.oauthAccountId || saved?.oauthProvider || saved?.oauthAccountId
  const renameWritable = !!row.configured && !!saved && !subscription
  // Only a private key saved under this route's own generated reference belongs
  // to the connection. Never follow custom, shared or environment references.
  const ownsKey =
    !conflict &&
    row.auth?.source === 'file' &&
    row.auth.configured &&
    writable(row) &&
    row.apiKeyEnv === credentialSlot(row.id)
  const removal =
    editable &&
    !subscription &&
    validId(row.id) &&
    (ownsKey ? 'with-key' : row.configured ? 'connection' : undefined)
  return {
    ...row,
    catalogHeaders: saved?.headers,
    renameWritable,
    removal,
    savedProvider: editable && renameWritable && validId(row.id) ? saved : undefined,
  }
}
function checkProvider(row, generation, revision) {
  if (!row || revision !== project(row, generation).revision)
    fail('PROVIDER_CHANGED', '連線或金鑰設定已更新，請重新讀取。')
  if (row.oauthAccountId || row.oauthProvider)
    fail('BILLING_IS_SUBSCRIPTION', '訂閱帳號請從 Coding Plan 管理。')
}
function locateModel(row, model) {
  const listed = row.models.find((m) => m.id === model)
  if (!listed) fail('MODEL_ID_INVALID', '請選擇這條連線已登記的模型。')
  // A merged directory can hide duplicate IDs or include a template-only model.
  const saved = row.savedProvider?.models ?? []
  const index = saved.findIndex((m) => m.id === model)
  return { listed, index: index === saved.findLastIndex((m) => m.id === model) ? index : -1 }
}
async function editModel(row, { model, fields }, { store, mutateSection, defaultModel }) {
  const { index } = locateModel(row, model)
  if (index < 0) fail('MODEL_READ_ONLY', '這個模型沒有可單獨編輯的設定。')
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.keys(fields).length)
    fail('MODEL_FIELDS_INVALID', '請輸入要變更的模型設定。')

  const ops = []
  for (let [key, value] of Object.entries(fields)) {
    if (!modelFields.includes(key)) fail('MODEL_FIELDS_INVALID', '不支援這個模型欄位。')
    if (key === 'id') {
      if (!validModelId(value) || controlCharacters.test(value))
        fail('MODEL_ID_INVALID', '請輸入有效的模型識別碼。')
      if (value !== model && row.models.some((m) => m.id === value))
        fail('MODEL_ALREADY_EXISTS', '這條連線已有相同識別碼的模型。')
    }
    if (key === 'name' && value !== null) {
      if (typeof value !== 'string' || !value.trim() || value.length > 128 || controlCharacters.test(value))
        fail('MODEL_FIELDS_INVALID', '請輸入有效的模型顯示名稱。')
      value = value.trim()
    }
    if (key === 'inputModalities' && value !== null) {
      if (
        !Array.isArray(value) ||
        !value.length ||
        value.includes(undefined) ||
        new Set(value).size !== value.length
      )
        fail('MODEL_FIELDS_INVALID', '請選擇模型支援的輸入類型。')
    }
    const path = ['providers', row.id, 'models', String(index), key]
    ops.push(value === null ? { op: 'unset', path } : { op: 'set', path, value })
  }
  if (fields.id && fields.id !== model && defaultModel.provider === row.id && defaultModel.model === model)
    ops.push({ op: 'set', path: ['defaultModel', 'model'], value: fields.id })

  // setModel can't rename a row. Validate all limits and enums through the gateway schema
  // and commit the field edits and default selection together under one section revision.
  try {
    await mutateSection('llm', ops, store, store.getSectionRevision('llm'))
  } catch (error) {
    if (error.code === 'settings-section-conflict') fail('PROVIDER_CHANGED', '連線已變更，請重新讀取。')
    if (error.code === 'settings-section-validation')
      fail('MODEL_FIELDS_INVALID', '請核對模型協議與輸入類型，各項 token 上限須為正整數。')
    throw error
  }
}
async function acquireProviderLock(locks, lockPath) {
  try {
    const lease = await locks.acquireSessionLock({ lockPath, deadlineMs: 10000 })
    return {
      async close() {
        try {
          await lease.release()
        } catch {
          fail('PROVIDER_RELEASE_FAILED', '無法確認已釋放連線設定鎖。')
        }
      },
    }
  } catch (e) {
    if (e instanceof locks.SessionLockConflictError)
      fail('PROVIDER_BUSY', '另一個視窗正在更新連線，請稍後再試。')
    throw e
  }
}
// The settings package documents .provider.lock for read-dependent writes.
// Match provider-runtime/file's canonical ordering, including shared credentials.
async function withProviderFiles(locks, settingsPath, task) {
  const files = [settingsPath, path.join(path.dirname(settingsPath), 'credentials.json')]
  const paths = files.map((file) => {
    const absolute = path.resolve(file)
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute
  })
  const ordered = [...new Set(paths)].sort()
  async function run(index) {
    if (index === ordered.length) return task()
    const lease = await acquireProviderLock(locks, ordered[index] + '.provider.lock')
    return withResource(lease, () => run(index + 1))
  }
  return run(0)
}
async function removeSavedProvider(row, llm, store, mutateSection, keys, settingsPath, generation) {
  const ops = [{ op: 'unset', path: ['providers', row.id] }]
  if (llm.defaultModel?.provider === row.id) ops.push({ op: 'unset', path: ['defaultModel'] })
  if (llm.videoAudio?.provider === row.id) ops.push({ op: 'unset', path: ['videoAudio'] })
  try {
    await mutateSection('llm', ops, store, store.getSectionRevision('llm'))
    if (keys) {
      try {
        await keys.unset(row.apiKeyEnv)
      } catch (error) {
        // A read-only credentials file must not strand the key without its
        // connection. Restore only our own write, never a concurrent edit.
        const removed = store.getSectionMutationBase('llm')
        const revision = store.getSectionRevision('llm')
        await store.loadObserved()
        if (
          generation !== (await credentialGeneration(settingsPath)) ||
          revision !== store.getSectionRevision('llm') ||
          !isDeepStrictEqual(removed, store.getSectionMutationBase('llm'))
        )
          throw error
        if (!isDeepStrictEqual(removed, llm))
          await store.set({ llm }, { section: 'llm', expectedRevision: revision })
        fail('PROVIDER_REMOVE_RETRY', '無法清除專用金鑰，已保留連線設定。請稍後重試。')
      }
    }
    // An older entry for the same ID would otherwise reappear on reload.
    if (row.configured) await store.dropLegacyTuiProvider?.(row.id)
  } catch (error) {
    if (error.code === 'PROVIDER_REMOVE_RETRY') throw error
    if (error.code === 'settings-section-conflict') fail('PROVIDER_CHANGED', '連線已變更，請重新讀取。')
    fail('PROVIDER_REMOVE_UNCONFIRMED', '無法確認供應商設定和本機金鑰是否已完整移除，請重新整理後核對。')
  }
}
export function providerSettings(load) {
  const offers = new Map()
  const running = new Map()
  async function readRows(r, settingsPath) {
    const generation = await credentialGeneration(settingsPath)
    const rows = await r.directory()
    const { SettingsStore, mutateSection } = await load('settings')
    const store = SettingsStore && new SettingsStore({ path: settingsPath })
    await store?.load()
    const llm = store?.getSectionMutationBase?.('llm')
    const editable = canEditModels(store, mutateSection)
    if (generation !== (await credentialGeneration(settingsPath)))
      fail('PROVIDER_CHANGED', '讀取時金鑰設定已更新，請重新讀取。')
    const conflict = credentialConflicts(rows)
    return {
      generation,
      rows: rows.map((row) => attachSettings(row, llm, editable, conflict(row.id))),
    }
  }
  async function changeSavedProvider(r, p, settingsPath, locks) {
    const { SettingsStore, mutateSection } = await load('settings')
    const store = SettingsStore && new SettingsStore({ path: settingsPath })
    const removing = p.action === 'remove'
    if (removing && !canEditModels(store, mutateSection))
      fail('PROVIDER_READ_ONLY', '這個供應商沒有可移除的本機設定。')
    if (!canEditModels(store, mutateSection)) fail('MODEL_READ_ONLY', '目前的執行環境不支援編輯模型。')
    // directory() takes the same two leases itself. Bind its effective view
    // to unchanged source files across the handoff, never call it inside the locks.
    const generation = await credentialGeneration(settingsPath)
    const { stamp: before } = await store.loadObserved()
    const rows = await r.directory()
    const listed = rows.find((row) => row.id === p.id)
    return withProviderFiles(locks, settingsPath, async () => {
      load.signal?.throwIfAborted()
      const { stamp: current } = await store.loadObserved()
      if (
        !listed ||
        (!removing && before.kind !== 'present') ||
        current.kind !== before.kind ||
        before.sha256 !== current.sha256 ||
        generation !== (await credentialGeneration(settingsPath))
      )
        fail('PROVIDER_CHANGED', '連線或金鑰設定已更新，請重新讀取。')
      const llm = store.getSectionMutationBase('llm')
      const row = attachSettings(listed, llm, true, credentialConflicts(rows)(p.id))
      checkProvider(row, generation, p.revision)
      if (removing) {
        if (!row.removal || (!row.renameWritable && row.configured && !store.dropLegacyTuiProvider))
          fail('PROVIDER_READ_ONLY', '這個供應商沒有可移除的本機設定。')
        // Directory and credentials are already locked here. Calling the file
        // runtime again would deadlock. Commit all model references together.
        const keys =
          row.removal === 'with-key'
            ? (await load('credentials')).createCredentialStore(
                path.join(path.dirname(settingsPath), 'credentials.json'),
              )
            : null
        running.get(row.id)?.abort()
        offers.delete(row.id)
        return removeSavedProvider(row, llm, store, mutateSection, keys, settingsPath, generation)
      }
      await editModel(row, p, { store, mutateSection, defaultModel: llm.defaultModel })
    })
  }
  async function projectDirectory(r, settingsPath) {
    const { rows, generation } = await readRows(r, settingsPath)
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
  async function getModel({ id, revision, model }) {
    const settingsPath = (await load('settings')).resolveSettingsPath()
    const { rows, generation } = await readRows(await profileRuntime(load, settingsPath), settingsPath)
    const row = rows.find((r) => r.id === id)
    if (!row || project(row, generation).revision !== revision)
      fail('PROVIDER_CHANGED', '連線已變更，請重新讀取。')
    const { listed, index } = locateModel(row, model)
    if (index < 0) return projectModel(listed)
    const saved = row.savedProvider.models[index]
    const fields = Object.fromEntries(
      modelFields.filter((k) => Object.hasOwn(saved, k)).map((k) => [k, saved[k]]),
    )
    return { ...projectModel(listed), fields }
  }
  async function discover({ id, revision }) {
    if (!validId(id) || typeof revision !== 'string') fail('INVALID_PROVIDER_ID', '請先選擇一個連線。')
    const settingsPath = (await load('settings')).resolveSettingsPath()
    const runtime = await profileRuntime(load, settingsPath)
    async function current() {
      const { rows, generation } = await readRows(runtime, settingsPath)
      const row = rows.find((r) => r.id === id)
      if (!row || project(row, generation).revision !== revision)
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
    const lease = await acquireProviderLock(
      locks,
      path.join(path.dirname(settingsPath), '.neo-provider-changes.lock'),
    )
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
        await lease.close()
      } catch (error) {
        cleanup = error
        throw cleanup
      }
    }
    try {
      return await withResource({ close }, async () => {
        load.signal?.throwIfAborted()
        const r = await profileRuntime(load, settingsPath)
        if (p.action === 'edit-model' || p.action === 'remove')
          await changeSavedProvider(r, p, settingsPath, locks)
        else await apply(r, p, settingsPath, writeKey)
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
    const { rows, generation } = await readRows(r, settingsPath)
    const row = rows.find((v) => v.id === p.id)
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
      checkProvider(row, generation, p.revision)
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
  return { list, change, discover, getModel }
}
