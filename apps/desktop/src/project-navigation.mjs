import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { localFailure, withResource } from '@ih-neo/local-session'

const header = { kind: 'neo-project-navigation', version: 1 }
const emptyState = () => ({ projects: [], folders: [], revision: null })
const invalidProject = () => localFailure('INVALID_PROJECT', '請選擇清單中的專案。')
const unknownFolder = () => localFailure('WORKSPACE_UNKNOWN', '這個工作區尚未加入導覽。')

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

function savedFolder(folders, id) {
  const folder = folders.find((f) => f.id === id)
  if (!folder) throw unknownFolder()
  return folder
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
      return emptyState()
    }
    return withResource(reader, readState)
  }
  async function resolve(folderId) {
    const row = savedFolder((await list()).folders, folderId)
    return { path: row.path, directoryId: row.directoryId, id: row.id }
  }
  async function mutate(update) {
    async function apply(log) {
      const state = readState(log)
      const patch = update(state)
      if (!patch) return state
      await log.append({ ops: [{ kind: 'meta', patch }] })
      return readState(log)
    }
    await mkdir(root, { recursive: true })
    try {
      return withResource(await storage.openCommitLog(options, 'write'), apply)
    } catch (error) {
      if (!(error instanceof storage.CommitLogNotFoundError)) throw error
    }
    // Publish the first edit with the header. A competing creator must recheck the winning revision.
    const patch = update(emptyState())
    try {
      const log = await storage.createCommitLog(options, { header, ops: [{ kind: 'meta', patch }] })
      return withResource(log, readState)
    } catch (error) {
      if (!(error instanceof storage.CommitLogConflictError)) throw error
      return withResource(await storage.openCommitLog(options, 'write'), apply)
    }
  }
  return { catalog: { list, resolve }, mutate }
}

function selectedFolders(folderIds) {
  if (!Array.isArray(folderIds)) throw invalidProject()
  const selected = new Set()
  for (const id of folderIds) {
    if (typeof id !== 'string' || !id.trim() || selected.has(id))
      throw localFailure('INVALID_PROJECT', '請選擇有效且不重複的來源資料夾。')
    selected.add(id)
  }
  return selected
}

// Snapshot both the selection and the host's grants before waiting for the writer.
function projectSources({ folderIds, primaryFolderId }, stagedFolders) {
  const selected = selectedFolders(folderIds)
  if (selected.size ? !selected.has(primaryFolderId) : primaryFolderId !== null)
    throw localFailure('INVALID_PROJECT', '請從專案的來源中選擇主要資料夾。')

  const staged = new Map()
  for (const row of stagedFolders) {
    const { id, path: directory, directoryId, project, ...extra } = row ?? {}
    if (
      Reflect.ownKeys(extra).length ||
      !selected.has(id) ||
      staged.has(id) ||
      project !== null ||
      typeof directory !== 'string' ||
      !path.isAbsolute(directory) ||
      directory.includes('\0') ||
      typeof directoryId !== 'string' ||
      !directoryId.trim()
    )
      throw localFailure('INVALID_PROJECT', '請重新選擇來源資料夾。')
    staged.set(id, { id, path: directory, directoryId, project: null })
  }
  return { selected, staged }
}

// The host verifies the first record of each selected log. Keep only its identity here.
function sessionSelection({ folderIds, sessions }) {
  const selected = selectedFolders(folderIds)
  if (!Array.isArray(sessions) || !sessions.length) throw invalidProject()
  const targets = new Map()
  for (const row of sessions) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Reflect.ownKeys(row).length !== 3)
      throw invalidProject()
    const { folderId, id, birth } = { ...row }
    if (
      !selected.has(folderId) ||
      typeof id !== 'string' ||
      !id.trim() ||
      id === '.' ||
      id === '..' ||
      /[\x00-\x1f\x7f/\\]/u.test(id) ||
      path.win32.parse(id).root ||
      typeof birth !== 'string' ||
      !/^[a-f0-9]{64}$/.test(birth)
    )
      throw invalidProject()
    const choices = targets.get(folderId) ?? new Map()
    if (choices.has(id)) throw invalidProject()
    choices.set(id, birth)
    targets.set(folderId, choices)
  }
  return { selected, targets }
}

