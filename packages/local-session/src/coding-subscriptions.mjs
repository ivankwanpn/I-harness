import path from 'node:path'
import { createHash } from 'node:crypto'
import { subscriptionRevision, watchSubscription } from './subscription-watch.mjs'
import { profileRuntime } from './model.mjs'
import { onlyAccount, subscriptionProfile as profileId } from './subscription-route.mjs'
import { subscriptionContexts } from './subscription-context.mjs'
import { localFailure } from './resource.mjs'
import { codexCatalog, codexCatalogVersion, persistable } from './catalog-transport.mjs'
import { systemFetch } from '@ih-neo/http-transport'
import { acquireSessionLock } from '@ih-neo/fs-lock'
import { createCodexManagement } from '@ih-neo/codex-subscription'
import { resolveSettingsPath } from '@ih-neo/provider-config'
const hash = (s) => createHash('sha256').update(s).digest('hex')
const failure = () => localFailure('SUBSCRIPTION_UNAVAILABLE', '訂閱服務目前無法完成這個操作。')
/** Accounts stay with the Neo subscription service. Only presentation fields cross into the renderer. */
export function codingSubscriptions(load, changed = () => {}) {
  let current,
    opening,
    watcher,
    closed = false
  let refreshTask,
    pendingSync,
    limits,
    lastRefresh,
    lastFailure,
    refreshController,
    generation = 0
  const routeFor = (rows, id) =>
    rows.find(
      (row) => row.id === profileId(id) && row.oauthAccountId === id && row.oauthProvider === 'openai-codex',
    )
  const fingerprint = (row) => hash(JSON.stringify(row ? [row.id, row.oauthAccountId, row.models] : null))
  function reset() {
    generation++
    limits = undefined
    refreshController?.abort()
    lastRefresh = undefined
    lastFailure = undefined
  }
  function withCatalog(state, models) {
    const latest = limits?.account === state.account ? limits.rows : undefined
    return {
      ...state,
      linked: true,
      catalogVersion: codexCatalogVersion,
      models: models.map(({ id, name }) => ({ id, name: name ?? id })),
      contexts: models.flatMap(({ id, contextWindow }) => {
        if (!Number.isSafeInteger(contextWindow) || contextWindow < 1) return []
        const offer = latest?.get(id)
        return [
          {
            id,
            current: contextWindow,
            ...(offer?.maximumContextWindow && {
              standard: offer.contextWindow,
              maximum: offer.maximumContextWindow,
            }),
          },
        ]
      }),
    }
  }
  async function service() {
    if (closed) throw failure()
    if (!opening)
      opening = (async () => {
        const settings = resolveSettingsPath()
        const directory = path.join(path.dirname(settings), 'coding-plans', 'openai-codex')
        current = createCodexManagement({ directory })
        if (closed) {
          await current.close()
          throw failure()
        }
        return { manager: current, directory }
      })().catch((e) => {
        opening = undefined
        throw e
      })
    return opening
  }
  const publicState = (s) => ({
    provider: 'openai-codex',
    status: s.status,
    account: s.accountId ? hash(s.accountId) : null,
    label: s.email ?? null,
    plan: s.plan ?? null,
    ...(Number.isSafeInteger(s.availableCount) &&
      s.availableCount >= 0 && { availableCount: s.availableCount }),
    ...(s.creditBalance?.balance != null &&
      Number.isFinite(Number(s.creditBalance.balance)) && {
        creditBalance: { balance: String(s.creditBalance.balance) },
      }),
    windows: (s.windows ?? []).map((w) => ({
      name: w.name,
      usedPercent: w.usedPercent,
      resetsAt: w.resetsAt ?? null,
    })),
    // The Neo state is safe account/usage only; the model catalog comes from the linked provider route.
    models: [],
    ...(s.login?.verificationUrl === 'https://auth.openai.com/codex/device' && {
      login: { code: s.login.userCode, url: s.login.verificationUrl },
    }),
  })
  async function read() {
    const { manager, directory } = await service()
    const baseline = watcher ? undefined : await subscriptionRevision(directory)
    const managed = await manager.state()
    const state = publicState(managed)
    if (closed) throw failure()
    if (!watcher && !closed) {
      try {
        watcher = watchSubscription(directory, baseline, changed, () => {
          watcher = undefined
        })
      } catch {}
    }
    if (state.account && state.status === 'connected') {
      const route = await profileRuntime(load)
        .then((r) => r.directory())
        .then((rows) => routeFor(rows, managed.accountId))
        .catch(() => undefined)
      if (route) Object.assign(state, withCatalog(state, route.models))
      state.catalogVersion = codexCatalogVersion
      if (lastFailure?.account === state.account) state.catalogIssue = lastFailure.message
    }
    return state
  }
  async function sync(account, allowCreate, change) {
    const start = generation
    const { manager } = await service()
    const original = await manager.state()
    const id = original.accountId
    if (!id || original.status !== 'connected' || hash(id) !== account)
      throw localFailure('SUBSCRIPTION_CHANGED', '登入狀態已改變，請重新讀取。')
    const stillSelected = async () => {
      const check = await manager.state()
      if (closed || start !== generation || check.accountId !== id || check.status !== 'connected')
        throw localFailure('SUBSCRIPTION_CHANGED', '訂閱帳號已變更，未套用舊清單。')
      return check
    }
    const controller = new AbortController()
    refreshController = controller
    const settingsPath = resolveSettingsPath()
    const before = await (await profileRuntime(load, settingsPath)).directory()
    const profile = routeFor(before, id)
    const active = onlyAccount(before, id)
    if (profile && active !== profile)
      throw localFailure('SUBSCRIPTION_CHANGED', '訂閱帳號或可用模型已變更，請重新整理。')
    const initial = fingerprint(profile)
    if (!allowCreate && !routeFor(before, id))
      throw localFailure('SUBSCRIPTION_CHANGED', '原訂閱連線已移除。')
    if (before.some((row) => row.id === profileId(id)) && !routeFor(before, id))
      throw localFailure('PROVIDER_CHANGED', '此連線屬於其他帳號。')
    await stillSelected()
    const catalog = await codexCatalog(load, manager, id, controller.signal)
    const offers = new Map(catalog.map((m) => [m.id, m]))
    const incoming = catalog.map(persistable)
    if (change) {
      const selected = offers.get(change.id)
      if (
        !selected?.contextWindow ||
        !selected.maximumContextWindow ||
        !routeFor(before, id)?.models.some((m) => m.id === change.id && m.contextWindow === change.current)
      )
        throw localFailure('CATALOG_CONTEXT_CHANGED', '模型上下文已變更或未回報上限，請重新整理。')
    }
    await stillSelected()
    const lease = await acquireSessionLock({
      lockPath: path.join(path.dirname(settingsPath), '.neo-provider-changes.lock'),
      deadlineMs: 10000,
    })
    try {
      const runtime = await profileRuntime(load, settingsPath)
      const rows = await runtime.directory()
      const route = routeFor(rows, id)
      const key = profileId(id)
      if (!route && rows.some((r) => r.id === key))
        throw localFailure('PROVIDER_CHANGED', '此連線屬於其他帳號。')
      if (!allowCreate && !route) throw localFailure('SUBSCRIPTION_CHANGED', '原訂閱連線已移除。')
      if (fingerprint(route) !== initial)
        throw localFailure('PROVIDER_CHANGED', '另一個視窗已更新模型清單，請重新讀取。')
      const selected = onlyAccount(rows, id)
      if (route && selected !== route)
        throw localFailure('SUBSCRIPTION_CHANGED', '訂閱帳號或可用模型已變更，請重新整理。')
      await stillSelected()
      const stored = new Map((route?.models ?? []).map((model) => [model.id, model]))
      const preferences = await subscriptionContexts(settingsPath, account)
      const models = incoming.map((model) => {
        const local = stored.get(model.id)
        if (!local) return model
        const extra = {}
        // A larger window is an explicit per-model choice. Never apply it
        // across accounts or raise it again on an automatic catalog refresh.
        const size = preferences.select(
          offers.get(model.id),
          local.contextWindow,
          change?.id === model.id ? change.mode : undefined,
        )
        if (size) extra.contextWindow = size
        for (const field of ['maxTokens', 'inputTokenLimit', 'outputTokenLimit']) {
          if (Number.isSafeInteger(local[field]) && local[field] > 0) extra[field] = local[field]
        }
        if (local.name && local.name !== local.id) extra.name = local.name
        return { ...model, ...extra }
      })
      const previous = route?.models.map((m) => persistable({ ...m, name: m.name ?? m.id }))
      await preferences.save()
      await stillSelected()
      if (!route)
        await runtime.createProvider(key, {
          displayName: 'ChatGPT 訂閱',
          protocol: 'openai-responses',
          oauthProvider: 'openai-codex',
          oauthAccountId: id,
          models,
        })
      else if (JSON.stringify(previous) !== JSON.stringify(models.map(persistable)))
        await runtime.replaceSubscriptionModels(key, id, models)
      const verified = await stillSelected()
      limits = { account, rows: offers }
      lastRefresh = { account, at: Date.now() }
      lastFailure = undefined
      if (!route || JSON.stringify(previous) !== JSON.stringify(models.map(persistable))) changed()
      // The committed catalog and its verified account already have everything
      // the UI needs. A second directory read could wait behind other windows.
      return withCatalog(publicState(verified), models)
    } finally {
      await lease.release()
    }
  }
  function refreshModels(account, allowCreate = false, change) {
    if (refreshTask?.account === account) {
      if (change) return refreshTask.result.then(() => refreshModels(account, allowCreate, change))
      return refreshTask.result
    }
    if (refreshTask) reset()
    const entry = { account }
    refreshTask = entry
    entry.result = sync(account, allowCreate, change)
      .catch((e) => {
        if (refreshTask === entry)
          lastFailure = { account, at: Date.now(), message: '未能更新訂閱模型，已保留上一次清單。' }
        throw e.publicMessage ? e : failure()
      })
      .finally(() => {
        if (refreshTask === entry) refreshTask = undefined
      })
    return entry.result
  }
  async function syncCurrent() {
    if (closed) return false
    // Ordinary local profiles never cause a network request. Only refresh an
    // existing route explicitly linked by its signed-in owner.
    const runtime = await profileRuntime(load)
    const rows = await runtime.directory()
    if (!rows.some((r) => r.oauthProvider === 'openai-codex' && r.oauthAccountId)) return false
    const { manager } = await service()
    const user = await manager.state()
    if (!user.accountId || user.status !== 'connected' || !routeFor(rows, user.accountId)) return false
    const account = hash(user.accountId)
    if (lastRefresh?.account === account && Date.now() - lastRefresh.at < 300000) return false
    if (lastFailure?.account === account && Date.now() - lastFailure.at < 30000) return false
    await refreshModels(account)
    return true
  }
  function syncLinked() {
    if (closed) return Promise.resolve(false)
    if (!pendingSync) {
      const run = syncCurrent().finally(() => {
        if (pendingSync === run) pendingSync = undefined
      })
      pendingSync = run
    }
    return pendingSync
  }
  async function action(type, key, context) {
    const { manager } = await service()
    if (type === 'start') {
      const existing = await manager.state()
      if (existing.status === 'connected' || existing.status === 'pending')
        throw localFailure('SUBSCRIPTION_ALREADY_ACTIVE', '目前已有連線或正在登入。更換帳號前請先登出。')
      reset()
      await manager.start()
    } else if (type === 'cancel') await manager.cancel()
    else if (type === 'use-models') return refreshModels(key, true)
    else if (type === 'set-context') {
      if (
        typeof context?.id !== 'string' ||
        !context.id.trim() ||
        !['maximum', 'default'].includes(context.mode) ||
        !Number.isSafeInteger(context.current) ||
        context.current <= 0
      )
        throw localFailure('CATALOG_CONTEXT_CHANGED', '模型上下文已變更或未回報上限，請重新整理。')
      return refreshModels(key, false, { id: context.id, mode: context.mode, current: context.current })
    } else {
      const original = await manager.state()
      if (!key || !original.accountId || hash(original.accountId) !== key)
        throw localFailure('SUBSCRIPTION_CHANGED', '帳號已變更，請重新確認。')
      if (type === 'refresh') await manager.refresh()
      else if (type === 'signout') {
        reset()
        await manager.signOut(original.accountId)
      } else throw failure()
    }
    changed()
    return read()
  }
  async function close() {
    closed = true
    reset()
    await refreshTask?.result.catch(() => {})
    watcher?.close()
    await opening?.catch(() => {})
    await current?.close()
  }
  // Only the predefined, account-bound Codex Responses route can receive this
  // request. The renderer never supplies an endpoint, headers or a bearer.
  async function postVideo(account, body, signal) {
    const { manager } = await service()
    const snapshot = await manager.state()
    if (!account || snapshot.accountId !== account || snapshot.status !== 'connected') throw failure()
    const auth = await manager.token(account, signal)
    signal.throwIfAborted()
    if (closed || !auth.accountId || !auth.accessToken || (await manager.state()).accountId !== account)
      throw failure()
    return systemFetch('https://chatgpt.com/backend-api/codex/responses', {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal,
      body,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: 'Bearer ' + auth.accessToken,
        'ChatGPT-Account-Id': auth.accountId,
        originator: 'i-harness',
        'User-Agent': 'I-Harness',
      },
    })
  }
  return { read, action, close, syncLinked, postVideo }
}
