import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { isTeammateTranscript, localFailure, localWorkspace, withResource } from '@ih-neo/local-session'
import { desktopModels } from './desktop-models.mjs'
import { projectCatalog, projectNavigation, projectSettings } from './project-navigation.mjs'
import { workspacePreferences } from './workspace-settings.mjs'
import { workspaceSessionLists } from './conversation-search.mjs'
import { readConversationPage } from './conversation-reference.mjs'

const changed = () => localFailure('WORKSPACE_CHANGED', '工作區資料夾已變更，請重新選取。')
const operations = new Set([
  'settings/stage-folders',
  'projects/save',
  'projects/discard',
  'settings/projects-edit',
  'settings/register-folder',
  'settings/bind-folder',
  'settings/unbind',
  'settings/for-folder',
  'settings/prices',
  'navigation/sessions',
  'navigation/title',
  'navigation/rename',
  'navigation/reference',
])

// Shared by the empty workbench and a conversation window. Only the main process
// can supply a physical directory. The UI receives a short-lived settings handle.
export function settingsTargets(config, local, emit, toolPackages = []) {
  let draft
  let selected
  let switching = Promise.resolve()
  let closing
  const storage = () => local.storage
  const lists = workspaceSessionLists(config, async (id) =>
    projectCatalog(await storage(), config.desktopHome, local.storageId).resolve(id),
  )

  async function directory({ workspace, directoryId, folderId }) {
    if (!path.isAbsolute(workspace ?? '') || !directoryId) throw changed()
    const ws = await localWorkspace(workspace, { home: config.home, storage: local.storage, toolPackages })
    if (
      ws.storageId !== local.storageId ||
      ws.directoryId !== directoryId ||
      path.relative(workspace, ws.workspace) ||
      (folderId && folderId !== ws.sessionScope)
    ) {
      return withResource(ws, () => {
        throw changed()
      })
    }
    return ws
  }
  // A sidebar row can belong to a different directory than the active chat.
  // Resolve the bookmark on the host. Never switch the active view for a row action.
  async function withConversation({ folderId, sessionId, birth }, run) {
    const catalog = projectCatalog(await storage(), config.desktopHome, local.storageId)
    const entry = await catalog.resolve(folderId)
    const ws = await directory({ workspace: entry.path, directoryId: entry.directoryId, folderId })
    return withResource(ws, async () => {
      const verify = async () => {
        const saved = await catalog.resolve(folderId)
        if (closing || saved.directoryId !== ws.directoryId || path.relative(saved.path, ws.workspace))
          throw changed()
        await ws.assertWorkspace()
      }
      await verify()
      const reader = await ws.location(sessionId).read(true)
      if (!reader) throw changed()
      return withResource(reader, async (log) => {
        if (log.records()[0].digest !== birth || isTeammateTranscript(sessionId, log))
          throw localFailure('VIEW_REPLACED', '會話已變更。')
        return run(ws, log, verify)
      })
    })
  }
  async function readConversation(target, options) {
    return withConversation(target, async (_ws, log, verify) => {
      const result = readConversationPage(log, options)
      await verify()
      return result
    })
  }
  async function retire(entry) {
    if (!entry) return
    entry.controller.abort()
    await Promise.allSettled([...entry.pending])
    await entry.ws.close()
  }
  async function change(kind, p) {
    if (kind === 'settings/unbind') {
      if (!selected || selected.token !== p.token) return false
      const previous = selected
      selected = undefined
      await retire(previous)
      return true
    }
    const ws = await directory(p)
    const controller = new AbortController()
    const token = randomUUID()
    const models = desktopModels(ws, config)
    const preferences = workspacePreferences(ws, {
      signal: controller.signal,
      emit: (notice) => emit({ ...notice, settingsTarget: token, settingsWorkspace: ws.sessionScope }),
      selectedClient: models.selectedClient,
    })
    const previous = selected
    selected = undefined
    try {
      await retire(previous)
    } catch (e) {
      await ws.close()
      throw e
    }
    selected = { token, ws, controller, models, preferences, pending: new Set(), registered: !!p.folderId }
    return { token, workspace: ws.workspace, directoryId: ws.directoryId, sessionScope: ws.sessionScope }
  }
  async function dispatch(target, p) {
    const { ws, controller } = target
    await ws.assertWorkspace()
    if (target.registered) {
      const saved = await projectCatalog(await storage(), config.desktopHome, local.storageId).resolve(
        ws.sessionScope,
      )
      if (saved.directoryId !== ws.directoryId || path.relative(ws.workspace, saved.path)) throw changed()
    }
    controller.signal.throwIfAborted()
    if (p.kind === 'models') return structuredClone(await target.models.directory(p.params?.refresh === true))
    return target.preferences(p.kind, p.params)
  }
  async function request(kind, p = {}) {
    if (closing) throw localFailure('HOST_CLOSED', 'The desktop host closed.')
    if (kind === 'navigation/sessions') return lists.list(p.folderId, true)
    if (kind === 'navigation/reference') return readConversation(p)
    if (kind === 'navigation/title' || kind === 'navigation/rename') {
      return withConversation(p, async (ws, _log, verify) => {
        const { current } = await ws.titles.read(p.sessionId)
        if (current.birth !== p.birth) throw changed()
        await verify()
        if (kind === 'navigation/title') return current
        const result = await ws.titles.rename(p.sessionId, p.expected, p.title)
        emit({ type: 'navigation/activity', event: 'title/changed', folderId: p.folderId, sessionId: p.sessionId })
        return result
      })
    }
    if (kind === 'settings/stage-folders') {
      if (!Array.isArray(p.folders) || !p.folders.length || !p.draft) throw changed()
      const group = draft?.id === p.draft ? draft : { id: p.draft, sources: new Map() }
      draft = group
      const rows = []
      for (const folder of p.folders) {
        const row = await withResource(await directory(folder), async (ws) => {
          await ws.assertWorkspace()
          return { id: ws.sessionScope, path: ws.workspace, directoryId: ws.directoryId, project: null }
        })
        if (!rows.some((v) => v.id === row.id)) rows.push(row)
      }
      if (draft !== group || closing) throw changed()
      for (const row of rows) group.sources.set(row.id, row)
      return rows
    }
    if (kind === 'projects/discard') {
      if (draft?.id === p.draft) draft = undefined
      return true
    }
    if (kind === 'projects/save') {
      const data = p.command
      if (!p.draft || data?.action !== 'save' || !Array.isArray(data.folderIds)) throw changed()
      const stage = draft?.id === p.draft ? draft : undefined
      const sources = []
      for (const id of new Set(data.folderIds)) {
        const row = stage?.sources.get(id)
        if (!row) continue
        await withResource(await directory({ ...row, workspace: row.path, folderId: id }), (ws) =>
          ws.assertWorkspace(),
        )
        sources.push(row)
      }
      if (stage && draft !== stage) throw changed()
      const result = await projectSettings(await storage(), config.desktopHome, local.storageId).edit(
        data,
        sources,
      )
      if (draft === stage) draft = undefined
      return result
    }
    if (kind === 'settings/prices') {
      const priceList = await local.prices.read()
      return { priceList, priceStamp: local.prices.stamp(priceList.catalog) }
    }
    if (kind === 'settings/projects-edit') {
      if (p.action === 'archive' || p.action === 'pin-session') {
        if (!Array.isArray(p.sessions) || !Array.isArray(p.folderIds) || !p.sessions.length) throw changed()
        const ids = new Set(p.sessions.map((item) => item.folderId))
        await Promise.all(
          [...ids].map(async (folderId) => {
            if (!p.folderIds.includes(folderId)) throw changed()
            const { sessions } = await lists.list(folderId, true)
            for (const item of p.sessions) {
              if (
                item.folderId === folderId &&
                !sessions.some((s) => s.id === item.id && s.birth === item.birth)
              )
                throw changed()
            }
          }),
        )
      }
      if (p.action === 'save') throw changed()
      return projectSettings(await storage(), config.desktopHome, local.storageId).edit(p)
    }
    if (kind === 'settings/register-folder') {
      return withResource(await directory(p), async (ws) => {
        await ws.assertWorkspace()
        await projectNavigation(await storage(), config.desktopHome, ws).list()
        return { folderId: ws.sessionScope }
      })
    }
    if (kind === 'settings/bind-folder' || kind === 'settings/unbind') {
      const done = switching.then(() => change(kind, p))
      switching = done.catch(() => {})
      return done
    }
    if (kind !== 'settings/for-folder' || !selected || selected.token !== p.token)
      throw localFailure('SETTINGS_TARGET_CHANGED', '設定範圍已變更，請重新選擇工作區。')
    const entry = selected
    const job = dispatch(entry, p)
    entry.pending.add(job)
    try {
      return await job
    } finally {
      entry.pending.delete(job)
    }
  }
  function close() {
    return (closing ??= withResource(lists, () => switching.then(() => retire(selected))))
  }
  return {
    handles: (kind) => operations.has(kind),
    readConversation,
    request,
    close,
    invalidateModels: () => selected?.models.invalidate(),
  }
}