// Legacy projects only record membership on the bookmarks. Check both representations when present.
function checkProjectMembers(projects, folders, project, selected) {
  const current = projects.find((p) => p.id === project)
  if (!current || typeof project !== 'string' || !project.trim()) throw invalidProject()
  const members = selectedFolders(folders.filter((f) => f.project === project).map((f) => f.id))
  const matches = (ids) => ids.size === members.size && [...ids].every((id) => members.has(id))
  if (selected && !matches(selected)) throw invalidProject()
  if (current.folderIds !== undefined && !matches(selectedFolders(current.folderIds))) throw invalidProject()
}

const markerKey = (id, birth) => JSON.stringify([id, birth])

function markSessions(projects, folders, { action, project, archived, pinned }, { selected, targets }) {
  const field = action === 'archive' ? 'archived' : 'pinnedSessions'
  const enabled = action === 'archive' ? archived : pinned
  if (project === null) {
    const [id] = selected
    if (selected.size !== 1 || savedFolder(folders, id).project !== null) throw invalidProject()
  } else checkProjectMembers(projects, folders, project, selected)

  let changed = false
  const updated = folders.map((folder) => {
    if (folder.project !== project) return folder
    const choices = targets.get(folder.id)
    if (!choices) return folder
    // A replacement log with the same id must not inherit or clear the old log's marker.
    const entries = new Map()
    for (const entry of folder[field] ?? []) entries.set(markerKey(entry.id, entry.birth), entry)
    const before = entries.size
    for (const [id, birth] of choices) {
      const key = markerKey(id, birth)
      if (enabled) entries.set(key, { id, birth })
      else entries.delete(key)
    }
    if (entries.size === before) return folder
    changed = true
    return { ...folder, [field]: [...entries.values()] }
  })
  if (changed) return { folders: updated }
}

function saveProject(projects, folders, command, { selected, staged }) {
  const current = projects.find((p) => p.id === command.project)
  const standalone =
    !current && folders.find((f) => f.project === null && 'single:' + f.id === command.project)
  if (command.project !== null && !current && !standalone) throw invalidProject()
  const id = current?.id ?? randomUUID()
  const saved = {
    ...current,
    ...(standalone?.pinned && { pinned: true }),
    id,
    name: projectName(command.name),
    folderIds: [...selected],
    primaryFolderId: command.primaryFolderId,
    updatedAt: Date.now(),
  }
  const bookmarks = new Map(folders.map((f) => [f.id, f]))
  // An assignment has its own lifetime. Removing a folder and then adding it
  // back must not revive an earlier conversation's access to that folder.
  const memberships = new Map(current?.memberships ?? [])
  if (selected.size)
    saved.memberships = [...selected].map((folderId) => [folderId, memberships.get(folderId) ?? randomUUID()])
  else delete saved.memberships
  for (const folderId of selected) {
    const existing = bookmarks.get(folderId)
    const grant = staged.get(folderId)
    if (!existing && !grant) throw unknownFolder()
    if (existing && grant && (existing.directoryId !== grant.directoryId || existing.path !== grant.path))
      throw localFailure('WORKSPACE_CHANGED', '工作區資料夾已變更，請重新選取。')
    if (existing && existing.project !== null && existing.project !== id)
      throw localFailure('INVALID_PROJECT', '這個資料夾已屬於其他專案，請先解除歸屬。')
    bookmarks.set(folderId, { ...(existing ?? grant), project: id })
  }
  for (const folder of folders) {
    if ((folder.project === id || folder === standalone) && !selected.has(folder.id))
      bookmarks.delete(folder.id)
  }
  return {
    projects: current ? projects.map((p) => (p === current ? saved : p)) : [...projects, saved],
    folders: [...bookmarks.values()],
  }
}

