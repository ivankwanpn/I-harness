import { localFailure } from '@ih-neo/local-session'
import { choiceOf } from './model-choice.mjs'
import { usageOverview } from './usage-overview.mjs'

const reject = (code, message) => {
  throw localFailure(code, message)
}
export function sessionName(id) {
  if (
    typeof id !== 'string' ||
    id.length > 200 ||
    !id.trim() ||
    /[\\/<>:"|?*\u0000-\u001f]/u.test(id) ||
    /[. ]$/.test(id) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)
  )
    reject('INVALID_SESSION_ID', 'Choose a session within this workspace.')
  return id
}

// This is the whole workspace settings surface. It has no conversation writer,
// permission grants, command execution, service launch or schedule creation.
export function workspacePreferences(ws, { signal, emit, selectedClient, fullAccess = false, onWait, wake }) {
  const overview = usageOverview(ws, signal)
  let usageQuery
  return async (kind, p = {}) => {
    if (kind === 'usage/cache-comparison') return ws.cacheComparison.status()
    if (kind === 'usage/configure-comparison') {
      const result = await ws.cacheComparison.configure(p, signal)
      emit({ type: 'usage/comparison-changed', revision: result.revision })
      return result
    }
    if (kind === 'usage/requests') {
      const { sessionId, ...query } = p
      return ws.usageRequests(sessionName(sessionId), query, signal)
    }
    if (kind === 'usage/overview') return overview.read(p)
    if (kind === 'usage/statistics') {
      if (!usageQuery) {
        const current = ws.usageStatistics(signal).finally(() => {
          if (usageQuery === current) usageQuery = undefined
        })
        usageQuery = current
      }
      return usageQuery
    }
    if (kind === 'usage/save-prices') {
      const result = await ws.prices.save(p.revision, p.catalog, p.priceStamp)
      usageQuery = undefined
      overview.close()
      emit({ type: 'usage/prices-changed', revision: result.revision })
      return result
    }
    if (kind === 'settings/role-models') return ws.teams.models.read()
    if (kind === 'settings/save-role-model') {
      const result = await ws.teams.models.save(
        p.revision,
        { role: p.role, selection: p.selection, effortOnly: p.effortOnly === true },
        signal,
      )
      emit({ type: 'role-models/changed', revision: result.revision })
      return result
    }
    if (kind === 'settings/reviewer') return { ...(await ws.reviewerSettings.read()), fullAccess }
    if (kind === 'settings/save-reviewer') {
      let selected = null
      if (p.selection) {
        const client = await selectedClient(p.selection, false)
        try {
          if (!client.binding?.fingerprint)
            reject('REVIEW_ROUTE_UNVERIFIABLE', '代審模型需使用能核對的固定路由。')
          selected = { selection: choiceOf(client.binding), fingerprint: client.binding.fingerprint }
        } finally {
          await client.dispose?.().catch(() => {})
        }
      }
      const result = await ws.reviewerSettings.save(p.revision, selected)
      emit({ type: 'reviewer/changed' })
      return { ...result, fullAccess }
    }
    if (kind === 'extensions/list') return ws.extensions.read()
    if (kind === 'extensions/scripts') return ws.commands.listPlugins()
    if (kind === 'extensions/revoke-script') {
      await ws.commands.revokePlugin(p)
      emit({ type: 'extensions/changed' })
      return true
    }
    if (kind === 'market/list') return ws.market.browse(p.source ?? 'claude', p.query, p.offset)
    if (kind === 'market/refresh') return ws.market.refresh(p.source)
    if (kind === 'market/detail') return ws.market.detail(p.source, p.plugin, p.commit)
    if (kind === 'market/preview') return ws.market.preview(p.source, p.plugin, p.commit, p.skill)
    if (kind === 'market/install') return ws.market.install(p)
    if (kind === 'market/installed') return ws.market.list()
    if (kind === 'market/read-skill') return ws.market.read(p.id)
    if (kind === 'market/remove') return ws.market.remove(p.id, p.sha256, p.expectedPinSha256, p.afterRemoval)
    if (kind === 'extensions/change') {
      const state = await ws.extensions.change(p)
      emit({ type: 'extensions/changed', bundleId: p.bundleId })
      return state
    }
    if (kind === 'settings/service-profiles') return ws.services.profiles.read()
    if (kind === 'services/definition-wait') return ws.services.definitionWait.read()
    if (kind === 'services/definition-wait/set') {
      const saved = await ws.services.definitionWait.set(p)
      emit({ type: 'services/definition-wait-changed', revision: saved.revision })
      return saved
    }
    if (kind === 'settings/web-search') return ws.webSearch.read()
    if (kind === 'settings/save-web-search') {
      const result = await ws.webSearch.save(p)
      emit({ type: 'web-search/changed', revision: result.revision })
      return result
    }
    if (kind === 'settings/subagent-capacity') return ws.subagentCapacity.read()
    if (kind === 'settings/save-subagent-capacity') {
      const saved = await ws.subagentCapacity.save(p.revision, p.maxActiveSubagents)
      emit({ type: 'subagent-capacity/changed', ...saved })
      return saved
    }
    if (kind === 'settings/question-wait') return ws.questionWait.read()
    if (kind === 'settings/save-question-wait') {
      const result = await ws.questionWait.save(p.revision, p.idleMinutes)
      emit({ type: 'question-wait/changed' })
      onWait?.(result.idleMinutes === null ? null : result.idleMinutes * 60000)
      return result
    }
    if (kind === 'automations/list') return ws.automations.list()
    if (kind === 'automations/change') {
      if (!['pause', 'resume', 'delete', 'authorize-retry', 'abandon'].includes(p.action))
        reject('INVALID_AUTOMATION', '無法使用這個排程操作。')
      const row = (await ws.automations.list()).find((r) => r.state.id === p.id)
      if (!row || row.state.version !== p.version) reject('AUTOMATION_CHANGED', '排程已變更。')
      const d = row.state.delivery,
        extra =
          p.action === 'resume'
            ? { now: new Date().toISOString() }
            : ['authorize-retry', 'abandon'].includes(p.action)
              ? {
                  operationKey: d?.operationKey,
                  attempt: d?.attempt,
                  ...(p.action === 'abandon' && { reason: 'operator-abandoned' }),
                }
              : {}
      const result = await ws.automations.move(p.id, { type: p.action, expectedVersion: p.version, ...extra })
      emit({ type: 'automations/changed' })
      void wake?.()
      return result
    }
    if (kind === 'settings/save-service-profile') {
      const saved = await ws.services.profiles.edit(p)
      emit({ type: 'services/profiles-changed', revision: saved.revision })
      return saved
    }
    reject('UNKNOWN_DESKTOP_REQUEST', 'Unknown desktop operation.')
  }
}

export function isWorkspacePreference(kind) {
  return (
    typeof kind === 'string' &&
    (kind.startsWith('usage/') ||
      kind.startsWith('extensions/') ||
      kind.startsWith('market/') ||
      kind === 'automations/list' ||
      kind === 'automations/change' ||
      kind === 'services/definition-wait' ||
      kind === 'services/definition-wait/set' ||
      kind.startsWith('settings/'))
  )
}
