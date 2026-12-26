import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { newProposalBinding, openGitProposal, proposalBinding } from '@ih-neo/git-workspace'
import { localFailure } from './resource.mjs'

// Keep the declaration tied to the public Git API. Inlining the inferred
// proposal would expose the Git package's private delivery implementation.
/**
 * @typedef {object} ResolvedProjectSource
 * @property {string} id
 * @property {string} directoryId
 * @property {string} name
 * @property {string} workspace
 * @property {import('@ih-neo/workspace-tools').WorkspaceIdentity} identity
 * @property {import('@ih-neo/git-workspace').ProposalBinding | undefined} binding
 * @property {Awaited<ReturnType<typeof import('@ih-neo/git-workspace').openGitProposal>> | undefined} proposal
 */

const unavailable = () => localFailure('PROJECT_SOURCE_UNAVAILABLE', '無法核對此會話的專案來源，請重新選取。')
const hex = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const uuid = (value) =>
  typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
const pathKey = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
const absolute = (value) =>
  typeof value === 'string' &&
  !value.includes('\0') &&
  path.isAbsolute(value) &&
  path.normalize(value) === value
const label = (name) =>
  typeof name === 'string' &&
  name.trim() &&
  !/[\x00-\x1f\x7f\u2028\u2029]/u.test(name) &&
  !path.isAbsolute(name)

function fields(value, required, optional) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every((key) => required.includes(key) || optional?.includes(key))
  )
}

async function physical(directory, directoryId) {
  if (!absolute(directory)) throw unavailable()
  const identity = await lstat(directory, { bigint: true })
  if (
    !identity.isDirectory() ||
    createHash('sha256')
      .update(identity.dev + ':' + identity.ino)
      .digest('hex') !== directoryId ||
    pathKey(await realpath(directory)) !== pathKey(directory)
  )
    throw unavailable()
  return identity
}

async function gitRoot(directory) {
  // Never discover a proposal in an enclosing checkout for a non-Git source.
  const metadata = await lstat(path.join(directory, '.git')).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!metadata) return false
  if (!metadata.isDirectory() && !metadata.isFile()) throw unavailable()
  return true
}

async function captureProposal(directory) {
  if (!(await gitRoot(directory))) return
  try {
    return await newProposalBinding(directory)
  } catch (error) {
    if (!['GIT_REPOSITORY_REQUIRED', 'GIT_ROOT_REQUIRED', 'GIT_COMMIT_REQUIRED'].includes(error.code))
      throw error
  }
}

async function openProposal(directory, binding) {
  if (!(await gitRoot(directory))) throw unavailable()
  const proposal = await openGitProposal(directory, binding)
  await proposal.status()
  return proposal
}

function bindingOf(value) {
  if (!fields(value, ['kind', 'base', 'ref', 'repositoryId'])) throw unavailable()
  return proposalBinding(value)
}

// A label (including a shared basename) never selects a folder. Ambiguous IDs
// and physical aliases cannot grant access, even if one row would match.
function unique(rows) {
  const folders = new Map()
  const directories = new Map()
  for (const row of rows) {
    if (!hex(row?.id)) continue
    folders.set(row.id, folders.has(row.id) ? null : row)
    directories.set(row.directoryId, directories.has(row.directoryId) ? null : row)
  }
  for (const [id, row] of folders)
    if (!row || !hex(row.directoryId) || id === row.directoryId || directories.get(row.directoryId) !== row)
      folders.delete(id)
  return folders
}

function sourcePath(project, root) {
  const folder = project.folders.get(root.id)
  if (
    folder?.project === project.projectId &&
    folder.id === root.id &&
    folder.directoryId === root.directoryId &&
    folder.membership === root.membership
  )
    return folder.path
}

/** The host supplies the catalog for the same session storage as owner. Only
 * the new journal writer calls capture. Reopening can never add a source. */