// Legacy edits change a single bookmark. Respect the chosen order in both affected
// projects and leave legacy projects without explicit sources in their original format.
function changeMembership(projects, folders, target, destination) {
  const updated =
    destination === undefined
      ? folders.filter((f) => f !== target)
      : folders.map((f) => (f === target ? { ...f, project: destination } : f))
  const groups = projects.map((p) => {
    if (p.id !== target.project && p.id !== destination) return p
    if (!p.folderIds && !Object.hasOwn(p, 'primaryFolderId')) return p
    const remaining = new Set(updated.filter((f) => f.project === p.id).map((f) => f.id))
    const folderIds = (p.folderIds ?? []).filter((id) => remaining.delete(id))
    folderIds.push(...remaining)
    const primaryFolderId = folderIds.includes(p.primaryFolderId) ? p.primaryFolderId : (folderIds[0] ?? null)
    const next = { ...p, folderIds, primaryFolderId, updatedAt: Date.now() }
    // Legacy group edits may narrow access. Only the explicit source editor
    // can start a membership for a new folder.
    if (next.memberships) next.memberships = next.memberships.filter(([id]) => folderIds.includes(id))
    return next
  })
  return { projects: groups, folders: updated }
}

function projectPatch({ projects, folders, revision }, command, { self, sources } = {}) {
  if (command.revision !== revision) throw localFailure('NAVIGATION_CHANGED', '專案清單已更新，請重新選擇。')
  const ownFolder = self && folders.find((folder) => folder.id === self.id)
  if (self && !ownFolder) throw localFailure('WORKSPACE_UNKNOWN', '請先在導覽中開啟此工作區。')

  const { action, project } = command
  if (!self && action === 'save') return saveProject(projects, folders, command, sources)
  if (!self && (action === 'archive' || action === 'pin-session'))
    return markSessions(projects, folders, command, sources)
  if (!self && action === 'remove-project') {
    checkProjectMembers(projects, folders, project)
    return {
      projects: projects.filter((p) => p.id !== project),
      folders: folders.filter((f) => f.project !== project),
    }
  }
  if (action === 'create') {
    const id = randomUUID()
    const groups = [...projects, { id, name: projectName(command.name) }]
    return self ? changeMembership(groups, folders, ownFolder, id) : { projects: groups }
  }
  if (action === 'rename' || (!self && action === 'pin')) {
    const current = projects.find((p) => p.id === project)
    if (!current) throw invalidProject()
    const changes = action === 'pin' ? { pinned: command.pinned } : { name: projectName(command.name) }
    if (Object.hasOwn(current, 'updatedAt')) changes.updatedAt = Date.now()
    return { projects: projects.map((p) => (p === current ? { ...p, ...changes } : p)) }
  }
  if (action === 'assign' && (project === null || projects.some((p) => p.id === project))) {
    const target = ownFolder || savedFolder(folders, command.folderId)
    return changeMembership(projects, folders, target, project)
  }
  if (!self && (action === 'label' || action === 'forget' || action === 'pin-folder')) {
    const target = savedFolder(folders, command.folderId)
    if (action === 'forget') return changeMembership(projects, folders, target, undefined)
    const updated = { ...target }
    if (action === 'pin-folder') {
      if (target.project !== null) throw localFailure('INVALID_PROJECT', '只能單獨釘選未分組的資料夾。')
      updated.pinned = command.pinned
    } else if (typeof command.name === 'string' && !command.name.trim()) delete updated.name
    else updated.name = projectName(command.name)
    return { folders: folders.map((f) => (f === target ? updated : f)) }
  }
  if (!self && action === 'remove' && projects.some((p) => p.id === project))
    return {
      projects: projects.filter((p) => p.id !== project),
      folders: folders.map((f) => (f.project === project ? { ...f, project: null } : f)),
    }
  throw invalidProject()
}

/** Read saved bookmarks without opening or registering a workspace. */
export function projectCatalog(storage, desktopHome, storageId) {
  return navigationLog(storage, desktopHome, storageId).catalog
}

