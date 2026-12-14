import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { proposalBinding } from '@ih-neo/git-workspace'
import { decodeRecordedSource } from '@ih-neo/history-context'
import { workspaceFileReader } from '@ih-neo/workspace-tools'
import { sourcePins } from './project-source-tools.mjs'
import { localFailure } from './resource.mjs'

const tools = new Map([
  ['read_source_file', 'read_file'],
  ['search_source_text', 'search_text'],
])
const isId = (id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)
const unavailable = () => localFailure('PROJECT_SOURCE_UNAVAILABLE', '無法核對此會話的專案來源。')

// Only the original journal can identify a source, even after its grant has been removed.
function recordedRoot(header, id) {
  const project = header?.projectSources
  if (
    project?.version !== 1 ||
    typeof project.projectId !== 'string' ||
    !project.projectId ||
    !isId(project.owner) ||
    !Array.isArray(project.roots) ||
    !isId(id) ||
    id === project.owner
  )
    return
  const matches = project.roots.filter((row) => row?.id === id)
  if (matches.length !== 1) return
  const [row] = matches
  const { directoryId, name } = row
  if (
    !isId(directoryId) ||
    directoryId === id ||
    directoryId === header.directoryId ||
    (row.membership !== undefined && !isId(row.membership)) ||
    project.roots.some((other) => other !== row && other?.directoryId === directoryId)
  )
    return
  let binding
  if (row.proposal !== undefined) {
    const primary = proposalBinding(header.proposal)
    binding = proposalBinding(row.proposal)
    if (binding.ref === primary.ref || binding.repositoryId === primary.repositoryId) return
  }
  return { id, directoryId, name, binding }
}

export function projectSourceHistory(header, roots) {
  function decode(call, content) {
    const tool = tools.get(call?.name)
    if (!tool || typeof call.argumentsJson !== 'string' || typeof content !== 'string') return
    try {
      const { sourceId, ...args } = JSON.parse(call.argumentsJson)
      const root = recordedRoot(header, sourceId)
      if (!root) return
      const proposal = !!root.binding
      const data = JSON.parse(content)
      if (
        data.sourceId !== sourceId ||
        data.source !== (proposal ? 'proposal' : 'workspace') ||
        (args.revision !== undefined && args.revision !== data.revision) ||
        (args.version !== undefined && args.version !== data.version)
      )
        return
      delete data.sourceId
      delete data.sourceName
      const pins = sourcePins(header.projectSources, root)
      pins.decode(args)
      pins.decode(data)
      if (tool === 'search_text') {
        if (!Array.isArray(data.matches) || data.matches.length > 100) return
        for (const hit of data.matches) pins.decode(hit)
        if (data.nextCursor != null) {
          const next = { cursor: data.nextCursor }
          pins.decode(next)
          data.nextCursor = next.cursor
        }
      }
      const { name } = root
      const sourceName =
        typeof name === 'string' && name.trim() && !/[/\\\x00-\x1f\x7f\u2028\u2029]/u.test(name)
          ? name
          : 'Project source'
      const input = {
        tool,
        argumentsJson: JSON.stringify(args),
        content: JSON.stringify(data),
        proposal,
        sourceId,
        sourceName,
      }
      if (decodeRecordedSource(input)) return input
    } catch {
      // A broken pin or receipt invalidates the entire page, including any earlier matches.
    }
  }

  async function read(sourceId, args, signal) {
    signal.throwIfAborted()
    let root
    try {
      const saved = recordedRoot(header, sourceId)
      if (!saved || !args?.version || !!saved.binding !== (args.revision !== undefined)) throw unavailable()
      root = await roots.resolve(header, sourceId)
      if (
        root.id !== sourceId ||
        root.directoryId !== saved.directoryId ||
        !isDeepStrictEqual(root.binding, saved.binding) ||
        !!root.proposal !== !!saved.binding
      )
        throw unavailable()
    } catch {
      signal.throwIfAborted()
      throw unavailable()
    }
    signal.throwIfAborted()
    if (root.proposal)
      return { source: 'proposal', ...(await root.proposal.readRecordedFilePage(args, signal)) }
    if (
      typeof root.workspace !== 'string' ||
      !path.isAbsolute(root.workspace) ||
      typeof root.identity?.dev !== 'bigint' ||
      typeof root.identity?.ino !== 'bigint'
    )
      throw unavailable()
    const readPage = await workspaceFileReader(root.workspace, root.identity)
    signal.throwIfAborted()
    return { source: 'workspace', ...(await readPage(args, signal)) }
  }

  return { decode, read }
}
