import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { localFailure, withResource } from '@ih-neo/local-session'

const header = { kind: 'neo-project-navigation', version: 1 }
function readState(log) {
  const actual = log.header()
  if (actual.kind !== header.kind || actual.version !== header.version)
    throw localFailure('NAVIGATION_FORMAT', '這個專案目錄需要相容的桌面版本。')
  const { projects = [], folders = [] } = log.metadata()
  if (!Array.isArray(projects) || !Array.isArray(folders))
    throw localFailure('NAVIGATION_FORMAT', '專案目錄格式無法讀取。')
  return { projects, folders, revision: log.records().at(-1).digest }
}
function projectName(value) {
  const name = typeof value === 'string' && value.trim()
  if (!name || /[\x00-\x1f\x7f]/u.test(name) || [...name].length > 128)
    throw localFailure('INVALID_PROJECT_NAME', '請輸入 1 至 128 字的單行專案名稱。')
  return name
}

function navigationLog(storage, desktopHome, storageId) {
  const root = path.join(desktopHome, 'navigation', storageId)
  const options = { root, sessionId: 'local-projects', lease: { deadlineMs: 3000 } }
  async function list() {
    let reader
    try {
      reader = await storage.openCommitLog(options, 'read')
    } catch (error) {
      if (!(error instanceof storage.CommitLogNotFoundError)) throw error
      return { projects: [], folders: [], revision: null }
    }
    return withResource(reader, readState)
  }
  async function resolve(folderId) {
    const row = (await list()).folders.find((f) => f.id === folderId)
    if (!row) throw localFailure('WORKSPACE_UNKNOWN', '這個工作區尚未加入導覽。')
    return { path: row.path, directoryId: row.directoryId, id: row.id }
  }
  return { options, catalog: { list, resolve } }
}

/** Read saved bookmarks without opening or registering a workspace. */
export function projectCatalog(storage, desktopHome, storageId) {
  return navigationLog(storage, desktopHome, storageId).catalog
}

/** Desktop-owned navigation. The only folder a worker can register is its own native selection. */
export function projectNavigation(storage, profile, ws) {
  const { options, catalog } = navigationLog(storage, profile, ws.storageId)
  const self = { id: ws.sessionScope, path: ws.workspace, directoryId: ws.directoryId, project: null }
  async function writer() {
    await mkdir(options.root, { recursive: true })
    try {
      return await storage.openCommitLog(options, 'write')
    } catch (error) {
      if (!(error instanceof storage.CommitLogNotFoundError)) throw error
    }
    try {
      return await storage.createCommitLog(options, { header })
    } catch (error) {
      if (!(error instanceof storage.CommitLogConflictError)) throw error
      return storage.openCommitLog(options, 'write')
    }
  }
  async function mutate(update) {
    return withResource(await writer(), async (log) => {
      const state = readState(log)
      const patch = update(state)
      if (patch) await log.append({ ops: [{ kind: 'meta', patch }] })
      return readState(log)
    })
  }
  return {
    async list() {
      const known = await catalog.list()
      if (known.folders.some((f) => f.id === self.id)) return known
      return mutate(({ folders }) =>
        folders.some((f) => f.id === self.id) ? undefined : { folders: [...folders, self] },
      )
    },
    resolve: catalog.resolve,
    async edit(command) {
      return mutate((state) => {
        if (command.revision !== state.revision)
          throw localFailure('NAVIGATION_CHANGED', '專案清單已更新，請重新選擇。')
        const { folders, projects } = state
        if (!folders.some((folder) => folder.id === self.id))
          throw localFailure('WORKSPACE_UNKNOWN', '請先在導覽中開啟此工作區。')
        if (command.action === 'create' || command.action === 'rename') {
          const name = projectName(command.name)
          if (command.action === 'create') {
            const id = randomUUID()
            return {
              projects: [...projects, { id, name }],
              folders: folders.map((f) => (f.id === self.id ? { ...f, project: id } : f)),
            }
          }
          if (projects.some((p) => p.id === command.project))
            return { projects: projects.map((p) => (p.id === command.project ? { ...p, name } : p)) }
        }
        if (
          command.action === 'assign' &&
          (command.project === null || projects.some((p) => p.id === command.project))
        )
          return { folders: folders.map((f) => (f.id === self.id ? { ...f, project: command.project } : f)) }
        throw localFailure('INVALID_PROJECT', '請選擇清單中的專案。')
      })
    },
  }
}
