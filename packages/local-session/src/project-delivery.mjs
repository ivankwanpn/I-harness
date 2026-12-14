import { createHash } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { workspaceDeliveries } from './deliveries.mjs'
import { localFailure, withResource } from './resource.mjs'

const hash = (value) => createHash('sha256').update(value).digest('hex')
const hex = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const pathKey = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
const unavailable = () => localFailure('PROJECT_SOURCE_UNAVAILABLE', '無法核對此會話的專案來源，請重新選取。')
const stale = () => localFailure('DELIVERY_PREVIEW_REQUIRED', '請重新檢閱此來源要寫入工作區的內容。')

export function projectDeliveries({ storage, sessionsRoot, location, roots, owner }) {
  const prepared = new WeakMap()

  async function resolve(sessionId, sourceId) {
    if (
      !hex(owner) ||
      !hex(sourceId) ||
      sourceId === owner ||
      typeof sessionsRoot !== 'string' ||
      !path.isAbsolute(sessionsRoot)
    )
      throw unavailable()
    const { header, birth } = await withResource(await location(sessionId).read(), (log) => ({
      header: log.header(),
      birth: log.records()[0]?.digest,
    }))
    const project = header?.projectSources
    if (
      !hex(birth) ||
      project?.version !== 1 ||
      project.owner !== owner ||
      !project.projectId ||
      !Array.isArray(project.roots)
    )
      throw unavailable()
    const selected = project.roots.filter((row) => row?.id === sourceId)
    if (selected.length !== 1) throw unavailable()
    const [saved] = selected
    if (!header.proposal || !saved.proposal)
      throw localFailure('NO_PROPOSAL', '請選擇已建立 Git 提案的會話與來源。')

    // The resolver checks current project membership and both physical repositories.
    const root = await roots.resolve(header, sourceId)
    if (
      root?.id !== sourceId ||
      !hex(root.directoryId) ||
      root.directoryId !== saved.directoryId ||
      typeof root.workspace !== 'string' ||
      !path.isAbsolute(root.workspace) ||
      !root.proposal ||
      !isDeepStrictEqual(root.binding, saved.proposal)
    )
      throw unavailable()
    const { directoryId, binding, proposal } = root
    const workspaceKey = hash(pathKey(root.workspace))
    const projectScope = hash(
      JSON.stringify([
        'project-delivery/v1',
        owner,
        sessionId,
        birth,
        project.projectId,
        sourceId,
        workspaceKey,
        directoryId,
        binding.repositoryId,
        binding.ref,
        binding.base,
      ]),
    )
    return { directoryId, workspaceKey, projectScope, binding, proposal, birth }
  }

  async function forSource(sessionId, sourceId, expectedBirth) {
    const { directoryId, workspaceKey, projectScope, binding, birth } = await resolve(sessionId, sourceId)
    if (expectedBirth !== undefined && expectedBirth !== birth) throw unavailable()
    async function source(id) {
      if (id !== sessionId) throw unavailable()
      const current = await resolve(id, sourceId)
      if (current.projectScope !== projectScope) throw unavailable()
      return current.proposal
    }
    // Use the target's ordinary worktree writer. Only the receipt identity is project-specific.
    const service = workspaceDeliveries({
      storage,
      root: path.join(sessionsRoot, workspaceKey, '.deliveries', directoryId),
      directoryId,
      source,
      project: {
        sourceId,
        projectScope,
        matches: ({ workspace, base, ref }) =>
          typeof workspace === 'string' &&
          hash(pathKey(workspace)) === workspaceKey &&
          base === binding.base &&
          ref === binding.ref,
      },
    })
    return {
      ...service,
      async prepare(id, selection, signal) {
        const plan = await service.prepare(id, selection, signal)
        // The dialog may inspect a preview, but only confirm can publish the private plan.
        const view = {
          summary: structuredClone(plan.summary),
          async diff(file, cancel) {
            if (!prepared.has(view)) throw stale()
            await source(id)
            return plan.diff(file, cancel)
          },
          close() {
            prepared.delete(view)
            return plan.close()
          },
        }
        prepared.set(view, plan)
        return view
      },
      async confirm(id, args, signal, view) {
        const plan = prepared.get(view)
        if (view !== undefined && plan?.summary.projectScope !== projectScope) throw stale()
        return service.confirm(id, args, signal, plan)
      },
    }
  }

  return { forSource }
}