export function conversationSources({ projects, folders }, owner) {
  const origin = folders.find((f) => f.id === owner)
  const project = projects.find((p) => p.id === origin?.project)
  // Legacy groups were a display preference. Only explicit selections
  // may be shared with an agent.
  if (!project?.primaryFolderId || !project.folderIds?.includes(owner)) return
  const memberships = new Map(project.memberships ?? [])
  if (!memberships.has(owner) || !memberships.has(project.primaryFolderId)) return
  const byId = new Map(folders.map((f) => [f.id, f]))
  const shared = []
  for (const id of project.folderIds) {
    const folder = byId.get(id)
    if (folder?.project !== project.id || !memberships.has(id)) continue
    const membership = createHash('sha256')
      .update(JSON.stringify([memberships.get(owner), memberships.get(id)]))
      .digest('hex')
    shared.push({ ...folder, membership })
  }
  return { id: project.id, primaryFolderId: project.primaryFolderId, folders: shared }
}

const settingsFields = new Map([
  ['save', ['action', 'project', 'name', 'folderIds', 'primaryFolderId', 'revision']],
  ['archive', ['action', 'project', 'folderIds', 'sessions', 'archived', 'revision']],
  ['pin-session', ['action', 'project', 'folderIds', 'sessions', 'pinned', 'revision']],
  ['remove-project', ['action', 'project', 'revision']],
  ['pin', ['action', 'project', 'pinned', 'revision']],
  ['pin-folder', ['action', 'folderId', 'pinned', 'revision']],
  ['create', ['action', 'name', 'revision']],
  ['rename', ['action', 'project', 'name', 'revision']],
  ['assign', ['action', 'folderId', 'project', 'revision']],
  ['remove', ['action', 'project', 'revision']],
  ['label', ['action', 'folderId', 'name', 'revision']],
  ['forget', ['action', 'folderId', 'revision']],
])

/** Only the host may supply new bookmarks, separately from the settings command. */
export function projectSettings(storage, desktopHome, storageId) {
  const { mutate } = navigationLog(storage, desktopHome, storageId)
  return {
    async edit(command, stagedFolders = []) {
      if (!command || typeof command !== 'object' || Array.isArray(command)) throw invalidProject()
      const input = { ...command }
      const fields = settingsFields.get(input.action)
      if (
        !fields ||
        Reflect.ownKeys(command).length !== fields.length ||
        fields.some((key) => !Object.hasOwn(input, key)) ||
        (fields.includes('pinned') && typeof input.pinned !== 'boolean') ||
        (fields.includes('archived') && typeof input.archived !== 'boolean') ||
        !Array.isArray(stagedFolders) ||
        (input.action !== 'save' && stagedFolders.length)
      )
        throw invalidProject()
      let sources
      if (input.action === 'save') sources = projectSources(input, stagedFolders)
      if (input.action === 'archive' || input.action === 'pin-session') sources = sessionSelection(input)
      return mutate((state) => projectPatch(state, input, { sources }))
    },
  }
}

/** Desktop-owned navigation. The only folder a worker can register is its own native selection. */
export function projectNavigation(storage, profile, ws, { bookmarked = false } = {}) {
  const { catalog, mutate } = navigationLog(storage, profile, ws.storageId)
  const self = { id: ws.sessionScope, path: ws.workspace, directoryId: ws.directoryId, project: null }
  // One native selection can register once. Refreshes must respect a later forget, even in this window.
  let opened = bookmarked
  let opening
  async function register() {
    const known = await catalog.list()
    if (known.folders.some((f) => f.id === self.id)) return known
    return mutate(({ folders }) =>
      folders.some((f) => f.id === self.id) ? undefined : { folders: [...folders, self] },
    )
  }
  return {
    async list() {
      if (opened) return catalog.list()
      if (opening) return opening
      opening = register()
      try {
        const state = await opening
        opened = true
        return state
      } finally {
        opening = undefined
      }
    },
    resolve: catalog.resolve,
    async edit(command) {
      return mutate((state) => projectPatch(state, command, { self }))
    },
  }
}
