import { randomUUID } from 'node:crypto'
import {
  codingSubscriptions,
  localFailure,
  openLocalSettings,
  withResource,
} from '@ih-neo/local-session'
import { closeSystemFetch } from '@ih-neo/http-transport'
import { projectCatalog } from './project-navigation.mjs'
import { settingsTargets } from './settings-targets.mjs'
import { conversationFinder } from './conversation-search.mjs'
import {
  COMPUTER_USE_CONTROL_EXTENSION_PACKAGE,
  COMPUTER_USE_EXTENSION_PACKAGE,
} from './computer-use.mjs'

// The same profile is used before and after choosing a folder. Neither route needs a session.
export function connectionRequests(local, emit, invalidate = () => {}) {
  function modelsChanged() {
    invalidate()
    emit({ type: 'models/changed' })
  }
  const subscriptions = codingSubscriptions(local.load, () => {
    emit({ type: 'coding-plans/changed' })
    modelsChanged()
  })
  const routes = new Map([
    ['settings/providers', () => local.providerSettings.list()],
    ['settings/model', (p) => local.providerSettings.getModel(p)],
    ['settings/discover-models', (p) => local.providerSettings.discover(p)],
    [
      'settings/change-provider',
      async (p) => {
        try {
          const result = await local.providerSettings.change(p)
          modelsChanged()
          return result
        } catch (error) {
          // Removing local credentials can fail after the route was removed.
          if (error.code === 'PROVIDER_REMOVE_UNCONFIRMED') modelsChanged()
          throw error
        }
      },
    ],
    ['coding-plans/read', () => subscriptions.read()],
    ['coding-plans/change', (p) => subscriptions.action(p.action, p.account, p.context)],
  ])
  return { subscriptions, routes }
}

// No workspace, runner, scheduler or model directory is opened for the start screen.
export async function createHomeHost(config, emit, onProcessTransport) {
  const local = await openLocalSettings(config)
  const windowId = randomUUID()
  // Settings for another workspace still list the computer-use opt-in; enabling
  // it only takes effect when a real session host opens that workspace.
  const targets = settingsTargets(config, local, emit, [
    COMPUTER_USE_EXTENSION_PACKAGE,
    COMPUTER_USE_CONTROL_EXTENSION_PACKAGE,
  ])
  const { subscriptions, routes } = connectionRequests(local, emit, targets.invalidateModels)
  const pending = new Set()
  const changes = new Set()
  let ownsLogin = false
  let catalog, transport, closing
  const transportClosure = {
    closeSystemFetch,
  }
  const finder = conversationFinder(config, null, { list: () => request('navigation/list') }, emit)
  async function request(kind, params = {}) {
    if (kind.startsWith('search/')) return finder.request(kind, params)
    if (kind === 'bootstrap')
      return { mode: 'home', workspace: null, windowId, nodeVersion: process.versions.node }
    // Only the main process calls this, after preventing new changes. Let a
    // saved model choice reach disk before the first workspace reads it.
    if (kind === 'home/prepare') {
      await Promise.all([...changes])
      return { pendingLogin: ownsLogin && (await subscriptions.read()).status === 'pending' }
    }
    if (kind === 'navigation/list' || kind === 'navigation/resolve') {
      catalog ??= projectCatalog(local.storage, config.desktopHome, local.storageId)
      return kind === 'navigation/list' ? catalog.list() : catalog.resolve(params.folderId)
    }
    if (targets.handles(kind)) return targets.request(kind, params)
    if (kind === 'usage/save-prices') {
      const saved = await local.prices.save(params.revision, params.catalog, params.priceStamp)
      emit({ type: 'usage/prices-changed', revision: saved.revision })
      return saved
    }
    const handle = routes.get(kind)
    if (!handle) throw localFailure('WORKSPACE_REQUIRED', '請先開啟工作區。')
    if (onProcessTransport && (kind === 'settings/discover-models' || kind === 'coding-plans/change')) {
      transport ??= Promise.resolve(transportClosure)
        .then(onProcessTransport)
        .catch((cause) => {
          transport = undefined
          throw cause
        })
      await transport
    }
    return handle(params)
  }
  return {
    async request(kind, params) {
      if (closing) throw localFailure('HOST_CLOSED', 'The desktop host closed.')
      const work = request(kind, params)
      pending.add(work)
      if (
        kind === 'coding-plans/change' ||
        kind === 'settings/change-provider' ||
        kind === 'usage/save-prices' ||
        (targets.handles(kind) && kind !== 'navigation/sessions' && kind !== 'settings/prices')
      )
        changes.add(work)
      try {
        const result = await work
        if (kind === 'coding-plans/change' && ['start', 'cancel'].includes(params?.action))
          ownsLogin = params.action === 'start' && result.status === 'pending'
        return result
      } finally {
        pending.delete(work)
        changes.delete(work)
      }
    },
    close() {
      return (closing ??= withResource(local, async () => {
        await withResource(targets, async () => {
          await finder.close()
          await Promise.allSettled(pending)
          await subscriptions.close()
        })
      }))
    },
  }
}