export function projectSources({ owner, directoryId, workspace, lookup, assertWorkspace, fileScope }) {
  const secondary = (row) => row?.id !== owner && row?.directoryId !== directoryId

  async function current(projectId) {
    if (!lookup || !hex(owner) || !hex(directoryId) || owner === directoryId) throw unavailable()
    const project = await lookup(owner)
    if (
      !uuid(project?.id) ||
      (projectId === undefined ? project.primaryFolderId !== owner : project.id !== projectId) ||
      !Array.isArray(project.folders)
    )
      throw unavailable()
    // A new primary changes where future sessions start. The original owner
    // must remain a member and is still the only workspace for this journal.
    const owners = project.folders.filter((row) => row?.id === owner)
    const [origin] = owners
    if (
      owners.length !== 1 ||
      origin.project !== project.id ||
      origin.directoryId !== directoryId ||
      !absolute(origin.path) ||
      pathKey(origin.path) !== pathKey(workspace)
    )
      throw unavailable()
    const folders = unique(project.folders.filter(secondary))
    if (!folders.size) throw unavailable()
    if (project.primaryFolderId !== owner) {
      // A later addition may be the new primary without being a source in this
      // session. Check its catalog membership without opening that directory.
      const primary = folders.get(project.primaryFolderId)
      if (
        primary?.project !== project.id ||
        !absolute(primary.path) ||
        pathKey(primary.path) === pathKey(workspace)
      )
        throw unavailable()
    }
    await assertWorkspace()
    await physical(workspace, directoryId)
    return { projectId: project.id, folders }
  }

  async function capture(options) {
    if (!lookup || !fields(options, ['proposal']) || typeof options.proposal !== 'boolean') return
    const { proposal } = options
    const project = await current().catch(() => undefined)
    if (!project) return
    const captured = []
    for (const {
      id,
      directoryId,
      path: directory,
      name,
      project: parent,
      membership,
    } of project.folders.values()) {
      if (parent !== project.projectId) continue
      try {
        const root = { id, directoryId, name: name ?? path.basename(directory) }
        if (membership !== undefined) {
          if (!hex(membership)) continue
          root.membership = membership
        }
        if (!label(root.name)) continue
        const identity = await physical(directory, directoryId)
        const scope = await fileScope?.(directory, identity)
        if (proposal) {
          if (scope?.excludedRoots) continue
          const binding = await captureProposal(directory)
          if (binding) root.proposal = binding
          await physical(directory, directoryId)
        }
        captured.push({ root, directory })
      } catch {
        // An offline or replaced source cannot block creation in the primary.
      }
    }
    if (!captured.length) return
    // The primary can change while Git binds the roots. Recheck as a new
    // session, keeping only grants present at both observations.
    const confirmed = await current().catch(() => undefined)
    if (confirmed?.projectId !== project.projectId) return
    const roots = captured
      .filter(({ root, directory }) => sourcePath(confirmed, root) === directory)
      .map(({ root }) => root)
    if (roots.length) return { version: 1, projectId: project.projectId, owner, roots }
  }

  function snapshot(header) {
    const saved = header?.projectSources
    if (
      !fields(saved, ['version', 'projectId', 'owner', 'roots']) ||
      !Object.hasOwn(header, 'projectSources') ||
      saved.version !== 1 ||
      !uuid(saved.projectId) ||
      saved.owner !== owner ||
      header.directoryId !== directoryId ||
      typeof header.workspace !== 'string' ||
      pathKey(header.workspace) !== pathKey(workspace) ||
      !Array.isArray(saved.roots)
    )
      return
    const roots = unique(saved.roots.filter(secondary))
    for (const [id, root] of roots)
      if (
        !fields(root, ['id', 'directoryId', 'name'], ['proposal', 'membership']) ||
        !label(root.name) ||
        (root.membership !== undefined && !hex(root.membership))
      )
        roots.delete(id)

    // Share only within this single call. No catalog or proposal is cached
    // across accesses, including a resolve immediately following a listing.
    const { projectId } = saved
    let catalog, ownerProposal
    async function open(root) {
      const { id, directoryId, name } = root
      const project = await (catalog ??= current(projectId))
      const directory = sourcePath(project, root)
      let identity = await physical(directory, directoryId)
      const scope = await fileScope?.(directory, identity)
      let binding, proposal
      if (Object.hasOwn(root, 'proposal')) {
        if (scope?.excludedRoots) throw unavailable()
        if (!Object.hasOwn(header, 'proposal')) throw unavailable()
        const parent = bindingOf(header.proposal)
        binding = bindingOf(root.proposal)
        if (parent.ref === binding.ref || parent.repositoryId === binding.repositoryId) throw unavailable()
        await (ownerProposal ??= openProposal(workspace, parent))
        proposal = await openProposal(directory, binding)
        // Opening Git runs several processes. A grant can disappear in between.
        if (sourcePath(await current(projectId), root) !== directory) throw unavailable()
        identity = await physical(directory, directoryId)
      }
      return { id, directoryId, name, workspace: directory, identity: scope ?? identity, binding, proposal }
    }
    return { roots, open }
  }

  /** @param {unknown} header @param {string} id @returns {Promise<ResolvedProjectSource>} */
  async function resolve(header, id) {
    if (!hex(id) || id === owner) throw unavailable()
    const view = snapshot(header)
    const root = view?.roots.get(id)
    if (!root) throw unavailable()
    try {
      return await view.open(root)
    } catch {
      throw unavailable()
    }
  }

  /** @param {unknown} header @param {{statistics?:boolean, signal?:AbortSignal}} [options] */
  async function list(header, { statistics = false, signal } = {}) {
    const view = snapshot(header)
    if (!view) return []
    const rows = []
    for (const root of view.roots.values()) {
      signal?.throwIfAborted()
      const { id, directoryId, name } = root
      const source = await view.open(root).catch(() => undefined)
      const summary =
        statistics && source?.proposal
          ? await source.proposal.review({ statistics: true }, signal).catch(() => undefined)
          : undefined
      signal?.throwIfAborted()
      rows.push({
        id,
        directoryId,
        name,
        workspace: source?.workspace,
        writable: !!source?.binding,
        available: !!source,
        ...(summary?.statistics && { statistics: summary.statistics }),
      })
    }
    return rows
  }

  return { capture, resolve, list }
}
